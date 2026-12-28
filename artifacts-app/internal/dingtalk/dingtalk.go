package dingtalk

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"gpuworks.zstack.ai/artifacts-app/internal/config"
)

const (
	SessionCookieName = "gw_artifacts_dt_session"
	SessionTTL        = 7 * 24 * time.Hour
	StateTTL          = 10 * time.Minute
	RefreshInterval   = 30 * time.Minute
	DeptCacheTTL      = 30 * time.Minute
)

var (
	ErrNotMember   = errors.New("仅限本企业通讯录在职成员登录")
	ErrBadState    = errors.New("登录状态已过期，请重新扫码登录")
	ErrInactive    = errors.New("该账号已不在本企业通讯录或已停用")
)

// DeptInfo represents one department in the enterprise directory.
type DeptInfo struct {
	ID       int64  `json:"id"`
	ParentID int64  `json:"parent_id"`
	Name     string `json:"name"`
	Path     string `json:"path"`
}

// Identity is the verified enterprise DingTalk identity stored in the encrypted cookie.
type Identity struct {
	UserID      string    `json:"uid"`
	UnionID     string    `json:"unid,omitempty"`
	Name        string    `json:"n"`               // Enterprise directory real name
	AvatarURL   string    `json:"a,omitempty"`
	DeptIDs     []int64   `json:"dids,omitempty"`  // Direct department IDs
	AncDeptIDs  []int64   `json:"adids,omitempty"` // Direct + all ancestor department IDs (excluding root 1)
	DeptPaths   []string  `json:"dp,omitempty"`    // Full top-down department paths
	DeptNames   []string  `json:"dn,omitempty"`    // Unique department names along all chains
	IssuedAt    time.Time `json:"iat"`
	RefreshedAt time.Time `json:"rat"`
}

// PrimaryDept returns the first full department path, or empty string if none.
func (id *Identity) PrimaryDept() string {
	if id == nil || len(id.DeptPaths) == 0 {
		return ""
	}
	return id.DeptPaths[0]
}

// PublicIdentity is the safe view returned to browsers.
type PublicIdentity struct {
	UserID    string   `json:"user_id"`
	Name      string   `json:"name"`
	AvatarURL string   `json:"avatar_url,omitempty"`
	DeptPaths []string `json:"departments"`
	IsAdmin   bool     `json:"is_admin"`
}

func (id *Identity) Public(isAdmin bool) *PublicIdentity {
	if id == nil {
		return nil
	}
	depts := id.DeptPaths
	if depts == nil {
		depts = []string{}
	}
	return &PublicIdentity{
		UserID:    id.UserID,
		Name:      id.Name,
		AvatarURL: id.AvatarURL,
		DeptPaths: depts,
		IsAdmin:   isAdmin,
	}
}

type stateEntry struct {
	exp      time.Time
	returnTo string
}

type userCacheEntry struct {
	id  *Identity
	at  time.Time
	err error
}

// Manager handles DingTalk OAuth2 scan login, in-client JSAPI free login,
// directory resolution (real name + department chains), and encrypted sessions.
type Manager struct {
	cfg        *config.Config
	aead       cipher.AEAD
	httpClient *http.Client
	now        func() time.Time

	// Overridable API bases for unit tests.
	OAuthBase string
	APIBase   string
	OAPIBase  string

	mu        sync.Mutex
	states    map[string]stateEntry
	appToken  string
	tokenExp  time.Time
	deptByID  map[int64]DeptInfo
	deptTree  []DeptInfo
	deptAt    time.Time
	userCache map[string]userCacheEntry
}

