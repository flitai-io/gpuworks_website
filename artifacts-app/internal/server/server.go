package server

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"gpuworks.zstack.ai/artifacts-app/internal/auth"
	"gpuworks.zstack.ai/artifacts-app/internal/config"
	"gpuworks.zstack.ai/artifacts-app/internal/gitlab"
	"gpuworks.zstack.ai/artifacts-app/internal/imghost"
	"gpuworks.zstack.ai/artifacts-app/internal/repo"
	"gpuworks.zstack.ai/artifacts-app/internal/web"
)

const maxInlineTextBytes = 2 * 1024 * 1024 // 2 MiB

type Server struct {
	cfg      *config.Config
	repo     *repo.Manager
	auth     *auth.Manager
	gitlab   *gitlab.Client
	uploader *imghost.Uploader
	distFS   fs.FS
	mux      *http.ServeMux
}

func New(cfg *config.Config, rm *repo.Manager, am *auth.Manager, gl *gitlab.Client, up *imghost.Uploader) (*Server, error) {
	distFS, err := web.DistFS()
	if err != nil {
		return nil, fmt.Errorf("load embedded web dist: %w", err)
	}
	s := &Server{
		cfg:      cfg,
		repo:     rm,
		auth:     am,
		gitlab:   gl,
		uploader: up,
		distFS:   distFS,
		mux:      http.NewServeMux(),
	}
	s.registerRoutes()
	return s, nil
}

func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mux.ServeHTTP(w, r)
	})
}

func (s *Server) registerRoutes() {
	bp := s.cfg.BasePath // e.g. "/artifacts"

	s.mux.HandleFunc("GET /healthz", s.handleHealth)
	s.mux.HandleFunc("GET "+bp+"/api/meta", s.withGzip(s.handleMeta))
	s.mux.HandleFunc("GET "+bp+"/api/tree", s.withGzip(s.handleTree))
	s.mux.HandleFunc("GET "+bp+"/api/recent", s.withGzip(s.handleRecent))
	s.mux.HandleFunc("GET "+bp+"/api/search", s.withGzip(s.handleSearch))
	s.mux.HandleFunc("GET "+bp+"/api/file", s.withGzip(s.handleFile))
	s.mux.HandleFunc("GET "+bp+"/api/dir", s.withGzip(s.handleDir))
	s.mux.HandleFunc("POST "+bp+"/api/sync", s.handleSync)

	s.mux.HandleFunc("GET "+bp+"/api/auth/me", s.handleAuthMe)
	s.mux.HandleFunc("GET "+bp+"/api/auth/login", s.auth.StartLogin)
	s.mux.HandleFunc("GET "+bp+"/api/auth/callback", s.auth.HandleCallback)
	s.mux.HandleFunc("POST "+bp+"/api/auth/logout", s.handleAuthLogout)

	s.mux.HandleFunc("POST "+bp+"/api/mr", s.handleSubmitMR)
	s.mux.HandleFunc("GET "+bp+"/api/mrs", s.withGzip(s.handleListMRs))
	s.mux.HandleFunc("POST "+bp+"/api/upload-image", s.handleUploadImage)

	// Raw repo files served verbatim with accurate MIME types (for markdown images, HTML iframes, downloads).
	s.mux.HandleFunc("GET "+bp+"/raw/{path...}", s.handleRaw)

	// Redirect bare /artifacts -> /artifacts/
	s.mux.HandleFunc("GET "+bp, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, bp+"/", http.StatusMovedPermanently)
	})

	// SPA assets and client-side routing fallback.
	s.mux.HandleFunc("GET "+bp+"/{path...}", s.handleSPA)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	snap := s.repo.Snapshot()
	if snap == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"status": "initializing"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "ok",
		"commit": snap.ShortCommit,
		"files":  snap.TotalFiles,
	})
}

func (s *Server) handleMeta(w http.ResponseWriter, r *http.Request) {
	snap := s.requireSnapshot(w)
	if snap == nil {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"branch":            snap.Branch,
		"commit":            snap.HeadCommit,
		"short_commit":      snap.ShortCommit,
		"head_message":      snap.HeadMessage,
		"head_author":       snap.HeadAuthor,
		"head_timestamp":    snap.HeadTimestamp,
		"synced_at":         snap.SyncedAt,
		"sync_error":        s.repo.LastSyncError(),
		"total_files":       snap.TotalFiles,
		"total_dirs":        snap.TotalDirs,
		"gitlab_url":        s.cfg.GitLabURL,
		"artifacts_project": s.cfg.ArtifactsProject,
		"main_project":      s.cfg.MainProject,
		"oauth_enabled":     s.auth.Enabled(),
		"image_hosts":       s.uploader.AvailableProviders(),
	})
}

