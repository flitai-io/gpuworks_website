package audit

import (
	"bufio"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	EventLogin     = "login"
	EventLoginFail = "login_fail"
	EventDenied    = "denied"
	EventLogout    = "logout"
	EventView      = "view"
	EventSearch    = "search"
	EventMRSubmit  = "mr_submit"
	EventAdminOp   = "admin_op"

	defaultRetentionDays = 180
	defaultMaxBytes      = 100 * 1024 * 1024 // 100 MiB hard cap
	maxSingleDayRawBytes = 16 * 1024 * 1024  // rotate & compress intraday if a single day exceeds 16 MiB
	dedupWindow          = 10 * time.Second
)

// Record uses short JSON keys to keep uncompressed and gzipped logs minimal.
type Record struct {
	TS   int64  `json:"t"`
	Type string `json:"e"`
	User string `json:"u,omitempty"`
	UID  string `json:"i,omitempty"`
	Dept string `json:"d,omitempty"`
	Path string `json:"p,omitempty"`
	Meta string `json:"m,omitempty"`
	IP   string `json:"ip,omitempty"`
	UA   string `json:"ua,omitempty"`
}

// Options configures audit log retention and disk protection.
type Options struct {
	Dir           string
	RetentionDays int
	MaxBytes      int64
	Location      *time.Location
	Now           func() time.Time
}

// QueryOptions filters audit queries for the admin dashboard.
type QueryOptions struct {
	Days  int
	User  string
	Type  string
	Path  string
	Limit int
}

type StorageStats struct {
	TotalBytes    int64  `json:"total_bytes"`
	FileCount     int    `json:"file_count"`
	OldestDate    string `json:"oldest_date,omitempty"`
	NewestDate    string `json:"newest_date,omitempty"`
	RetentionDays int    `json:"retention_days"`
	MaxBytes      int64  `json:"max_bytes"`
}

type UserSummary struct {
	User      string `json:"user"`
	Dept      string `json:"dept,omitempty"`
	Views     int    `json:"views"`
	Searches  int    `json:"searches"`
	Logins    int    `json:"logins"`
	MRSubmits int    `json:"mr_submits"`
	Denied    int    `json:"denied"`
	LastSeen  int64  `json:"last_seen"`
}

type DaySummary struct {
	Day    string `json:"day"`
	Views  int    `json:"views"`
	Logins int    `json:"logins"`
	Denied int    `json:"denied"`
	Users  int    `json:"users"`
}

type QueryResult struct {
	Days       int           `json:"days"`
	TotalMatch int           `json:"total_match"`
	Storage    StorageStats  `json:"storage"`
	ByUser     []UserSummary `json:"by_user"`
	ByDay      []DaySummary  `json:"by_day"`
	Recent     []Record      `json:"recent"`
}

// Logger writes compact daily JSONL audit files, gzip-compresses historical days,
// prunes files past RetentionDays, and enforces a hard MaxBytes disk cap.
type Logger struct {
	dir           string
	retentionDays int
	maxBytes      int64
	loc           *time.Location
	now           func() time.Time

	mu        sync.Mutex
	activeDay string
	activeF   *os.File
	activeSz  int64
	dedup     map[string]int64
}

func NewLogger(opts Options) (*Logger, error) {
	if opts.Dir == "" {
		return nil, fmt.Errorf("audit dir is required")
	}
	if opts.RetentionDays <= 0 {
		opts.RetentionDays = defaultRetentionDays
	}
	if opts.MaxBytes <= 0 {
		opts.MaxBytes = defaultMaxBytes
	}
	if opts.Location == nil {
		opts.Location = time.Local
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if err := os.MkdirAll(opts.Dir, 0o750); err != nil {
		return nil, fmt.Errorf("create audit dir: %w", err)
	}
	l := &Logger{
		dir:           opts.Dir,
		retentionDays: opts.RetentionDays,
		maxBytes:      opts.MaxBytes,
		loc:           opts.Location,
		now:           opts.Now,
		dedup:         make(map[string]int64),
	}
	// Compress any previous days' uncompressed files and enforce retention/cap on startup.
	_ = l.Maintain()
	return l, nil
}

// Close flushes and closes the active audit file.
func (l *Logger) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.activeF != nil {
		err := l.activeF.Close()
		l.activeF = nil
		l.activeDay = ""
		l.activeSz = 0
		return err
	}
	return nil
}

