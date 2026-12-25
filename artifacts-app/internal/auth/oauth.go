package auth

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"gpuworks.zstack.ai/artifacts-app/internal/config"
)

const (
	sessionCookieName = "gw_artifacts_session"
	stateCookieName   = "gw_artifacts_oauth_state"
	sessionTTL        = 14 * 24 * time.Hour
)

// Session represents an authenticated GitLab user session stored in an encrypted cookie.
type Session struct {
	UserID       int64     `json:"uid"`
	Username     string    `json:"u"`
	Name         string    `json:"n"`
	Email        string    `json:"e,omitempty"`
	AvatarURL    string    `json:"a,omitempty"`
	AccessToken  string    `json:"at"`
	RefreshToken string    `json:"rt,omitempty"`
	ExpiresAt    time.Time `json:"exp,omitempty"`
	IssuedAt     time.Time `json:"iat"`
}

// PublicUser is the safe user info returned to the browser.
type PublicUser struct {
	ID        int64  `json:"id"`
	Username  string `json:"username"`
	Name      string `json:"name"`
	Email     string `json:"email,omitempty"`
	AvatarURL string `json:"avatar_url,omitempty"`
}

func (s *Session) Public() *PublicUser {
	if s == nil {
		return nil
	}
	return &PublicUser{
		ID:        s.UserID,
		Username:  s.Username,
		Name:      s.Name,
		Email:     s.Email,
		AvatarURL: s.AvatarURL,
	}
}

type Manager struct {
	cfg        *config.Config
	aead       cipher.AEAD
	httpClient *http.Client
}

func NewManager(cfg *config.Config) (*Manager, error) {
	block, err := aes.NewCipher(cfg.SessionSecret)
	if err != nil {
		return nil, fmt.Errorf("init session cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("init session gcm: %w", err)
	}
	return &Manager{
		cfg:        cfg,
		aead:       aead,
		httpClient: &http.Client{Timeout: 20 * time.Second},
	}, nil
}

func (m *Manager) Enabled() bool {
	return m.cfg.OAuthEnabled()
}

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

type oauthStatePayload struct {
	State    string    `json:"s"`
	ReturnTo string    `json:"r"`
	Exp      time.Time `json:"e"`
}

func (m *Manager) WriteSession(w http.ResponseWriter, sess *Session) error {
	val, err := m.seal(sess)
	if err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    val,
		Path:     m.cfg.BasePath,
		HttpOnly: true,
		Secure:   m.cfg.CookieSecure,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(sessionTTL.Seconds()),
	})
	return nil
}

func (m *Manager) ClearSession(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     m.cfg.BasePath,
		HttpOnly: true,
		Secure:   m.cfg.CookieSecure,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
	})
}

func (m *Manager) ReadSession(r *http.Request) (*Session, error) {
	c, err := r.Cookie(sessionCookieName)
	if err != nil {
		return nil, err
	}
	var sess Session
	if err := m.open(c.Value, &sess); err != nil {
		return nil, err
	}
	if time.Since(sess.IssuedAt) > sessionTTL {
		return nil, errors.New("session expired")
	}
	if sess.AccessToken == "" || sess.Username == "" {
		return nil, errors.New("invalid session")
	}
	return &sess, nil
}

// StartLogin initiates the GitLab OAuth2 Authorization Code flow.
func (m *Manager) StartLogin(w http.ResponseWriter, r *http.Request) {
	if !m.Enabled() {
		http.Error(w, "GitLab OAuth is not configured on this server", http.StatusServiceUnavailable)
		return
	}
	returnTo := sanitizeReturnTo(r.URL.Query().Get("return_to"), m.cfg.BasePath)
	buf := make([]byte, 24)
	_, _ = rand.Read(buf)
	state := base64.RawURLEncoding.EncodeToString(buf)

	cookieVal, err := m.seal(oauthStatePayload{
		State:    state,
		ReturnTo: returnTo,
		Exp:      time.Now().Add(10 * time.Minute),
	})
	if err != nil {
		http.Error(w, "failed to create oauth state", http.StatusInternalServerError)
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     stateCookieName,
		Value:    cookieVal,
		Path:     m.cfg.BasePath,
		HttpOnly: true,
		Secure:   m.cfg.CookieSecure,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   600,
	})

	q := url.Values{
		"client_id":     {m.cfg.OAuthClientID},
		"redirect_uri":  {m.cfg.OAuthRedirectURI},
		"response_type": {"code"},
		"state":         {state},
		"scope":         {"api"},
	}
	target := m.cfg.GitLabURL + "/oauth/authorize?" + q.Encode()
	http.Redirect(w, r, target, http.StatusFound)
}