func NewManager(cfg *config.Config) (*Manager, error) {
	// Derive a domain-separated AES-256 key so DingTalk cookies cannot be confused
	// with GitLab OAuth cookies even though both derive from SessionSecret.
	keySum := sha256.Sum256(append([]byte("dingtalk-gate:"), cfg.SessionSecret...))
	block, err := aes.NewCipher(keySum[:])
	if err != nil {
		return nil, fmt.Errorf("init dingtalk cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("init dingtalk gcm: %w", err)
	}
	return &Manager{
		cfg:        cfg,
		aead:       aead,
		httpClient: &http.Client{Timeout: 15 * time.Second},
		now:        time.Now,
		OAuthBase:  "https://login.dingtalk.com",
		APIBase:    "https://api.dingtalk.com",
		OAPIBase:   "https://oapi.dingtalk.com",
		states:     make(map[string]stateEntry),
		deptByID:   make(map[int64]DeptInfo),
		userCache:  make(map[string]userCacheEntry),
	}, nil
}

func (m *Manager) Enabled() bool {
	return m.cfg.DingTalkEnabled()
}

func (m *Manager) CorpID() string {
	return m.cfg.DingTalkCorpID
}

// SanitizeReturnTo restricts post-login redirects to paths under BasePath.
func (m *Manager) SanitizeReturnTo(raw string) string {
	bp := m.cfg.BasePath
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return bp + "/"
	}
	if (strings.HasPrefix(raw, bp+"/") || raw == bp) && !strings.HasPrefix(raw, "//") && !strings.Contains(raw, "\\") {
		return raw
	}
	return bp + "/"
}

// AuthURL generates the DingTalk OAuth2 QR-code login URL and saves state -> returnTo.
func (m *Manager) AuthURL(returnTo string) string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	state := m.cfg.DingTalkStatePrefix + hex.EncodeToString(b)
	now := m.now()

	m.mu.Lock()
	for k, v := range m.states {
		if now.After(v.exp) {
			delete(m.states, k)
		}
	}
	m.states[state] = stateEntry{
		exp:      now.Add(StateTTL),
		returnTo: m.SanitizeReturnTo(returnTo),
	}
	m.mu.Unlock()

	q := url.Values{}
	q.Set("redirect_uri", m.cfg.DingTalkRedirectURI)
	q.Set("response_type", "code")
	q.Set("client_id", m.cfg.DingTalkScanClientID)
	q.Set("scope", "openid corpid")
	q.Set("state", state)
	q.Set("prompt", "consent")
	return m.OAuthBase + "/oauth2/auth?" + q.Encode()
}

// ScanLogin exchanges the OAuth callback code for a verified enterprise directory Identity.
func (m *Manager) ScanLogin(ctx context.Context, code, state string) (*Identity, string, error) {
	now := m.now()
	m.mu.Lock()
	st, ok := m.states[state]
	delete(m.states, state)
	m.mu.Unlock()
	if !ok || now.After(st.exp) || strings.TrimSpace(code) == "" {
		return nil, "", ErrBadState
	}

	var tok struct {
		AccessToken string `json:"accessToken"`
		CorpID      string `json:"corpId"`
	}
	if err := m.callJSON(ctx, http.MethodPost, m.APIBase+"/v1.0/oauth2/userAccessToken", map[string]string{
		"clientId":     m.cfg.DingTalkScanClientID,
		"clientSecret": m.cfg.DingTalkScanClientSecret,
		"code":         code,
		"grantType":    "authorization_code",
	}, nil, &tok); err != nil {
		return nil, "", fmt.Errorf("换取钉钉用户凭证失败: %w", err)
	}
	if tok.AccessToken == "" {
		return nil, "", errors.New("钉钉未返回用户凭证")
	}
	if m.cfg.DingTalkCorpID != "" && tok.CorpID != "" && tok.CorpID != m.cfg.DingTalkCorpID {
		return nil, "", ErrNotMember
	}

	var me struct {
		Nick      string `json:"nick"`
		UnionID   string `json:"unionId"`
		AvatarURL string `json:"avatarUrl"`
	}
	if err := m.callJSON(ctx, http.MethodGet, m.APIBase+"/v1.0/contact/users/me", nil,
		map[string]string{"x-acs-dingtalk-access-token": tok.AccessToken}, &me); err != nil {
		return nil, "", fmt.Errorf("读取钉钉用户信息失败: %w", err)
	}
	if me.UnionID == "" {
		return nil, "", ErrNotMember
	}

	userID, err := m.userIDByUnionID(ctx, me.UnionID)
	if err != nil {
		return nil, "", err
	}
	if userID == "" {
		return nil, "", ErrNotMember
	}

	id, err := m.ResolveUser(ctx, userID, me.UnionID, me.AvatarURL)
	if err != nil {
		return nil, "", err
	}
	return id, st.returnTo, nil
}

