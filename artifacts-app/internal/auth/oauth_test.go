package auth

import (
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"gpuworks.zstack.ai/artifacts-app/internal/config"
)

func TestOAuthLoginCallbackAndSession(t *testing.T) {
	mockGL := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth/token":
			_ = r.ParseForm()
			if r.FormValue("code") != "good-code" {
				http.Error(w, "bad code", http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  "tok-123",
				"refresh_token": "ref-456",
				"expires_in":    7200,
			})
		case "/api/v4/user":
			if r.Header.Get("Authorization") != "Bearer tok-123" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":       42,
				"username": "alice",
				"name":     "Alice",
				"email":    "alice@example.com",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockGL.Close()

	sum := sha256.Sum256([]byte("test-secret"))
	cfg := &config.Config{
		BasePath:          "/artifacts",
		PublicOrigin:      "https://gpuworks.zstack.ai",
		GitLabURL:         mockGL.URL,
		OAuthClientID:     "cid",
		OAuthClientSecret: "csec",
		OAuthRedirectURI:  "https://gpuworks.zstack.ai/artifacts/api/auth/callback",
		SessionSecret:     sum[:],
		CookieSecure:      false,
	}
	mgr, err := NewManager(cfg)
	if err != nil {
		t.Fatal(err)
	}

	// Step 1: StartLogin sets state cookie and redirects to GitLab authorize URL.
	loginReq := httptest.NewRequest(http.MethodGet, "/artifacts/api/auth/login?return_to=/artifacts/browse/work/demo.md", nil)
	loginRec := httptest.NewRecorder()
	mgr.StartLogin(loginRec, loginReq)
	if loginRec.Code != http.StatusFound {
		t.Fatalf("expected 302, got %d", loginRec.Code)
	}
	loc, err := url.Parse(loginRec.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	state := loc.Query().Get("state")
	if state == "" || loc.Query().Get("client_id") != "cid" || loc.Query().Get("scope") != "api" {
		t.Fatalf("unexpected authorize URL: %s", loc.String())
	}

	// Step 2: Callback exchanges code and writes encrypted session cookie.
	cbReq := httptest.NewRequest(http.MethodGet, "/artifacts/api/auth/callback?code=good-code&state="+url.QueryEscape(state), nil)
	for _, c := range loginRec.Result().Cookies() {
		cbReq.AddCookie(c)
	}
	cbRec := httptest.NewRecorder()
	mgr.HandleCallback(cbRec, cbReq)
	if cbRec.Code != http.StatusFound {
		t.Fatalf("callback expected 302, got %d: %s", cbRec.Code, cbRec.Body.String())
	}
	if got := cbRec.Header().Get("Location"); got != "/artifacts/browse/work/demo.md" {
		t.Fatalf("unexpected return_to redirect: %q", got)
	}

	// Step 3: ReadSession decrypts session cookie.
	meReq := httptest.NewRequest(http.MethodGet, "/artifacts/api/auth/me", nil)
	for _, c := range cbRec.Result().Cookies() {
		if c.Name == sessionCookieName {
			meReq.AddCookie(c)
		}
	}
	sess, err := mgr.ReadSession(meReq)
	if err != nil {
		t.Fatalf("ReadSession failed: %v", err)
	}
	if sess.Username != "alice" || sess.AccessToken != "tok-123" {
		t.Fatalf("unexpected session: %+v", sess)
	}

	// Open redirect prevention.
	if got := sanitizeReturnTo("https://evil.example/phish", "/artifacts"); !strings.HasPrefix(got, "/artifacts/") {
		t.Fatalf("open redirect not blocked: %q", got)
	}
}