// Record appends an audit event. Never panics; silently returns if disk fails so user requests still work.
func (l *Logger) Record(rec Record) {
	if l == nil {
		return
	}
	now := l.now().In(l.loc)
	if rec.TS == 0 {
		rec.TS = now.Unix()
	}
	rec.User = truncateRunes(strings.TrimSpace(rec.User), 64)
	rec.UID = truncateRunes(strings.TrimSpace(rec.UID), 64)
	rec.Dept = truncateRunes(strings.TrimSpace(rec.Dept), 120)
	rec.Path = truncateRunes(strings.TrimSpace(rec.Path), 240)
	rec.Meta = truncateRunes(strings.TrimSpace(rec.Meta), 160)
	rec.IP = truncateRunes(strings.TrimSpace(rec.IP), 64)
	rec.UA = CompactUA(rec.UA)

	l.mu.Lock()
	defer l.mu.Unlock()

	// Suppress rapid duplicate view/search events for the same user+path within dedupWindow.
	if rec.Type == EventView || rec.Type == EventSearch {
		key := rec.Type + "\x00" + rec.User + "\x00" + rec.Path
		if prev, ok := l.dedup[key]; ok && rec.TS-prev < int64(dedupWindow.Seconds()) {
			return
		}
		if len(l.dedup) > 4096 {
			cutoff := rec.TS - int64(dedupWindow.Seconds())
			for k, v := range l.dedup {
				if v < cutoff {
					delete(l.dedup, k)
				}
			}
		}
		l.dedup[key] = rec.TS
	}

	day := now.Format("2006-01-02")
	rolled := false
	if l.activeF == nil || l.activeDay != day {
		if l.activeF != nil {
			_ = l.activeF.Close()
			l.activeF = nil
			rolled = true
		}
		fpath := filepath.Join(l.dir, dayFileName(day))
		f, err := os.OpenFile(fpath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o640)
		if err != nil {
			return
		}
		var sz int64
		if st, err := f.Stat(); err == nil {
			sz = st.Size()
		}
		l.activeF = f
		l.activeDay = day
		l.activeSz = sz
	}

	line, err := json.Marshal(rec)
	if err != nil {
		return
	}
	line = append(line, '\n')
	if n, err := l.activeF.Write(line); err == nil {
		l.activeSz += int64(n)
	}

	// If today's raw file exceeds maxSingleDayRawBytes, rotate & gzip it immediately.
	if l.activeSz >= maxSingleDayRawBytes {
		_ = l.activeF.Close()
		l.activeF = nil
		l.rotateOversizedDayLocked(day)
		rolled = true
	}

	if rolled {
		l.maintainLocked(now)
	}
}

// Maintain compresses historical uncompressed logs, deletes files older than RetentionDays,
// and enforces the hard MaxBytes disk cap.
func (l *Logger) Maintain() error {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.maintainLocked(l.now().In(l.loc))
}

func (l *Logger) rotateOversizedDayLocked(day string) {
	src := filepath.Join(l.dir, dayFileName(day))
	part := 1
	for {
		dst := filepath.Join(l.dir, fmt.Sprintf("audit-%s.part%03d.jsonl.gz", day, part))
		if _, err := os.Stat(dst); os.IsNotExist(err) {
			_ = compressFile(src, dst)
			break
		}
		part++
		if part > 999 {
			_ = os.Remove(src)
			break
		}
	}
}

type auditFileEntry struct {
	name  string
	path  string
	day   string
	size  int64
	isGZ  bool
	isRaw bool
}

