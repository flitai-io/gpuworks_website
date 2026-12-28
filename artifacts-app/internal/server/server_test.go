package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gpuworks.zstack.ai/artifacts-app/internal/auth"
	"gpuworks.zstack.ai/artifacts-app/internal/config"
	"gpuworks.zstack.ai/artifacts-app/internal/gitlab"
	"gpuworks.zstack.ai/artifacts-app/internal/imghost"
	"gpuworks.zstack.ai/artifacts-app/internal/repo"
)

func setupTestServer(t *testing.T) (*Server, *auth.Manager) {
	t.Helper()
	dir := t.TempDir()
	run := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	write := func(rel string, data []byte) {
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	run("init", "-b", "master")
	run("config", "user.name", "Wei")
	run("config", "user.email", "wei@example.com")
	write("README.md", []byte("# Root\n\nHome page"))
	// Minimal valid 1x1 PNG header so http.DetectContentType returns image/png.
	pngBytes := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	}
	write("work/2026-12-25-demo/article/中文文档.md", []byte("# 中文文档\n\n![图](images/图1.png)\n"))
	write("work/2026-12-25-demo/article/images/图1.png", pngBytes)
	write("work/2026-12-25-demo/article/中文报告.html", []byte("<!doctype html><html><body>ok</body></html>"))
	run("add", ".")
	run("commit", "-m", "init")

	rm := repo.NewManager(repo.Options{RepoDir: dir, Branch: "master", SkipFetch: true})
	if _, _, err := rm.Sync(context.Background(), true); err != nil {
		t.Fatal(err)
	}

	sum := sha256.Sum256([]byte("secret"))
	cfg := &config.Config{
		BasePath:         "/artifacts",
		PublicOrigin:     "https://gpuworks.zstack.ai",
		RepoDir:          dir,
		GitBranch:        "master",
		GitLabURL:        "http://gitlab.local",
		ArtifactsProject: "wei.wang/gpuworks-artifacts",
		MainProject:      "wei.wang/gpuworks",
		SessionSecret:    sum[:],
	}
	am, err := auth.NewManager(cfg)
	if err != nil {
		t.Fatal(err)
	}
	gl := gitlab.NewClient(cfg.GitLabURL, cfg.ArtifactsProject, cfg.GitBranch)
	up := imghost.NewUploader("", "", "", "")
	srv, err := New(cfg, rm, am, gl, up)
	if err != nil {
		t.Fatal(err)
	}
	return srv, am
}

func TestServerEndpointsRawChineseAndAuthGuards(t *testing.T) {
	srv, _ := setupTestServer(t)
	h := srv.Handler()

	// 1. Raw Chinese PNG serves true image/png content-type (never HTML wrapper).
	rawImgPath := "/artifacts/raw/work/2026-12-25-demo/article/images/" + url.PathEscape("图1.png")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, rawImgPath, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("raw png expected 200, got %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "image/png") {
		t.Fatalf("raw png expected image/png, got %q", ct)
	}

	// 2. Path traversal blocked on raw endpoint.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/artifacts/raw/..%2F..%2Fetc%2Fpasswd", nil))
	if rec.Code != http.StatusBadRequest && rec.Code != http.StatusForbidden && rec.Code != http.StatusNotFound {
		t.Fatalf("expected path traversal rejection, got %d", rec.Code)
	}

	// 3. Tree ETag + 304 Not Modified works cleanly with gzip Accept-Encoding.
	reqTree := httptest.NewRequest(http.MethodGet, "/artifacts/api/tree", nil)
	reqTree.Header.Set("Accept-Encoding", "gzip")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, reqTree)
	if rec.Code != http.StatusOK || rec.Header().Get("ETag") == "" {
		t.Fatalf("tree expected 200+ETag, got %d etag=%q", rec.Code, rec.Header().Get("ETag"))
	}
	etag := rec.Header().Get("ETag")

	reqTree304 := httptest.NewRequest(http.MethodGet, "/artifacts/api/tree", nil)
	reqTree304.Header.Set("Accept-Encoding", "gzip")
	reqTree304.Header.Set("If-None-Match", etag)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, reqTree304)
	if rec.Code != http.StatusNotModified || rec.Body.Len() != 0 {
		t.Fatalf("expected clean 304 empty body, got %d len=%d", rec.Code, rec.Body.Len())
	}

	// 4. Search finds Chinese doc.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/artifacts/api/search?q="+url.QueryEscape("中文文档"), nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("search expected 200, got %d", rec.Code)
	}
	var sr struct {
		Hits []repo.SearchHit `json:"hits"`
	}
	_ = json.NewDecoder(rec.Body).Decode(&sr)
	if len(sr.Hits) == 0 {
		t.Fatal("expected at least 1 search hit for 中文文档")
	}

	// 5. Unauthenticated MR submit returns 401.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/artifacts/api/mr", bytes.NewBufferString(`{"mode":"edit","path":"README.md","content":"x"}`)))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated MR expected 401, got %d", rec.Code)
	}

	// 6. Unauthenticated image host upload returns 401.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/artifacts/api/upload-image?provider=freeimage", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated upload expected 401, got %d", rec.Code)
	}

	// 7. SPA fallback serves index.html for Chinese HTML browse route.
	browseHTML := "/artifacts/browse/work/2026-12-25-demo/article/" + url.PathEscape("中文报告.html")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, browseHTML, nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("SPA browse route expected 200 html, got %d %q", rec.Code, rec.Header().Get("Content-Type"))
	}

	// 8. Vendored diagram engines are served with cache headers and JS content-type (never HTML fallback).
	for _, vp := range []string{
		"/artifacts/vendor/mermaid/mermaid.min.js",
		"/artifacts/vendor/echarts/echarts.min.js",
		"/artifacts/vendor/infographic/infographic.min.js",
		"/artifacts/vendor/markmap/markmap.js",
		"/artifacts/vendor/plantuml/plantuml.js",
		"/artifacts/vendor/plantuml/viz-global.js",
	} {
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, vp, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("vendor asset %s expected 200, got %d", vp, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "javascript") {
			t.Fatalf("vendor asset %s expected javascript content-type, got %q", vp, ct)
		}
		if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "max-age=") {
			t.Fatalf("vendor asset %s expected Cache-Control max-age, got %q", vp, cc)
		}
	}

	_ = time.Now()
}