func (s *Server) handleTree(w http.ResponseWriter, r *http.Request) {
	snap := s.requireSnapshot(w)
	if snap == nil {
		return
	}
	etag := `"` + snap.ShortCommit + `"`
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "no-cache")
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"commit": snap.ShortCommit,
		"tree":   snap.Tree,
	})
}

func (s *Server) handleRecent(w http.ResponseWriter, r *http.Request) {
	snap := s.requireSnapshot(w)
	if snap == nil {
		return
	}
	q := r.URL.Query()
	scope := strings.Trim(q.Get("scope"), "/")
	kind := strings.ToLower(strings.TrimSpace(q.Get("kind"))) // "", "md", "html", "image"
	limit := parseIntClamped(q.Get("limit"), 40, 1, 200)

	scopePrefix := ""
	if scope != "" {
		scopePrefix = scope + "/"
	}
	files := make([]*repo.FileMeta, 0, limit)
	for _, f := range snap.RecentFiles {
		if scopePrefix != "" && !strings.HasPrefix(f.Path, scopePrefix) {
			continue
		}
		switch kind {
		case "md", "markdown":
			if !f.IsMarkdown {
				continue
			}
		case "html":
			if !f.IsHTML {
				continue
			}
		case "image":
			if !f.IsImage {
				continue
			}
		case "doc", "docs":
			if !f.IsMarkdown && !f.IsHTML {
				continue
			}
		}
		files = append(files, f)
		if len(files) >= limit {
			break
		}
	}

	commitLimit := parseIntClamped(q.Get("commits"), 25, 1, 100)
	commits := snap.RecentCommits
	if len(commits) > commitLimit {
		commits = commits[:commitLimit]
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"commit":  snap.ShortCommit,
		"files":   files,
		"commits": commits,
	})
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	snap := s.requireSnapshot(w)
	if snap == nil {
		return
	}
	q := r.URL.Query()
	query := strings.TrimSpace(q.Get("q"))
	scope := strings.TrimSpace(q.Get("scope"))
	includeIgnored := q.Get("include_ignored") == "1" || q.Get("include_ignored") == "true"
	limit := parseIntClamped(q.Get("limit"), 50, 1, 200)

	hits := snap.Search(repo.SearchOptions{
		Query:          query,
		Scope:          scope,
		IncludeIgnored: includeIgnored,
		Limit:          limit,
	})
	if hits == nil {
		hits = []repo.SearchHit{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"query": query,
		"hits":  hits,
	})
}