func (l *Logger) listFilesLocked() []auditFileEntry {
	entries, err := os.ReadDir(l.dir)
	if err != nil {
		return nil
	}
	out := make([]auditFileEntry, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		day, isGZ, isRaw, ok := parseAuditFileName(name)
		if !ok {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		out = append(out, auditFileEntry{
			name:  name,
			path:  filepath.Join(l.dir, name),
			day:   day,
			size:  info.Size(),
			isGZ:  isGZ,
			isRaw: isRaw,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].day != out[j].day {
			return out[i].day < out[j].day
		}
		return out[i].name < out[j].name
	})
	return out
}

func (l *Logger) maintainLocked(now time.Time) error {
	today := now.Format("2006-01-02")
	cutoffDay := now.AddDate(0, 0, -l.retentionDays).Format("2006-01-02")

	// Close active handle if it belongs to a previous day.
	if l.activeF != nil && l.activeDay != today {
		_ = l.activeF.Close()
		l.activeF = nil
		l.activeDay = ""
		l.activeSz = 0
	}

	files := l.listFilesLocked()

	// 1. Prune expired files & compress previous days' raw .jsonl files.
	for _, f := range files {
		if f.day < cutoffDay {
			_ = os.Remove(f.path)
			continue
		}
		if f.isRaw && f.day < today {
			dst := strings.TrimSuffix(f.path, ".jsonl") + ".jsonl.gz"
			// If a .gz already exists for that day, append to a numbered part instead of clobbering.
			if _, err := os.Stat(dst); err == nil {
				l.rotateOversizedDayLocked(f.day)
			} else {
				_ = compressFile(f.path, dst)
			}
		}
	}

	// 2. Enforce hard MaxBytes disk cap by removing oldest archived files first.
	files = l.listFilesLocked()
	var total int64
	for _, f := range files {
		total += f.size
	}
	if total <= l.maxBytes {
		return nil
	}
	target := l.maxBytes * 9 / 10
	for _, f := range files {
		if total <= target {
			break
		}
		// Never delete today's currently open raw file.
		if f.isRaw && f.day == today {
			continue
		}
		if err := os.Remove(f.path); err == nil {
			total -= f.size
		}
	}
	return nil
}

// StorageStats returns current disk usage of the audit directory.
func (l *Logger) StorageStats() StorageStats {
	l.mu.Lock()
	files := l.listFilesLocked()
	l.mu.Unlock()
	return computeStorageStats(files, l.retentionDays, l.maxBytes)
}

func computeStorageStats(files []auditFileEntry, retentionDays int, maxBytes int64) StorageStats {
	st := StorageStats{
		FileCount:     len(files),
		RetentionDays: retentionDays,
		MaxBytes:      maxBytes,
	}
	for _, f := range files {
		st.TotalBytes += f.size
		if st.OldestDate == "" || f.day < st.OldestDate {
			st.OldestDate = f.day
		}
		if st.NewestDate == "" || f.day > st.NewestDate {
			st.NewestDate = f.day
		}
	}
	return st
}

// Query scans compressed and uncompressed daily audit logs within the requested window.
func (l *Logger) Query(opts QueryOptions) (*QueryResult, error) {
	if opts.Days <= 0 {
		opts.Days = 30
	}
	if opts.Days > l.retentionDays {
		opts.Days = l.retentionDays
	}
	if opts.Limit <= 0 {
		opts.Limit = 200
	}
	if opts.Limit > 1000 {
		opts.Limit = 1000
	}

	now := l.now().In(l.loc)
	startDay := now.AddDate(0, 0, -(opts.Days - 1)).Format("2006-01-02")
	userFilter := strings.ToLower(strings.TrimSpace(opts.User))
	typeFilter := strings.TrimSpace(opts.Type)
	pathFilter := strings.ToLower(strings.TrimSpace(opts.Path))

	l.mu.Lock()
	files := l.listFilesLocked()
	l.mu.Unlock()

	storage := computeStorageStats(files, l.retentionDays, l.maxBytes)

	userMap := make(map[string]*UserSummary)
	type dayAgg struct {
		views  int
		logins int
		denied int
		users  map[string]struct{}
	}
	dayMap := make(map[string]*dayAgg)
	recent := make([]Record, 0, opts.Limit)
	totalMatch := 0

	// Iterate newest files first so Recent fills in reverse chronological order.
	for i := len(files) - 1; i >= 0; i-- {
		f := files[i]
		if f.day < startDay {
			continue
		}
		recs, err := readAuditFile(f)
		if err != nil {
			continue
		}
		for j := len(recs) - 1; j >= 0; j-- {
			rec := recs[j]
			if typeFilter != "" && rec.Type != typeFilter {
				continue
			}
			if userFilter != "" && !strings.Contains(strings.ToLower(rec.User), userFilter) {
				continue
			}
			if pathFilter != "" &&
				!strings.Contains(strings.ToLower(rec.Path), pathFilter) &&
				!strings.Contains(strings.ToLower(rec.Meta), pathFilter) {
				continue
			}
			totalMatch++
			if len(recent) < opts.Limit {
				recent = append(recent, rec)
			}

			da := dayMap[f.day]
			if da == nil {
				da = &dayAgg{users: make(map[string]struct{})}
				dayMap[f.day] = da
			}
			switch rec.Type {
			case EventView:
				da.views++
			case EventLogin:
				da.logins++
			case EventDenied, EventLoginFail:
				da.denied++
			}
			if rec.User != "" {
				da.users[rec.User] = struct{}{}
				us := userMap[rec.User]
				if us == nil {
					us = &UserSummary{User: rec.User, Dept: rec.Dept}
					userMap[rec.User] = us
				}
				if us.Dept == "" && rec.Dept != "" {
					us.Dept = rec.Dept
				}
				if rec.TS > us.LastSeen {
					us.LastSeen = rec.TS
				}
				switch rec.Type {
				case EventView:
					us.Views++
				case EventSearch:
					us.Searches++
				case EventLogin:
					us.Logins++
				case EventMRSubmit:
					us.MRSubmits++
				case EventDenied, EventLoginFail:
					us.Denied++
				}
			}
		}
	}

	byUser := make([]UserSummary, 0, len(userMap))
	for _, u := range userMap {
		byUser = append(byUser, *u)
	}
	sort.Slice(byUser, func(i, j int) bool {
		if byUser[i].LastSeen != byUser[j].LastSeen {
			return byUser[i].LastSeen > byUser[j].LastSeen
		}
		return byUser[i].Views > byUser[j].Views
	})

	byDay := make([]DaySummary, 0, len(dayMap))
	for day, da := range dayMap {
		byDay = append(byDay, DaySummary{
			Day:    day,
			Views:  da.views,
			Logins: da.logins,
			Denied: da.denied,
			Users:  len(da.users),
		})
	}
	sort.Slice(byDay, func(i, j int) bool { return byDay[i].Day > byDay[j].Day })

	// Sort recent strictly by timestamp desc in case of part files on the same day.
	sort.SliceStable(recent, func(i, j int) bool { return recent[i].TS > recent[j].TS })

	return &QueryResult{
		Days:       opts.Days,
		TotalMatch: totalMatch,
		Storage:    storage,
		ByUser:     byUser,
		ByDay:      byDay,
		Recent:     recent,
	}, nil
}

func readAuditFile(f auditFileEntry) ([]Record, error) {
	fh, err := os.Open(f.path)
	if err != nil {
		return nil, err
	}
	defer fh.Close()

	var reader io.Reader = fh
	if f.isGZ {
		gz, err := gzip.NewReader(fh)
		if err != nil {
			return nil, err
		}
		defer gz.Close()
		reader = gz
	}

	var recs []Record
	sc := bufio.NewScanner(reader)
	sc.Buffer(make([]byte, 0, 16*1024), 512*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var r Record
		if err := json.Unmarshal([]byte(line), &r); err == nil {
			recs = append(recs, r)
		}
	}
	return recs, sc.Err()
}

func compressFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	tmp := dst + ".tmp"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o640)
	if err != nil {
		_ = in.Close()
		return err
	}
	gz, err := gzip.NewWriterLevel(out, gzip.BestCompression)
	if err != nil {
		_ = in.Close()
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if _, err := io.Copy(gz, in); err != nil {
		_ = gz.Close()
		_ = out.Close()
		_ = in.Close()
		_ = os.Remove(tmp)
		return err
	}
	_ = in.Close()
	if err := gz.Close(); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Remove(src)
}