// ClientLogin authenticates a user inside the DingTalk desktop/mobile client using JSAPI authCode.
func (m *Manager) ClientLogin(ctx context.Context, authCode string) (*Identity, error) {
	authCode = strings.TrimSpace(authCode)
	if authCode == "" {
		return nil, errors.New("缺少 authCode")
	}
	appTok, err := m.appAccessToken(ctx)
	if err != nil {
		return nil, fmt.Errorf("获取钉钉应用凭证失败: %w", err)
	}
	var resp struct {
		ErrCode int    `json:"errcode"`
		ErrMsg  string `json:"errmsg"`
		Result  struct {
			UserID  string `json:"userid"`
			UnionID string `json:"unionid"`
			Name    string `json:"name"`
		} `json:"result"`
	}
	if err := m.callJSON(ctx, http.MethodPost,
		m.OAPIBase+"/topapi/v2/user/getuserinfo?access_token="+url.QueryEscape(appTok),
		map[string]string{"code": authCode}, nil, &resp); err != nil {
		return nil, fmt.Errorf("钉钉免登请求失败: %w", err)
	}
	if resp.ErrCode != 0 || resp.Result.UserID == "" {
		return nil, fmt.Errorf("钉钉免登失败: %s (%d)", resp.ErrMsg, resp.ErrCode)
	}
	return m.ResolveUser(ctx, resp.Result.UserID, resp.Result.UnionID, "")
}

// ResolveUser fetches the user's enterprise directory real name and full department chains.
func (m *Manager) ResolveUser(ctx context.Context, userID, unionID, fallbackAvatar string) (*Identity, error) {
	appTok, err := m.appAccessToken(ctx)
	if err != nil {
		return nil, fmt.Errorf("获取钉钉应用凭证失败: %w", err)
	}

	var uresp struct {
		ErrCode int    `json:"errcode"`
		ErrMsg  string `json:"errmsg"`
		Result  struct {
			UserID     string  `json:"userid"`
			UnionID    string  `json:"unionid"`
			Name       string  `json:"name"`
			Avatar     string  `json:"avatar"`
			Active     *bool   `json:"active"`
			DeptIDList []int64 `json:"dept_id_list"`
		} `json:"result"`
	}
	if err := m.callJSON(ctx, http.MethodPost,
		m.OAPIBase+"/topapi/v2/user/get?access_token="+url.QueryEscape(appTok),
		map[string]string{"userid": userID}, nil, &uresp); err != nil {
		return nil, fmt.Errorf("查询钉钉通讯录用户失败: %w", err)
	}
	if uresp.ErrCode == 60121 {
		return nil, ErrNotMember
	}
	if uresp.ErrCode != 0 {
		return nil, fmt.Errorf("查询钉钉通讯录用户失败: %d %s", uresp.ErrCode, uresp.ErrMsg)
	}
	if uresp.Result.Active != nil && !*uresp.Result.Active {
		return nil, ErrInactive
	}
	realName := strings.TrimSpace(uresp.Result.Name)
	if realName == "" {
		return nil, ErrNotMember
	}
	if uresp.Result.UnionID != "" {
		unionID = uresp.Result.UnionID
	}
	avatar := uresp.Result.Avatar
	if avatar == "" {
		avatar = fallbackAvatar
	}

	// Ensure department tree cache is warm so we can resolve names fast.
	_ = m.ensureDeptCache(ctx, false)

	ancIDs, paths, names := m.resolveUserDepartments(ctx, appTok, userID, uresp.Result.DeptIDList)
	now := m.now()
	id := &Identity{
		UserID:      userID,
		UnionID:     unionID,
		Name:        realName,
		AvatarURL:   avatar,
		DeptIDs:     uresp.Result.DeptIDList,
		AncDeptIDs:  ancIDs,
		DeptPaths:   paths,
		DeptNames:   names,
		IssuedAt:    now,
		RefreshedAt: now,
	}

	m.mu.Lock()
	m.userCache[userID] = userCacheEntry{id: cloneIdentity(id), at: now}
	m.mu.Unlock()
	return id, nil
}

