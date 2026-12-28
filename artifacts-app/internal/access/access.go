package access

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"gpuworks.zstack.ai/artifacts-app/internal/dingtalk"
)

const maxRuleNameLen = 128

// DeptRule allows members of a department (optionally including all sub-departments).
type DeptRule struct {
	DeptID          int64  `json:"dept_id,omitempty"`
	Name            string `json:"name"`
	IncludeChildren bool   `json:"include_children"`
	AddedBy         string `json:"added_by"`
	AddedAt         int64  `json:"added_at"`
}

// UserRule allows an individual user by enterprise directory real name.
type UserRule struct {
	Name    string `json:"name"`
	AddedBy string `json:"added_by"`
	AddedAt int64  `json:"added_at"`
}

// PolicySnapshot is the JSON-serializable view of current access rules.
type PolicySnapshot struct {
	Admins      []string   `json:"admins"`
	Departments []DeptRule `json:"departments"`
	Users       []UserRule `json:"users"`
}

type persistedFile struct {
	Version     int        `json:"version"`
	Departments []DeptRule `json:"departments"`
	Users       []UserRule `json:"users"`
}

// Store manages access policy rules persisted atomically in a JSON file.
type Store struct {
	path   string
	admins []string
	adminM map[string]bool
	now    func() time.Time

	mu    sync.RWMutex
	depts []DeptRule
	users []UserRule
}

// NewStore loads (or seeds) the access policy from path.
func NewStore(path string, admins, seedUsers, seedDepts []string) (*Store, error) {
	adminM := make(map[string]bool, len(admins))
	cleanAdmins := make([]string, 0, len(admins))
	for _, a := range admins {
		a = strings.TrimSpace(a)
		if a == "" || adminM[a] {
			continue
		}
		adminM[a] = true
		cleanAdmins = append(cleanAdmins, a)
	}

	s := &Store{
		path:   path,
		admins: cleanAdmins,
		adminM: adminM,
		now:    time.Now,
	}

	if err := s.loadOrSeed(seedUsers, seedDepts); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) loadOrSeed(seedUsers, seedDepts []string) error {
	raw, err := os.ReadFile(s.path)
	if err == nil {
		var pf persistedFile
		if err := json.Unmarshal(raw, &pf); err != nil {
			return fmt.Errorf("parse access policy %s: %w", s.path, err)
		}
		s.depts = pf.Departments
		s.users = pf.Users
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("read access policy %s: %w", s.path, err)
	}

	now := s.now().Unix()
	for _, u := range seedUsers {
		u = strings.TrimSpace(u)
		if u == "" || s.adminM[u] {
			continue
		}
		s.users = append(s.users, UserRule{Name: u, AddedBy: "config", AddedAt: now})
	}
	for _, d := range seedDepts {
		d = strings.TrimSpace(d)
		if d == "" {
			continue
		}
		s.depts = append(s.depts, DeptRule{
			Name:            d,
			IncludeChildren: true,
			AddedBy:         "config",
			AddedAt:         now,
		})
	}
	return s.saveLocked()
}

func (s *Store) saveLocked() error {
	if s.path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return err
	}
	pf := persistedFile{
		Version:     1,
		Departments: s.depts,
		Users:       s.users,
	}
	if pf.Departments == nil {
		pf.Departments = []DeptRule{}
	}
	if pf.Users == nil {
		pf.Users = []UserRule{}
	}
	data, err := json.MarshalIndent(pf, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	tmp := s.path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, s.path)
}

// Admins returns a copy of the fixed admin list.
func (s *Store) Admins() []string {
	return append([]string(nil), s.admins...)
}

func (s *Store) IsAdmin(name string) bool {
	return s.adminM[strings.TrimSpace(name)]
}

// Check evaluates whether id is allowed access.
// Returns (allowed, isAdmin, matchedBy).
func (s *Store) Check(id *dingtalk.Identity) (bool, bool, string) {
	if id == nil {
		return false, false, ""
	}
	name := strings.TrimSpace(id.Name)
	if name == "" {
		return false, false, ""
	}
	if s.adminM[name] {
		return true, true, "admin"
	}

	s.mu.RLock()
	defer s.mu.RUnlock()

	for _, u := range s.users {
		if u.Name == name {
			return true, false, "user:" + u.Name
		}
	}

	for _, dr := range s.depts {
		if matchDeptRule(dr, id) {
			return true, false, "dept:" + dr.Name
		}
	}
	return false, false, ""
}