func dayFileName(day string) string {
	return "audit-" + day + ".jsonl"
}

func parseAuditFileName(name string) (day string, isGZ, isRaw, ok bool) {
	if !strings.HasPrefix(name, "audit-") {
		return "", false, false, false
	}
	rest := strings.TrimPrefix(name, "audit-")
	if len(rest) < 10 {
		return "", false, false, false
	}
	day = rest[:10]
	if _, err := time.Parse("2006-01-02", day); err != nil {
		return "", false, false, false
	}
	if strings.HasSuffix(name, ".jsonl.gz") {
		return day, true, false, true
	}
	if strings.HasSuffix(name, ".jsonl") {
		return day, false, true, true
	}
	return "", false, false, false
}

// CompactUA normalizes verbose browser User-Agent strings into short labels (e.g. "Chrome/macOS")
// to keep audit logs compact while preserving device/client context.
func CompactUA(ua string) string {
	ua = strings.TrimSpace(ua)
	if ua == "" {
		return ""
	}
	// Already normalized?
	if len(ua) <= 24 && !strings.Contains(ua, "Mozilla/") && !strings.Contains(ua, "AppleWebKit") {
		return ua
	}
	low := strings.ToLower(ua)

	client := "Other"
	switch {
	case strings.Contains(low, "dingtalk"):
		client = "DingTalk"
	case strings.Contains(low, "edg/"):
		client = "Edge"
	case strings.Contains(low, "chrome/") || strings.Contains(low, "crios/"):
		client = "Chrome"
	case strings.Contains(low, "firefox/") || strings.Contains(low, "fxios/"):
		client = "Firefox"
	case strings.Contains(low, "safari/"):
		client = "Safari"
	case strings.Contains(low, "curl/"):
		client = "curl"
	case strings.Contains(low, "python"):
		client = "Python"
	}

	osName := ""
	switch {
	case strings.Contains(low, "iphone") || strings.Contains(low, "ipad"):
		osName = "iOS"
	case strings.Contains(low, "android"):
		osName = "Android"
	case strings.Contains(low, "mac os x") || strings.Contains(low, "macintosh"):
		osName = "macOS"
	case strings.Contains(low, "windows"):
		osName = "Win"
	case strings.Contains(low, "linux"):
		osName = "Linux"
	}
	if osName != "" {
		return client + "/" + osName
	}
	return client
}

func truncateRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}