// HandleCallback validates OAuth state, exchanges code for token, fetches GitLab user, and sets the session cookie.
func (m *Manager) HandleCallback(w http.ResponseWriter, r *http.Request) {
	if !m.Enabled() {
		http.Error(w, "GitLab OAuth is not configured", http.StatusServiceUnavailable)
		return
	}
	if errParam := r.URL.Query().Get("error"); errParam != "" {
		desc := r.URL.Query().Get("error_description")
		http.Error(w, fmt.Sprintf("GitLab OAuth error: %s (%s)", errParam, desc), http.StatusBadRequest)
		return
	}

	code := strings.TrimSpace(r.URL.Query().Get("code"))
	state := strings.TrimSpace(r.URL.Query().Get("state"))
	if code == "" || state == "" {
		http.Error(w, "missing code or state", http.StatusBadRequest)
		return
	}

	sc, err := r.Cookie(stateCookieName)
	if err != nil {
		http.Error(w, "missing oauth state cookie", http.StatusBadRequest)
		return
	}
	// Clear state cookie immediately.
	http.SetCookie(w, &http.Cookie{
		Name:     stateCookieName,
		Value:    "",
		Path:     m.cfg.BasePath,
		HttpOnly: true,
		Secure:   m.cfg.CookieSecure,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
	})

	var sp oauthStatePayload
	if err := m.open(sc.Value, &sp); err != nil || sp.State != state || time.Now().After(sp.Exp) {
		http.Error(w, "invalid or expired oauth state", http.StatusBadRequest)
		return
	}

	tok, err := m.exchangeCode(r.Context(), code)
	if err != nil {
		http.Error(w, fmt.Sprintf("failed to exchange GitLab token: %v", err), http.StatusBadGateway)
		return
	}

	user, err := m.fetchUser(r.Context(), tok.AccessToken)
	if err != nil {
		http.Error(w, fmt.Sprintf("failed to fetch GitLab user: %v", err), http.StatusBadGateway)
		return
	}

	var exp time.Time
	if tok.ExpiresIn > 0 {
		exp = time.Now().Add(time.Duration(tok.ExpiresIn) * time.Second)
	}
	sess := &Session{
		UserID:       user.ID,
		Username:     user.Username,
		Name:         user.Name,
		Email:        user.Email,
		AvatarURL:    user.AvatarURL,
		AccessToken:  tok.AccessToken,
		RefreshToken: tok.RefreshToken,
		ExpiresAt:    exp,
		IssuedAt:     time.Now(),
	}
	if err := m.WriteSession(w, sess); err != nil {
		http.Error(w, "failed to store session", http.StatusInternalServerError)
		return
	}

	dest := sanitizeReturnTo(sp.ReturnTo, m.cfg.BasePath)
	http.Redirect(w, r, dest, http.StatusFound)
}

// RefreshSession attempts to refresh an expired OAuth token using the refresh_token.
func (m *Manager) RefreshSession(ctx context.Context, sess *Session) (*Session, error) {
	if sess == nil || sess.RefreshToken == "" || !m.Enabled() {
		return nil, errors.New("refresh token unavailable")
	}
	form := url.Values{
		"client_id":     {m.cfg.OAuthClientID},
		"client_secret": {m.cfg.OAuthClientSecret},
		"refresh_token": {sess.RefreshToken},
		"grant_type":    {"refresh_token"},
		"redirect_uri":  {m.cfg.OAuthRedirectURI},
	}
	tok, err := m.postToken(ctx, form)
	if err != nil {
		return nil, err
	}
	next := *sess
	next.AccessToken = tok.AccessToken
	if tok.RefreshToken != "" {
		next.RefreshToken = tok.RefreshToken
	}
	if tok.ExpiresIn > 0 {
		next.ExpiresAt = time.Now().Add(time.Duration(tok.ExpiresIn) * time.Second)
	}
	return &next, nil
}

type tokenResponse struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	TokenType    string `json:"token_type"`
	ExpiresIn    int64  `json:"expires_in"`
}

func (m *Manager) exchangeCode(ctx context.Context, code string) (*tokenResponse, error) {
	form := url.Values{
		"client_id":     {m.cfg.OAuthClientID},
		"client_secret": {m.cfg.OAuthClientSecret},
		"code":          {code},
		"grant_type":    {"authorization_code"},
		"redirect_uri":  {m.cfg.OAuthRedirectURI},
	}
	return m.postToken(ctx, form)
}

func (m *Manager) postToken(ctx context.Context, form url.Values) (*tokenResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.cfg.GitLabURL+"/oauth/token", strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("gitlab token endpoint HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var tok tokenResponse
	if err := json.Unmarshal(body, &tok); err != nil {
		return nil, err
	}
	if tok.AccessToken == "" {
		return nil, errors.New("empty access_token in response")
	}
	return &tok, nil
}

func (m *Manager) fetchUser(ctx context.Context, accessToken string) (*PublicUser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.cfg.GitLabURL+"/api/v4/user", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("gitlab /user HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var u PublicUser
	if err := json.Unmarshal(body, &u); err != nil {
		return nil, err
	}
	if u.Username == "" {
		return nil, errors.New("empty username from gitlab")
	}
	return &u, nil
}

func sanitizeReturnTo(raw, basePath string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return basePath + "/"
	}
	// Only allow relative paths under basePath to prevent open redirects.
	if strings.HasPrefix(raw, basePath+"/") || raw == basePath {
		if !strings.HasPrefix(raw, "//") {
			return raw
		}
	}
	return basePath + "/"
}
