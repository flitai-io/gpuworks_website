package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"gpuworks.zstack.ai/artifacts-app/internal/audit"
)

func (s *Server) handleAdminGetPolicy(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.access.Snapshot())
}

func (s *Server) handleAdminListDepartments(w http.ResponseWriter, r *http.Request) {
	refresh := r.URL.Query().Get("refresh") == "1" || r.URL.Query().Get("refresh") == "true"
	depts, err := s.dingtalk.ListDepartments(r.Context(), refresh)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"departments": depts,
	})
}

func (s *Server) handleAdminAddUser(w http.ResponseWriter, r *http.Request) {
	gp := gateFromContext(r.Context())
	var body struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16*1024)).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	if err := s.access.AddUser(body.Name, gp.Identity.Name); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	s.recordAudit(r, gp.Identity, audit.EventAdminOp, "/admin", "add_user:"+strings.TrimSpace(body.Name))
	writeJSON(w, http.StatusOK, s.access.Snapshot())
}

func (s *Server) handleAdminRemoveUser(w http.ResponseWriter, r *http.Request) {
	gp := gateFromContext(r.Context())
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	if name == "" && r.Body != nil {
		var body struct {
			Name string `json:"name"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 16*1024)).Decode(&body)
		name = strings.TrimSpace(body.Name)
	}
	if err := s.access.RemoveUser(name); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	s.recordAudit(r, gp.Identity, audit.EventAdminOp, "/admin", "remove_user:"+name)
	writeJSON(w, http.StatusOK, s.access.Snapshot())
}

func (s *Server) handleAdminAddDept(w http.ResponseWriter, r *http.Request) {
	gp := gateFromContext(r.Context())
	var body struct {
		DeptID          int64  `json:"dept_id"`
		Name            string `json:"name"`
		IncludeChildren *bool  `json:"include_children"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16*1024)).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	includeChildren := true
	if body.IncludeChildren != nil {
		includeChildren = *body.IncludeChildren
	}
	if err := s.access.AddDept(body.DeptID, body.Name, includeChildren, gp.Identity.Name); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	meta := fmt.Sprintf("add_dept:%s(id=%d,sub=%v)", strings.TrimSpace(body.Name), body.DeptID, includeChildren)
	s.recordAudit(r, gp.Identity, audit.EventAdminOp, "/admin", meta)
	writeJSON(w, http.StatusOK, s.access.Snapshot())
}

func (s *Server) handleAdminRemoveDept(w http.ResponseWriter, r *http.Request) {
	gp := gateFromContext(r.Context())
	var body struct {
		DeptID int64  `json:"dept_id"`
		Name   string `json:"name"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 16*1024)).Decode(&body)
	}
	if body.Name == "" {
		body.Name = strings.TrimSpace(r.URL.Query().Get("name"))
	}
	if err := s.access.RemoveDept(body.DeptID, body.Name); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	meta := fmt.Sprintf("remove_dept:%s(id=%d)", strings.TrimSpace(body.Name), body.DeptID)
	s.recordAudit(r, gp.Identity, audit.EventAdminOp, "/admin", meta)
	writeJSON(w, http.StatusOK, s.access.Snapshot())
}

func (s *Server) handleAdminAudit(w http.ResponseWriter, r *http.Request) {
	if s.audit == nil {
		writeErr(w, http.StatusServiceUnavailable, "审计日志未启用")
		return
	}
	q := r.URL.Query()
	days := parseIntClamped(q.Get("days"), 30, 1, s.cfg.AuditRetentionDays)
	limit := parseIntClamped(q.Get("limit"), 200, 1, 1000)

	res, err := s.audit.Query(audit.QueryOptions{
		Days:  days,
		User:  q.Get("user"),
		Type:  q.Get("type"),
		Path:  q.Get("path"),
		Limit: limit,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}