// MaybeRefreshSession re-checks the enterprise directory if the identity is stale.
// Returns (updatedIdentity, cookieUpdated, err). Only returns ErrNotMember / ErrInactive
// when DingTalk explicitly reports the user is gone or inactive; transient network errors
// fall back to the existing session identity.
func (m *Manager) MaybeRefreshSession(ctx context.Context, sess *Identity) (*Identity, bool, error) {
	if sess == nil || sess.UserID == "" || !m.Enabled() {
		return sess, false, nil
	}
	now := m.now()
	if !sess.RefreshedAt.IsZero() && now.Sub(sess.RefreshedAt) < RefreshInterval {
		return sess, false, nil
	}

	// Check short in-memory cache to avoid duplicate DingTalk calls on concurrent page fetches.
	m.mu.Lock()
	if ce, ok := m.userCache[sess.UserID]; ok && now.Sub(ce.at) < 5*time.Minute {
		m.mu.Unlock()
		if ce.err != nil {
			if errors.Is(ce.err, ErrNotMember) || errors.Is(ce.err, ErrInactive) {
				return nil, false, ce.err
			}
			return sess, false, nil
		}
		if ce.id != nil {
			updated := cloneIdentity(ce.id)
			updated.IssuedAt = sess.IssuedAt
			return updated, true, nil
		}
	}
	m.mu.Unlock()

	fresh, err := m.ResolveUser(ctx, sess.UserID, sess.UnionID, sess.AvatarURL)
	if err != nil {
		if errors.Is(err, ErrNotMember) || errors.Is(err, ErrInactive) {
			m.mu.Lock()
			m.userCache[sess.UserID] = userCacheEntry{at: now, err: err}
			m.mu.Unlock()
			return nil, false, err
		}
		// Transient DingTalk API failure: keep existing session rather than logging everyone out.
		return sess, false, nil
	}
	fresh.IssuedAt = sess.IssuedAt
	return fresh, true, nil
}

// ListDepartments returns the cached enterprise department list (sorted by full path).
func (m *Manager) ListDepartments(ctx context.Context, forceRefresh bool) ([]DeptInfo, error) {
	if !m.Enabled() {
		return []DeptInfo{}, nil
	}
	if err := m.ensureDeptCache(ctx, forceRefresh); err != nil {
		return nil, err
	}
	m.mu.Lock()
	out := make([]DeptInfo, len(m.deptTree))
	copy(out, m.deptTree)
	m.mu.Unlock()
	return out, nil
}

func (m *Manager) ensureDeptCache(ctx context.Context, force bool) error {
	now := m.now()
	m.mu.Lock()
	fresh := !force && len(m.deptTree) > 0 && now.Sub(m.deptAt) < DeptCacheTTL
	m.mu.Unlock()
	if fresh {
		return nil
	}

	appTok, err := m.appAccessToken(ctx)
	if err != nil {
		return err
	}

	byID := make(map[int64]DeptInfo)
	queue := []int64{1}
	visited := map[int64]bool{1: true}

	for len(queue) > 0 {
		pid := queue[0]
		queue = queue[1:]

		var resp struct {
			ErrCode int    `json:"errcode"`
			ErrMsg  string `json:"errmsg"`
			Result  []struct {
				DeptID   int64  `json:"dept_id"`
				ParentID int64  `json:"parent_id"`
				Name     string `json:"name"`
			} `json:"result"`
		}
		if err := m.callJSON(ctx, http.MethodPost,
			m.OAPIBase+"/topapi/v2/department/listsub?access_token="+url.QueryEscape(appTok),
			map[string]any{"dept_id": pid}, nil, &resp); err != nil {
			// If root fetch fails, return error; for deeper nodes, continue best-effort.
			if pid == 1 {
				return fmt.Errorf("拉取钉钉部门树失败: %w", err)
			}
			continue
		}
		if resp.ErrCode != 0 {
			if pid == 1 {
				return fmt.Errorf("拉取钉钉部门树失败: %d %s", resp.ErrCode, resp.ErrMsg)
			}
			continue
		}
		for _, item := range resp.Result {
			if item.DeptID <= 1 {
				continue
			}
			byID[item.DeptID] = DeptInfo{
				ID:       item.DeptID,
				ParentID: item.ParentID,
				Name:     strings.TrimSpace(item.Name),
			}
			if !visited[item.DeptID] {
				visited[item.DeptID] = true
				queue = append(queue, item.DeptID)
			}
		}
	}

	// Build full top-down paths for every department.
	var buildPath func(id int64, depth int) string
	buildPath = func(id int64, depth int) string {
		if depth > 16 {
			return ""
		}
		d, ok := byID[id]
		if !ok {
			return ""
		}
		if d.ParentID <= 1 {
			return d.Name
		}
		parentPath := buildPath(d.ParentID, depth+1)
		if parentPath == "" {
			return d.Name
		}
		return parentPath + "/" + d.Name
	}

	tree := make([]DeptInfo, 0, len(byID))
	for id, d := range byID {
		d.Path = buildPath(id, 0)
		byID[id] = d
		tree = append(tree, d)
	}
	sort.Slice(tree, func(i, j int) bool {
		if tree[i].Path != tree[j].Path {
			return tree[i].Path < tree[j].Path
		}
		return tree[i].ID < tree[j].ID
	})

	m.mu.Lock()
	m.deptByID = byID
	m.deptTree = tree
	m.deptAt = m.now()
	m.mu.Unlock()
	return nil
}

