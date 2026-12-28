package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gpuworks.zstack.ai/artifacts-app/internal/access"
	"gpuworks.zstack.ai/artifacts-app/internal/audit"
	"gpuworks.zstack.ai/artifacts-app/internal/auth"
	"gpuworks.zstack.ai/artifacts-app/internal/config"
	"gpuworks.zstack.ai/artifacts-app/internal/dingtalk"
	"gpuworks.zstack.ai/artifacts-app/internal/gitlab"
	"gpuworks.zstack.ai/artifacts-app/internal/imghost"
	"gpuworks.zstack.ai/artifacts-app/internal/repo"
)

func setupGatedTestServer(t *testing.T) (*Server, *dingtalk.Manager, *auth.Manager, *access.Store, *audit.Logger) {
	t.Helper()
	root := t.TempDir()
	repoDir := filepath.Join(root, "repo")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	run := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = repoDir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	run("init", "-b", "master")
	run("config", "user.name", "Wei")
	run("config", "user.email", "wei@example.com")
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("# Home\nhello"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", ".")
	run("commit", "-m", "init")

	rm := repo.NewManager(repo.Options{RepoDir: repoDir, Branch: "master", SkipFetch: true})
	if _, _, err := rm.Sync(context.Background(), true); err != nil {
		t.Fatal(err)
	}

	sum := sha256.Sum256([]byte("gated-test-secret"))
	cfg := &config.Config{
		BasePath:                 "/artifacts",
		PublicOrigin:             "https://gpuworks.zstack.ai",
		RepoDir:                  repoDir,
		DataDir:                  root,
		GitBranch:                "master",
		GitLabURL:                "http://gitlab.local",
		ArtifactsProject:         "wei.wang/gpuworks-artifacts",
		MainProject:              "wei.wang/gpuworks",
		OAuthClientID:            "gl-cid",
		OAuthClientSecret:        "gl-sec",
		DingTalkAppKey:           "dt-key",
		DingTalkAppSecret:        "dt-sec",
		DingTalkCorpID:           "corp-1",
		DingTalkScanClientID:     "scan-key",
		DingTalkScanClientSecret: "scan-sec",
		DingTalkRedirectURI:      "https://zsvirtstats.zstack.ai/api/oauth/callback",
		DingTalkStatePrefix:      "gwa-",
		DingTalkAdminUsers:       []string{"王为", "邹烨", "杨旻玮"},
		AuditRetentionDays:       180,
		AuditMaxBytes:            10 * 1024 * 1024,
		SessionSecret:            sum[:],
	}

	am, err := auth.NewManager(cfg)
	if err != nil {
		t.Fatal(err)
	}
	dt, err := dingtalk.NewManager(cfg)
	if err != nil {
		t.Fatal(err)
	}
	acc, err := access.NewStore(cfg.AccessFilePath(), cfg.DingTalkAdminUsers, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	aud, err := audit.NewLogger(audit.Options{
		Dir:           cfg.AuditDirPath(),
		RetentionDays: cfg.AuditRetentionDays,
		MaxBytes:      cfg.AuditMaxBytes,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = aud.Close() })

	gl := gitlab.NewClient(cfg.GitLabURL, cfg.ArtifactsProject, cfg.GitBranch)
	up := imghost.NewUploader("", "", "", "")
	srv, err := New(cfg, rm, am, gl, up, Deps{DingTalk: dt, Access: acc, Audit: aud})
	if err != nil {
		t.Fatal(err)
	}
	return srv, dt, am, acc, aud
}

func makeDTCookie(t *testing.T, dt *dingtalk.Manager, id *dingtalk.Identity) *http.Cookie {
	t.Helper()
	rec := httptest.NewRecorder()
	if err := dt.WriteSession(rec, id); err != nil {
		t.Fatal(err)
	}
	return rec.Result().Cookies()[0]
}

func TestDingTalkGateAllowlistAdminAuditAndGitLabCoexistence(t *testing.T) {
	srv, dt, am, _, aud := setupGatedTestServer(t)
	h := srv.Handler()

	// 1. /healthz stays anonymous.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("/healthz expected 200, got %d", rec.Code)
	}

	// 2. Unauthenticated browser request gets DingTalk login page; API gets 401.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/artifacts/", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "钉钉扫码登录") {
		t.Fatalf("expected DingTalk login page, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/artifacts/api/meta", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated API expected 401, got %d", rec.Code)
	}

	now := time.Now()
	outsiderID := &dingtalk.Identity{
		UserID:      "u-out",
		Name:        "访客乙",
		DeptIDs:     []int64{900},
		AncDeptIDs:  []int64{800, 900},
		DeptPaths:   []string{"外部合作/临时组"},
		DeptNames:   []string{"外部合作", "临时组"},
		IssuedAt:    now,
		RefreshedAt: now,
	}
	outsiderCookie := makeDTCookie(t, dt, outsiderID)

	// 3. Authenticated but not allowed -> 403 deny page & 403 API.
	req := httptest.NewRequest(http.MethodGet, "/artifacts/", nil)
	req.AddCookie(outsiderCookie)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "访客乙") || !strings.Contains(rec.Body.String(), "王为 / 邹烨 / 杨旻玮") {
		t.Fatalf("expected 403 deny page mentioning user and admins, got %d", rec.Code)
	}

	// 4. Admin adds department "产品研发中心" (include children) and user "访客乙".
	adminID := &dingtalk.Identity{
		UserID:      "u-admin",
		Name:        "王为",
		DeptIDs:     []int64{100},
		AncDeptIDs:  []int64{100},
		DeptPaths:   []string{"产品研发中心"},
		DeptNames:   []string{"产品研发中心"},
		IssuedAt:    now,
		RefreshedAt: now,
	}
	adminCookie := makeDTCookie(t, dt, adminID)

	addDeptReq := httptest.NewRequest(http.MethodPost, "/artifacts/api/admin/departments",
		bytes.NewBufferString(`{"dept_id":100,"name":"产品研发中心","include_children":true}`))
	addDeptReq.AddCookie(adminCookie)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, addDeptReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("admin add dept failed: %d %s", rec.Code, rec.Body.String())
	}

	addUserReq := httptest.NewRequest(http.MethodPost, "/artifacts/api/admin/users",
		bytes.NewBufferString(`{"name":"访客乙"}`))
	addUserReq.AddCookie(adminCookie)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, addUserReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("admin add user failed: %d %s", rec.Code, rec.Body.String())
	}

	// 5. Now 访客乙 can browse README.md AND hold a separate GitLab OAuth cookie without conflict.
	glRec := httptest.NewRecorder()
	if err := am.WriteSession(glRec, &auth.Session{
		UserID:      42,
		Username:    "guest_b",
		Name:        "Guest B",
		AccessToken: "gl-tok",
		IssuedAt:    now,
	}); err != nil {
		t.Fatal(err)
	}
	glCookie := glRec.Result().Cookies()[0]

	fileReq := httptest.NewRequest(http.MethodGet, "/artifacts/api/file?path=README.md", nil)
	fileReq.AddCookie(outsiderCookie)
	fileReq.AddCookie(glCookie)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, fileReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("allowed user file fetch expected 200, got %d %s", rec.Code, rec.Body.String())
	}

	// /api/auth/me returns BOTH GitLab user and DingTalk user cleanly.
	meReq := httptest.NewRequest(http.MethodGet, "/artifacts/api/auth/me", nil)
	meReq.AddCookie(outsiderCookie)
	meReq.AddCookie(glCookie)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, meReq)
	var meBody struct {
		Authenticated bool             `json:"authenticated"`
		User          *auth.PublicUser `json:"user"`
		DingTalkUser  struct {
			Name    string `json:"name"`
			IsAdmin bool   `json:"is_admin"`
		} `json:"dingtalk_user"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&meBody); err != nil {
		t.Fatal(err)
	}
	if !meBody.Authenticated || meBody.User.Username != "guest_b" || meBody.DingTalkUser.Name != "访客乙" || meBody.DingTalkUser.IsAdmin {
		t.Fatalf("unexpected /api/auth/me coexistence payload: %+v", meBody)
	}

	// Non-admin gets 403 on admin endpoints.
	nonAdminReq := httptest.NewRequest(http.MethodGet, "/artifacts/api/admin/audit", nil)
	nonAdminReq.AddCookie(outsiderCookie)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, nonAdminReq)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-admin audit expected 403, got %d", rec.Code)
	}

	// GitLab logout clears only GitLab cookie, leaving DingTalk access intact.
	glLogoutReq := httptest.NewRequest(http.MethodPost, "/artifacts/api/auth/logout", nil)
	glLogoutReq.AddCookie(outsiderCookie)
	glLogoutReq.AddCookie(glCookie)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, glLogoutReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("gitlab logout expected 200, got %d", rec.Code)
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == dingtalk.SessionCookieName {
			t.Fatalf("gitlab logout must NOT touch dingtalk session cookie")
		}
	}

	// 6. Department member (sub-department under 产品研发中心) is automatically allowed.
	deptMemberID := &dingtalk.Identity{
		UserID:      "u-dev",
		Name:        "研发丙",
		DeptIDs:     []int64{205},
		AncDeptIDs:  []int64{100, 205},
		DeptPaths:   []string{"产品研发中心/AI基础设施部"},
		DeptNames:   []string{"产品研发中心", "AI基础设施部"},
		IssuedAt:    now,
		RefreshedAt: now,
	}
	deptReq := httptest.NewRequest(http.MethodGet, "/artifacts/", nil)
	deptReq.AddCookie(makeDTCookie(t, dt, deptMemberID))
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, deptReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("sub-department member expected 200, got %d", rec.Code)
	}

	// 7. Admin queries audit log and sees denied + admin_op + view events.
	auditReq := httptest.NewRequest(http.MethodGet, "/artifacts/api/admin/audit?days=7", nil)
	auditReq.AddCookie(adminCookie)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, auditReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("admin audit expected 200, got %d %s", rec.Code, rec.Body.String())
	}
	var qr audit.QueryResult
	if err := json.NewDecoder(rec.Body).Decode(&qr); err != nil {
		t.Fatal(err)
	}
	if qr.TotalMatch < 4 {
		t.Fatalf("expected at least 4 audit records (denied, add_dept, add_user, view), got %d", qr.TotalMatch)
	}
	if qr.Storage.RetentionDays != 180 {
		t.Fatalf("expected 180d retention, got %d", qr.Storage.RetentionDays)
	}
	_ = aud
}