func (s *Server) handleFile(w http.ResponseWriter, r *http.Request) {
	snap := s.requireSnapshot(w)
	if snap == nil {
		return
	}
	rawPath := r.URL.Query().Get("path")
	rel, err := gitlab.ValidateRelPath(rawPath)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	meta, ok := snap.FilesByPath[rel]
	if !ok {
		writeErr(w, http.StatusNotFound, "file not found")
		return
	}
	fullPath, err := s.resolveSafeFSPath(rel)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}

	resp := map[string]any{
		"meta":        meta,
		"head_commit": snap.HeadCommit,
		"raw_url":     s.rawURLFor(rel),
		"gitlab_url":  s.gitlabBlobURL(rel),
	}

	// Only read inline content for non-image, non-HTML (or small text) files.
	if meta.IsImage {
		resp["kind"] = "image"
		writeJSON(w, http.StatusOK, resp)
		return
	}
	if meta.IsHTML {
		resp["kind"] = "html"
		writeJSON(w, http.StatusOK, resp)
		return
	}
	if meta.Size > maxInlineTextBytes {
		resp["kind"] = "binary"
		resp["too_large"] = true
		writeJSON(w, http.StatusOK, resp)
		return
	}

	data, err := os.ReadFile(fullPath)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "failed to read file")
		return
	}
	if !meta.IsMarkdown && !isProbablyText(data) {
		resp["kind"] = "binary"
		writeJSON(w, http.StatusOK, resp)
		return
	}

	if meta.IsMarkdown {
		resp["kind"] = "markdown"
	} else {
		resp["kind"] = "text"
	}
	resp["content"] = string(data)
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleDir(w http.ResponseWriter, r *http.Request) {
	snap := s.requireSnapshot(w)
	if snap == nil {
		return
	}
	rawDir := strings.Trim(strings.TrimSpace(r.URL.Query().Get("path")), "/")
	dir := ""
	if rawDir != "" {
		clean, err := gitlab.ValidateRelPath(rawDir)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		if !snap.DirPaths[clean] {
			writeErr(w, http.StatusNotFound, "directory not found")
			return
		}
		dir = clean
	}

	// Locate node in tree.
	node := findTreeNode(snap.Tree, dir)
	if node == nil {
		writeErr(w, http.StatusNotFound, "directory not found")
		return
	}

	type dirEntry struct {
		Name       string    `json:"name"`
		Path       string    `json:"path"`
		Type       string    `json:"type"` // "dir" or "file"
		Title      string    `json:"title,omitempty"`
		Summary    string    `json:"summary,omitempty"`
		Status     string    `json:"status,omitempty"`
		Size       int64     `json:"size,omitempty"`
		IsMarkdown bool      `json:"is_markdown,omitempty"`
		IsHTML     bool      `json:"is_html,omitempty"`
		IsImage    bool      `json:"is_image,omitempty"`
		Ignored    bool      `json:"ignored,omitempty"`
		UpdatedAt  time.Time `json:"updated_at"`
		LastAuthor string    `json:"last_author,omitempty"`
	}

	entries := make([]dirEntry, 0, len(node.Children))
	var readmePath string
	for _, c := range node.Children {
		if c.Type == "d" {
			entries = append(entries, dirEntry{
				Name:      c.Name,
				Path:      c.Path,
				Type:      "dir",
				UpdatedAt: time.Unix(c.UpdatedUnix, 0).UTC(),
			})
			continue
		}
		fm := snap.FilesByPath[c.Path]
		if fm == nil {
			continue
		}
		if strings.EqualFold(fm.Name, "README.md") {
			readmePath = fm.Path
		}
		entries = append(entries, dirEntry{
			Name:       fm.Name,
			Path:       fm.Path,
			Type:       "file",
			Title:      fm.Title,
			Summary:    fm.Summary,
			Status:     fm.Status,
			Size:       fm.Size,
			IsMarkdown: fm.IsMarkdown,
			IsHTML:     fm.IsHTML,
			IsImage:    fm.IsImage,
			Ignored:    fm.Ignored,
			UpdatedAt:  fm.UpdatedAt,
			LastAuthor: fm.LastAuthor,
		})
	}

	resp := map[string]any{
		"path":        dir,
		"entries":     entries,
		"head_commit": snap.HeadCommit,
		"gitlab_url":  s.gitlabTreeURL(dir),
	}

	if readmePath != "" {
		if full, err := s.resolveSafeFSPath(readmePath); err == nil {
			if data, err := os.ReadFile(full); err == nil {
				resp["readme_path"] = readmePath
				resp["readme_content"] = string(data)
				resp["readme_meta"] = snap.FilesByPath[readmePath]
			}
		}
	}

	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleSync(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	snap, changed, err := s.repo.Sync(ctx, false)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "git sync failed: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"changed":      changed,
		"commit":       snap.HeadCommit,
		"short_commit": snap.ShortCommit,
		"synced_at":    snap.SyncedAt,
		"total_files":  snap.TotalFiles,
	})
}

func (s *Server) handleAuthMe(w http.ResponseWriter, r *http.Request) {
	sess, err := s.auth.ReadSession(r)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"authenticated": false,
			"oauth_enabled": s.auth.Enabled(),
			"image_hosts":   s.uploader.AvailableProviders(),
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"authenticated": true,
		"oauth_enabled": s.auth.Enabled(),
		"user":          sess.Public(),
		"image_hosts":   s.uploader.AvailableProviders(),
	})
}