func (m *Manager) resolveUserDepartments(ctx context.Context, appTok, userID string, directIDs []int64) (ancIDs []int64, paths []string, names []string) {
	var resp struct {
		ErrCode int `json:"errcode"`
		Result  struct {
			ParentList []struct {
				ParentDeptIDList []int64 `json:"parent_dept_id_list"`
			} `json:"parent_list"`
		} `json:"result"`
	}
	err := m.callJSON(ctx, http.MethodPost,
		m.OAPIBase+"/topapi/v2/department/listparentbyuser?access_token="+url.QueryEscape(appTok),
		map[string]string{"userid": userID}, nil, &resp)

	var chains [][]int64
	if err == nil && resp.ErrCode == 0 && len(resp.Result.ParentList) > 0 {
		for _, p := range resp.Result.ParentList {
			if len(p.ParentDeptIDList) > 0 {
				chains = append(chains, p.ParentDeptIDList)
			}
		}
	}
	if len(chains) == 0 {
		for _, id := range directIDs {
			if id > 1 {
				chains = append(chains, []int64{id})
			}
		}
	}

	ancSeen := make(map[int64]bool)
	nameSeen := make(map[string]bool)
	pathSeen := make(map[string]bool)

	for _, chain := range chains {
		// chain from DingTalk is leaf -> ... -> top -> 1; reverse to top -> leaf.
		segs := make([]string, 0, len(chain))
		for i := len(chain) - 1; i >= 0; i-- {
			did := chain[i]
			if did <= 1 {
				continue
			}
			if !ancSeen[did] {
				ancSeen[did] = true
				ancIDs = append(ancIDs, did)
			}
			dname := m.deptNameByID(ctx, appTok, did)
			if dname != "" {
				segs = append(segs, dname)
				if !nameSeen[dname] {
					nameSeen[dname] = true
					names = append(names, dname)
				}
			}
		}
		if len(segs) > 0 {
			fullPath := strings.Join(segs, "/")
			if !pathSeen[fullPath] {
				pathSeen[fullPath] = true
				paths = append(paths, fullPath)
			}
		}
	}
	sort.Strings(paths)
	sort.Strings(names)
	return ancIDs, paths, names
}

func (m *Manager) deptNameByID(ctx context.Context, appTok string, deptID int64) string {
	m.mu.Lock()
	if d, ok := m.deptByID[deptID]; ok && d.Name != "" {
		m.mu.Unlock()
		return d.Name
	}
	m.mu.Unlock()

	var resp struct {
		ErrCode int `json:"errcode"`
		Result  struct {
			DeptID   int64  `json:"dept_id"`
			ParentID int64  `json:"parent_id"`
			Name     string `json:"name"`
		} `json:"result"`
	}
	if err := m.callJSON(ctx, http.MethodPost,
		m.OAPIBase+"/topapi/v2/department/get?access_token="+url.QueryEscape(appTok),
		map[string]any{"dept_id": deptID}, nil, &resp); err == nil && resp.ErrCode == 0 && resp.Result.Name != "" {
		name := strings.TrimSpace(resp.Result.Name)
		m.mu.Lock()
		m.deptByID[deptID] = DeptInfo{
			ID:       deptID,
			ParentID: resp.Result.ParentID,
			Name:     name,
		}
		m.mu.Unlock()
		return name
	}
	return ""
}