func matchDeptRule(dr DeptRule, id *dingtalk.Identity) bool {
	if dr.DeptID > 0 {
		list := id.DeptIDs
		if dr.IncludeChildren && len(id.AncDeptIDs) > 0 {
			list = id.AncDeptIDs
		}
		for _, did := range list {
			if did == dr.DeptID {
				return true
			}
		}
		// Fallback to path match if DeptID wasn't populated in an older cookie.
		if len(list) > 0 {
			return false
		}
	}

	target := strings.Trim(strings.TrimSpace(dr.Name), "/")
	if target == "" {
		return false
	}
	if dr.IncludeChildren {
		for _, p := range id.DeptPaths {
			if p == target || strings.HasPrefix(p, target+"/") {
				return true
			}
		}
		if !strings.Contains(target, "/") {
			for _, n := range id.DeptNames {
				if n == target {
					return true
				}
			}
		}
		return false
	}

	// Direct department only.
	for _, p := range id.DeptPaths {
		if p == target {
			return true
		}
		if !strings.Contains(target, "/") {
			if idx := strings.LastIndex(p, "/"); idx >= 0 {
				if p[idx+1:] == target {
					return true
				}
			}
		}
	}
	return false
}

func (s *Store) Snapshot() PolicySnapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	depts := make([]DeptRule, len(s.depts))
	copy(depts, s.depts)
	sort.Slice(depts, func(i, j int) bool { return depts[i].Name < depts[j].Name })
	users := make([]UserRule, len(s.users))
	copy(users, s.users)
	sort.Slice(users, func(i, j int) bool { return users[i].Name < users[j].Name })
	return PolicySnapshot{
		Admins:      append([]string(nil), s.admins...),
		Departments: depts,
		Users:       users,
	}
}

func validateName(raw string) (string, error) {
	n := strings.TrimSpace(raw)
	if n == "" {
		return "", errors.New("名称不能为空")
	}
	if len([]rune(n)) > maxRuleNameLen || strings.ContainsAny(n, "\r\n\t<>\"'") {
		return "", errors.New("名称格式不合法")
	}
	return n, nil
}

func (s *Store) AddUser(rawName, by string) error {
	name, err := validateName(rawName)
	if err != nil {
		return err
	}
	if s.adminM[name] {
		return fmt.Errorf("%s 已是管理员，默认具备访问权限", name)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, u := range s.users {
		if u.Name == name {
			return fmt.Errorf("%s 已在放行名单中", name)
		}
	}
	s.users = append(s.users, UserRule{
		Name:    name,
		AddedBy: by,
		AddedAt: s.now().Unix(),
	})
	return s.saveLocked()
}

func (s *Store) RemoveUser(rawName string) error {
	name := strings.TrimSpace(rawName)
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i, u := range s.users {
		if u.Name == name {
			idx = i
			break
		}
	}
	if idx < 0 {
		return fmt.Errorf("%s 不在放行名单中", name)
	}
	s.users = append(s.users[:idx], s.users[idx+1:]...)
	return s.saveLocked()
}

func (s *Store) AddDept(deptID int64, rawName string, includeChildren bool, by string) error {
	name, err := validateName(rawName)
	if err != nil {
		return err
	}
	name = strings.Trim(name, "/")
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, d := range s.depts {
		if (deptID > 0 && d.DeptID == deptID) || d.Name == name {
			// Update include_children / dept_id in place if re-added.
			s.depts[i].DeptID = deptID
			s.depts[i].Name = name
			s.depts[i].IncludeChildren = includeChildren
			s.depts[i].AddedBy = by
			s.depts[i].AddedAt = s.now().Unix()
			return s.saveLocked()
		}
	}
	s.depts = append(s.depts, DeptRule{
		DeptID:          deptID,
		Name:            name,
		IncludeChildren: includeChildren,
		AddedBy:         by,
		AddedAt:         s.now().Unix(),
	})
	return s.saveLocked()
}

func (s *Store) RemoveDept(deptID int64, rawName string) error {
	name := strings.Trim(strings.TrimSpace(rawName), "/")
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i, d := range s.depts {
		if (deptID > 0 && d.DeptID == deptID) || (name != "" && d.Name == name) {
			idx = i
			break
		}
	}
	if idx < 0 {
		return errors.New("该部门不在放行名单中")
	}
	s.depts = append(s.depts[:idx], s.depts[idx+1:]...)
	return s.saveLocked()
}
