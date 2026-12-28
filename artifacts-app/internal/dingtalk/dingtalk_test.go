package dingtalk

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"gpuworks.zstack.ai/artifacts-app/internal/config"
)

func TestDingTalkScanAndClientLoginAndDepts(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1.0/oauth2/userAccessToken":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"accessToken": "user-tok",
				"corpId":      "corp-123",
			})
		case "/v1.0/contact/users/me":
			if r.Header.Get("x-acs-dingtalk-access-token") != "user-tok" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"nick":      "阿为@ZStack",
				"unionId":   "union-wei",
				"avatarUrl": "https://img.example/wei.png",
			})
		case "/v1.0/oauth2/accessToken":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"accessToken": "app-tok",
				"expireIn":    7200,
			})
		case "/topapi/user/getbyunionid":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode": 0,
				"result":  map[string]any{"userid": "u-001"},
			})
		case "/topapi/v2/user/getuserinfo":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode": 0,
				"result":  map[string]any{"userid": "u-001", "unionid": "union-wei", "name": "王为"},
			})
		case "/topapi/v2/user/get":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode": 0,
				"result": map[string]any{
					"userid":       "u-001",
					"unionid":      "union-wei",
					"name":         "王为", // real directory name, NOT nick
					"active":       true,
					"dept_id_list": []int64{200},
				},
			})
		case "/topapi/v2/department/listsub":
			var body struct {
				DeptID int64 `json:"dept_id"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			switch body.DeptID {
			case 1:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"errcode": 0,
					"result":  []map[string]any{{"dept_id": 100, "parent_id": 1, "name": "产品研发中心"}},
				})
			case 100:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"errcode": 0,
					"result":  []map[string]any{{"dept_id": 200, "parent_id": 100, "name": "GPUWorks团队"}},
				})
			default:
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "result": []any{}})
			}
		case "/topapi/v2/department/listparentbyuser":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode": 0,
				"result": map[string]any{
					"parent_list": []map[string]any{
						{"parent_dept_id_list": []int64{200, 100, 1}},
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	sum := sha256.Sum256([]byte("test-secret-32-bytes-long-enough"))
	cfg := &config.Config{
		BasePath:                 "/artifacts",
		DingTalkAppKey:           "app-key",
		DingTalkAppSecret:        "app-sec",
		DingTalkCorpID:           "corp-123",
		DingTalkScanClientID:     "scan-id",
		DingTalkScanClientSecret: "scan-sec",
		DingTalkRedirectURI:      "https://zsvirtstats.zstack.ai/api/oauth/callback",
		DingTalkStatePrefix:      "gwa-",
		SessionSecret:            sum[:],
	}
	mgr, err := NewManager(cfg)
	if err != nil {
		t.Fatal(err)
	}
	mgr.APIBase = ts.URL
	mgr.OAPIBase = ts.URL

	authURL := mgr.AuthURL("/artifacts/browse/work/plan.md")
	u, err := url.Parse(authURL)
	if err != nil {
		t.Fatal(err)
	}
	state := u.Query().Get("state")
	if !strings.HasPrefix(state, "gwa-") {
		t.Fatalf("expected gwa- prefix, got %q", state)
	}

	id, returnTo, err := mgr.ScanLogin(context.Background(), "code-xyz", state)
	if err != nil {
		t.Fatalf("ScanLogin failed: %v", err)
	}
	if returnTo != "/artifacts/browse/work/plan.md" {
		t.Fatalf("unexpected returnTo: %q", returnTo)
	}
	if id.Name != "王为" {
		t.Fatalf("expected real directory name 王为, got %q", id.Name)
	}
	if id.PrimaryDept() != "产品研发中心/GPUWorks团队" {
		t.Fatalf("unexpected primary dept: %q (all=%v)", id.PrimaryDept(), id.DeptPaths)
	}
	if len(id.AncDeptIDs) != 2 || id.AncDeptIDs[0] != 100 || id.AncDeptIDs[1] != 200 {
		t.Fatalf("unexpected anc dept IDs: %v", id.AncDeptIDs)
	}

	// Test encrypted session cookie roundtrip.
	rec := httptest.NewRecorder()
	if err := mgr.WriteSession(rec, id); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/artifacts/", nil)
	for _, c := range rec.Result().Cookies() {
		req.AddCookie(c)
	}
	got, err := mgr.ReadSession(req)
	if err != nil {
		t.Fatalf("ReadSession failed: %v", err)
	}
	if got.Name != "王为" || got.PrimaryDept() != "产品研发中心/GPUWorks团队" {
		t.Fatalf("unexpected session: %+v", got)
	}

	// Test client free-login.
	cid, err := mgr.ClientLogin(context.Background(), "free-code")
	if err != nil {
		t.Fatalf("ClientLogin failed: %v", err)
	}
	if cid.Name != "王为" || cid.UserID != "u-001" {
		t.Fatalf("unexpected client login identity: %+v", cid)
	}

	// Test ListDepartments.
	depts, err := mgr.ListDepartments(context.Background(), true)
	if err != nil {
		t.Fatalf("ListDepartments failed: %v", err)
	}
	if len(depts) != 2 || depts[0].Path != "产品研发中心" || depts[1].Path != "产品研发中心/GPUWorks团队" {
		t.Fatalf("unexpected dept tree: %+v", depts)
	}

	// State is single-use.
	if _, _, err := mgr.ScanLogin(context.Background(), "code-xyz", state); err != ErrBadState {
		t.Fatalf("expected ErrBadState on replay, got %v", err)
	}

	// SanitizeReturnTo rejects open redirects.
	if got := mgr.SanitizeReturnTo("https://evil.com/x"); got != "/artifacts/" {
		t.Fatalf("open redirect not blocked: %q", got)
	}

	_ = time.Now()
}