func (m *Manager) appAccessToken(ctx context.Context) (string, error) {
	now := m.now()
	m.mu.Lock()
	if m.appToken != "" && now.Before(m.tokenExp) {
		t := m.appToken
		m.mu.Unlock()
		return t, nil
	}
	m.mu.Unlock()

	var resp struct {
		AccessToken string `json:"accessToken"`
		ExpireIn    int    `json:"expireIn"`
	}
	if err := m.callJSON(ctx, http.MethodPost, m.APIBase+"/v1.0/oauth2/accessToken",
		map[string]string{
			"appKey":    m.cfg.DingTalkAppKey,
			"appSecret": m.cfg.DingTalkAppSecret,
		}, nil, &resp); err != nil {
		return "", err
	}
	if resp.AccessToken == "" {
		return "", errors.New("钉钉应用 accessToken 为空")
	}
	if resp.ExpireIn <= 0 {
		resp.ExpireIn = 7200
	}
	m.mu.Lock()
	m.appToken = resp.AccessToken
	m.tokenExp = now.Add(time.Duration(resp.ExpireIn)*time.Second - 2*time.Minute)
	m.mu.Unlock()
	return resp.AccessToken, nil
}

func (m *Manager) userIDByUnionID(ctx context.Context, unionID string) (string, error) {
	tok, err := m.appAccessToken(ctx)
	if err != nil {
		return "", fmt.Errorf("获取钉钉应用凭证失败: %w", err)
	}
	var resp struct {
		ErrCode int    `json:"errcode"`
		ErrMsg  string `json:"errmsg"`
		Result  struct {
			UserID string `json:"userid"`
		} `json:"result"`
	}
	if err := m.callJSON(ctx, http.MethodPost,
		m.OAPIBase+"/topapi/user/getbyunionid?access_token="+url.QueryEscape(tok),
		map[string]string{"unionid": unionID}, nil, &resp); err != nil {
		return "", err
	}
	switch resp.ErrCode {
	case 0:
		return resp.Result.UserID, nil
	case 60121:
		return "", nil
	default:
		return "", fmt.Errorf("钉钉通讯录查询失败: %d %s", resp.ErrCode, resp.ErrMsg)
	}
}

func (m *Manager) callJSON(ctx context.Context, method, endpoint string, body any, headers map[string]string, out any) error {
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, r)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d: %.240s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if out != nil {
		return json.Unmarshal(raw, out)
	}
	return nil
}

// ---- Encrypted Session Cookie ----

func (m *Manager) seal(v any) (string, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, m.aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	ct := m.aead.Seal(nonce, nonce, raw, nil)
	return base64.RawURLEncoding.EncodeToString(ct), nil
}

func (m *Manager) open(encoded string, dst any) error {
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return err
	}
	ns := m.aead.NonceSize()
	if len(raw) < ns {
		return errors.New("ciphertext too short")
	}
	pt, err := m.aead.Open(nil, raw[:ns], raw[ns:], nil)
	if err != nil {
		return err
	}
	return json.Unmarshal(pt, dst)
}

func (m *Manager) WriteSession(w http.ResponseWriter, id *Identity) error {
	val, err := m.seal(id)
	if err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     SessionCookieName,
		Value:    val,
		Path:     m.cfg.BasePath,
		HttpOnly: true,
		Secure:   m.cfg.CookieSecure,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(SessionTTL.Seconds()),
	})
	return nil
}

func (m *Manager) ClearSession(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     SessionCookieName,
		Value:    "",
		Path:     m.cfg.BasePath,
		HttpOnly: true,
		Secure:   m.cfg.CookieSecure,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
	})
}

func (m *Manager) ReadSession(r *http.Request) (*Identity, error) {
	c, err := r.Cookie(SessionCookieName)
	if err != nil {
		return nil, err
	}
	var id Identity
	if err := m.open(c.Value, &id); err != nil {
		return nil, err
	}
	if m.now().Sub(id.IssuedAt) > SessionTTL {
		return nil, errors.New("session expired")
	}
	if id.UserID == "" || id.Name == "" {
		return nil, errors.New("invalid dingtalk session")
	}
	return &id, nil
}

func cloneIdentity(in *Identity) *Identity {
	if in == nil {
		return nil
	}
	cp := *in
	cp.DeptIDs = append([]int64(nil), in.DeptIDs...)
	cp.AncDeptIDs = append([]int64(nil), in.AncDeptIDs...)
	cp.DeptPaths = append([]string(nil), in.DeptPaths...)
	cp.DeptNames = append([]string(nil), in.DeptNames...)
	return &cp
}
