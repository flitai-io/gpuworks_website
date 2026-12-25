package config

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"strings"
	"time"
)

// Config holds runtime configuration for artifacts-server.
type Config struct {
	ListenAddr   string
	BasePath     string
	PublicOrigin string

	RepoDir      string
	GitRemoteURL string
	GitBranch    string
	SyncInterval time.Duration

	GitLabURL         string
	GitLabToken       string
	ArtifactsProject  string
	MainProject       string
	OAuthClientID     string
	OAuthClientSecret string
	OAuthRedirectURI  string

	SessionSecret []byte
	CookieSecure  bool

	FreeImageAPIKey string
	PicuiToken      string
	PicuiBaseURL    string
	FreeImageURL    string
}

func LoadFromEnv() (*Config, error) {
	basePath := strings.TrimRight(envOr("ARTIFACTS_BASE_PATH", "/artifacts"), "/")
	if basePath == "" {
		basePath = "/artifacts"
	}
	publicOrigin := strings.TrimRight(envOr("ARTIFACTS_PUBLIC_ORIGIN", "https://gpuworks.zstack.ai"), "/")
	gitlabURL := strings.TrimRight(os.Getenv("GITLAB_URL"), "/")
	gitlabToken := strings.TrimSpace(os.Getenv("GITLAB_TOKEN"))
	artifactsProject := strings.Trim(envOr("ARTIFACTS_PROJECT_PATH", "wei.wang/gpuworks-artifacts"), "/")
	mainProject := strings.Trim(envOr("GITLAB_PROJECT_PATH", "wei.wang/gpuworks"), "/")
	branch := envOr("GITLAB_REF", "master")

	syncInterval := 90 * time.Second
	if raw := strings.TrimSpace(os.Getenv("ARTIFACTS_SYNC_INTERVAL")); raw != "" {
		d, err := time.ParseDuration(raw)
		if err != nil {
			return nil, fmt.Errorf("invalid ARTIFACTS_SYNC_INTERVAL %q: %w", raw, err)
		}
		syncInterval = d
	}

	remoteURL := strings.TrimSpace(os.Getenv("ARTIFACTS_GIT_REMOTE"))
	if remoteURL == "" && gitlabURL != "" {
		remoteURL = fmt.Sprintf("%s/%s.git", gitlabURL, artifactsProject)
	}

	redirectURI := strings.TrimSpace(os.Getenv("GITLAB_OAUTH_REDIRECT_URI"))
	if redirectURI == "" {
		redirectURI = publicOrigin + basePath + "/api/auth/callback"
	}

	secretStr := strings.TrimSpace(os.Getenv("ARTIFACTS_SESSION_SECRET"))
	var secret []byte
	if secretStr != "" {
		sum := sha256.Sum256([]byte(secretStr))
		secret = sum[:]
	} else {
		secret = make([]byte, 32)
		if _, err := rand.Read(secret); err != nil {
			return nil, fmt.Errorf("generate session secret: %w", err)
		}
	}

	cookieSecure := strings.HasPrefix(publicOrigin, "https://")
	if v := strings.TrimSpace(os.Getenv("ARTIFACTS_COOKIE_SECURE")); v != "" {
		cookieSecure = v == "1" || strings.EqualFold(v, "true")
	}

	freeKey := envOr("FREEIMAGE_API_KEY", "6d207e02198a847aa98d0a2a901485a5")

	return &Config{
		ListenAddr:        envOr("ARTIFACTS_LISTEN_ADDR", "127.0.0.1:8791"),
		BasePath:          basePath,
		PublicOrigin:      publicOrigin,
		RepoDir:           envOr("ARTIFACTS_REPO_DIR", "/home/zstack/gpuworks-site/artifacts-work/repo"),
		GitRemoteURL:      remoteURL,
		GitBranch:         branch,
		SyncInterval:      syncInterval,
		GitLabURL:         gitlabURL,
		GitLabToken:       gitlabToken,
		ArtifactsProject:  artifactsProject,
		MainProject:       mainProject,
		OAuthClientID:     strings.TrimSpace(os.Getenv("GITLAB_OAUTH_CLIENT_ID")),
		OAuthClientSecret: strings.TrimSpace(os.Getenv("GITLAB_OAUTH_CLIENT_SECRET")),
		OAuthRedirectURI:  redirectURI,
		SessionSecret:     secret,
		CookieSecure:      cookieSecure,
		FreeImageAPIKey:   freeKey,
		PicuiToken:        strings.TrimSpace(os.Getenv("PICUI_TOKEN")),
		PicuiBaseURL:      strings.TrimRight(envOr("PICUI_BASE_URL", "https://picui.cn/api/v1"), "/"),
		FreeImageURL:      envOr("FREEIMAGE_UPLOAD_URL", "https://freeimage.host/api/1/upload"),
	}, nil
}

func (c *Config) OAuthEnabled() bool {
	return c.GitLabURL != "" && c.OAuthClientID != "" && c.OAuthClientSecret != ""
}

func (c *Config) AuthRemoteURL() string {
	if c.GitRemoteURL == "" || c.GitLabToken == "" {
		return c.GitRemoteURL
	}
	if strings.HasPrefix(c.GitRemoteURL, "http://") {
		return "http://oauth2:" + c.GitLabToken + "@" + strings.TrimPrefix(c.GitRemoteURL, "http://")
	}
	if strings.HasPrefix(c.GitRemoteURL, "https://") {
		return "https://oauth2:" + c.GitLabToken + "@" + strings.TrimPrefix(c.GitRemoteURL, "https://")
	}
	return c.GitRemoteURL
}

func (c *Config) SessionKeyFingerprint() string {
	sum := sha256.Sum256(c.SessionSecret)
	return hex.EncodeToString(sum[:4])
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}