func (s *Server) handleAuthLogout(w http.ResponseWriter, r *http.Request) {
	s.auth.ClearSession(w)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleSubmitMR(w http.ResponseWriter, r *http.Request) {
	sess, err := s.auth.ReadSession(r)
	if err != nil {
		writeErr(w, http.StatusUnauthorized, "请先使用 GitLab 登录")
		return
	}

	// Limit total request body to 32 MiB (markdown + base64 images).
	r.Body = http.MaxBytesReader(w, r.Body, 32*1024*1024)
	var req gitlab.SubmitMRRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	req.Username = sess.Username

	res, err := s.gitlab.SubmitMR(r.Context(), sess.AccessToken, req)
	if errors.Is(err, gitlab.ErrUnauthorized) && sess.RefreshToken != "" {
		if refreshed, rerr := s.auth.RefreshSession(r.Context(), sess); rerr == nil {
			_ = s.auth.WriteSession(w, refreshed)
			res, err = s.gitlab.SubmitMR(r.Context(), refreshed.AccessToken, req)
		}
	}
	if err != nil {
		switch {
		case errors.Is(err, gitlab.ErrUnauthorized):
			s.auth.ClearSession(w)
			writeErr(w, http.StatusUnauthorized, "GitLab 登录状态已过期，请重新登录")
		case errors.Is(err, gitlab.ErrConflict):
			writeErr(w, http.StatusConflict, err.Error())
		default:
			writeErr(w, http.StatusBadRequest, err.Error())
		}
		return
	}

	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleListMRs(w http.ResponseWriter, r *http.Request) {
	var token string
	var usePrivate bool
	if sess, err := s.auth.ReadSession(r); err == nil {
		token = sess.AccessToken
		usePrivate = false
	} else if s.cfg.GitLabToken != "" {
		token = s.cfg.GitLabToken
		usePrivate = true
	}
	mrs, err := s.gitlab.ListOpenMRs(r.Context(), token, usePrivate)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"mrs": []gitlab.OpenMR{}, "error": err.Error()})
		return
	}
	if mrs == nil {
		mrs = []gitlab.OpenMR{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"mrs": mrs})
}

func (s *Server) handleUploadImage(w http.ResponseWriter, r *http.Request) {
	if _, err := s.auth.ReadSession(r); err != nil {
		writeErr(w, http.StatusUnauthorized, "请先使用 GitLab 登录后再上传到外部图床")
		return
	}

	provider := strings.TrimSpace(r.URL.Query().Get("provider"))
	if provider == "" {
		provider = "freeimage"
	}

	r.Body = http.MaxBytesReader(w, r.Body, imghost.MaxUploadBytes+1024*1024)
	if err := r.ParseMultipartForm(imghost.MaxUploadBytes); err != nil {
		writeErr(w, http.StatusBadRequest, "failed to parse multipart upload: "+err.Error())
		return
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "missing multipart field 'file'")
		return
	}
	defer file.Close()

	data, err := io.ReadAll(io.LimitReader(file, imghost.MaxUploadBytes+1))
	if err != nil {
		writeErr(w, http.StatusBadRequest, "failed to read uploaded file")
		return
	}
	if len(data) > imghost.MaxUploadBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, "image exceeds 15 MiB limit")
		return
	}

	ct := http.DetectContentType(data)
	ext := strings.ToLower(path.Ext(header.Filename))
	if !strings.HasPrefix(ct, "image/") && ext != ".svg" {
		writeErr(w, http.StatusBadRequest, "only image files are allowed (detected "+ct+")")
		return
	}

	res, err := s.uploader.Upload(r.Context(), provider, header.Filename, data)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRaw(w http.ResponseWriter, r *http.Request) {
	relRaw := r.PathValue("path")
	rel, err := gitlab.ValidateRelPath(relRaw)
	if err != nil {
		http.Error(w, "invalid path", http.StatusBadRequest)
		return
	}
	fullPath, err := s.resolveSafeFSPath(rel)
	if err != nil {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	info, err := os.Stat(fullPath)
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}
	// Ensure HTML files inside iframe work cleanly and static assets cache reasonably.
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, fullPath)
}

func (s *Server) handleSPA(w http.ResponseWriter, r *http.Request) {
	rel := strings.TrimPrefix(r.PathValue("path"), "/")
	if rel != "" && !strings.HasPrefix(rel, "browse/") && rel != "browse" {
		if f, err := s.distFS.Open(rel); err == nil {
			defer f.Close()
			if st, serr := f.Stat(); serr == nil && !st.IsDir() {
				if strings.HasPrefix(rel, "assets/") {
					w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
				}
				http.ServeContent(w, r, st.Name(), st.ModTime(), f.(io.ReadSeeker))
				return
			}
		}
	}

	data, err := fs.ReadFile(s.distFS, "index.html")
	if err != nil {
		http.Error(w, "frontend index.html missing", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(data)
}

func (s *Server) resolveSafeFSPath(rel string) (string, error) {
	repoAbs, err := filepath.Abs(s.repo.RepoDir())
	if err != nil {
		return "", err
	}
	full := filepath.Join(repoAbs, filepath.FromSlash(rel))
	relCheck, err := filepath.Rel(repoAbs, full)
	if err != nil || strings.HasPrefix(relCheck, "..") || filepath.IsAbs(relCheck) {
		return "", errors.New("path escapes repository root")
	}
	// Prevent symlink escape.
	if realFull, err := filepath.EvalSymlinks(full); err == nil {
		if realRepo, rerr := filepath.EvalSymlinks(repoAbs); rerr == nil {
			if rc, cerr := filepath.Rel(realRepo, realFull); cerr != nil || strings.HasPrefix(rc, "..") {
				return "", errors.New("symlink escapes repository root")
			}
		}
	}
	return full, nil
}

func (s *Server) requireSnapshot(w http.ResponseWriter) *repo.Snapshot {
	snap := s.repo.Snapshot()
	if snap == nil {
		writeErr(w, http.StatusServiceUnavailable, "repository index is initializing, please retry shortly")
		return nil
	}
	return snap
}

func (s *Server) rawURLFor(rel string) string {
	segs := strings.Split(rel, "/")
	for i, seg := range segs {
		segs[i] = url.PathEscape(seg)
	}
	return s.cfg.BasePath + "/raw/" + strings.Join(segs, "/")
}

func (s *Server) gitlabBlobURL(rel string) string {
	if s.cfg.GitLabURL == "" {
		return ""
	}
	return fmt.Sprintf("%s/%s/-/blob/%s/%s", s.cfg.GitLabURL, s.cfg.ArtifactsProject, s.cfg.GitBranch, rel)
}

func (s *Server) gitlabTreeURL(dir string) string {
	if s.cfg.GitLabURL == "" {
		return ""
	}
	if dir == "" {
		return fmt.Sprintf("%s/%s", s.cfg.GitLabURL, s.cfg.ArtifactsProject)
	}
	return fmt.Sprintf("%s/%s/-/tree/%s/%s", s.cfg.GitLabURL, s.cfg.ArtifactsProject, s.cfg.GitBranch, dir)
}

func findTreeNode(root *repo.TreeNode, dir string) *repo.TreeNode {
	if dir == "" {
		return root
	}
	cur := root
	for _, seg := range strings.Split(dir, "/") {
		var next *repo.TreeNode
		for _, c := range cur.Children {
			if c.Type == "d" && c.Name == seg {
				next = c
				break
			}
		}
		if next == nil {
			return nil
		}
		cur = next
	}
	return cur
}

func isProbablyText(data []byte) bool {
	if len(data) == 0 {
		return true
	}
	sample := data
	if len(sample) > 8192 {
		sample = sample[:8192]
	}
	for _, b := range sample {
		if b == 0 {
			return false
		}
	}
	return utf8.Valid(sample)
}

func parseIntClamped(raw string, def, min, max int) int {
	if raw == "" {
		return def
	}
	v, err := strconv.Atoi(raw)
	if err != nil {
		return def
	}
	if v < min {
		return min
	}
	if v > max {
		return max
	}
	return v
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		log.Printf("writeJSON error: %v", err)
	}
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}

type gzipResponseWriter struct {
	http.ResponseWriter
	gw         *gzip.Writer
	statusCode int
	headerSent bool
	disabled   bool
}

func (g *gzipResponseWriter) WriteHeader(code int) {
	if g.headerSent {
		return
	}
	g.statusCode = code
	g.headerSent = true
	if code == http.StatusNotModified || code == http.StatusNoContent {
		g.disabled = true
		g.ResponseWriter.WriteHeader(code)
		return
	}
	g.Header().Del("Content-Length")
	g.Header().Set("Content-Encoding", "gzip")
	g.Header().Add("Vary", "Accept-Encoding")
	g.ResponseWriter.WriteHeader(code)
}

func (g *gzipResponseWriter) Write(b []byte) (int, error) {
	if !g.headerSent {
		g.WriteHeader(http.StatusOK)
	}
	if g.disabled {
		return 0, nil
	}
	if g.gw == nil {
		g.gw = gzip.NewWriter(g.ResponseWriter)
	}
	return g.gw.Write(b)
}

func (g *gzipResponseWriter) Close() {
	if g.gw != nil {
		_ = g.gw.Close()
	}
}

func (s *Server) withGzip(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			next(w, r)
			return
		}
		grw := &gzipResponseWriter{ResponseWriter: w}
		defer grw.Close()
		next(grw, r)
	}
}
