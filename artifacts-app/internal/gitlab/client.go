package gitlab

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strings"
	"time"
)

var (
	ErrUnauthorized = errors.New("gitlab unauthorized")
	ErrConflict     = errors.New("file changed on target branch since editing started")
)

type Client struct {
	BaseURL     string
	ProjectPath string
	TargetRef   string
	HTTPClient  *http.Client
}

func NewClient(baseURL, projectPath, targetRef string) *Client {
	if targetRef == "" {
		targetRef = "master"
	}
	return &Client{
		BaseURL:     strings.TrimRight(baseURL, "/"),
		ProjectPath: strings.Trim(projectPath, "/"),
		TargetRef:   targetRef,
		HTTPClient:  &http.Client{Timeout: 30 * time.Second},
	}
}

func (c *Client) projectAPI() string {
	return c.BaseURL + "/api/v4/projects/" + url.PathEscape(c.ProjectPath)
}

type Attachment struct {
	Path          string `json:"path"`
	Base64Content string `json:"base64_content"`
}

type SubmitMRRequest struct {
	Mode          string       `json:"mode"` // "edit" or "create"
	Path          string       `json:"path"`
	Content       string       `json:"content"`
	BaseCommit    string       `json:"base_commit,omitempty"`
	Force         bool         `json:"force,omitempty"`
	Title         string       `json:"title"`
	Description   string       `json:"description,omitempty"`
	CommitMessage string       `json:"commit_message"`
	Branch        string       `json:"branch,omitempty"`
	Attachments   []Attachment `json:"attachments,omitempty"`
	Username      string       `json:"-"`
}

type SubmitMRResult struct {
	IID       int    `json:"iid"`
	WebURL    string `json:"web_url"`
	Title     string `json:"title"`
	Branch    string `json:"branch"`
	CommitSHA string `json:"commit_sha"`
}

type OpenMR struct {
	IID          int       `json:"iid"`
	Title        string    `json:"title"`
	WebURL       string    `json:"web_url"`
	SourceBranch string    `json:"source_branch"`
	AuthorName   string    `json:"author_name"`
	AuthorUser   string    `json:"author_username"`
	UpdatedAt    time.Time `json:"updated_at"`
}

var (
	branchSafeRe = regexp.MustCompile(`[^a-zA-Z0-9._/-]+`)
	allowedImgExts = map[string]bool{
		".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true, ".svg": true,
	}
)

const maxAttachmentRawBytes = 10 * 1024 * 1024 // 10 MiB

// ValidateRelPath ensures a repo-relative path is clean and safe.
func ValidateRelPath(raw string) (string, error) {
	p := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	p = strings.TrimPrefix(p, "/")
	if p == "" {
		return "", errors.New("path is required")
	}
	clean := path.Clean(p)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "/") {
		return "", fmt.Errorf("invalid path: %q", raw)
	}
	for _, seg := range strings.Split(clean, "/") {
		if seg == ".git" || seg == "" {
			return "", fmt.Errorf("forbidden path segment in %q", raw)
		}
	}
	return clean, nil
}

// SubmitMR creates a branch off TargetRef, commits the markdown change (+ optional image attachments), and opens a Merge Request.
// Direct commits to TargetRef/master/main are explicitly forbidden.
func (c *Client) SubmitMR(ctx context.Context, bearerToken string, req SubmitMRRequest) (*SubmitMRResult, error) {
	if bearerToken == "" {
		return nil, ErrUnauthorized
	}
	relPath, err := ValidateRelPath(req.Path)
	if err != nil {
		return nil, err
	}
	if strings.ToLower(path.Ext(relPath)) != ".md" {
		return nil, errors.New("only .md files can be edited or created online")
	}
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode != "edit" && mode != "create" {
		return nil, fmt.Errorf("invalid mode %q: expected edit or create", req.Mode)
	}

	// Validate attachments before mutating GitLab.
	type commitAction struct {
		Action   string `json:"action"`
		FilePath string `json:"file_path"`
		Content  string `json:"content"`
		Encoding string `json:"encoding,omitempty"`
	}
	actions := make([]commitAction, 0, 1+len(req.Attachments))
	seenPaths := map[string]bool{relPath: true}

	// Check current state of target file on TargetRef.
	existing, exists, err := c.getFileMeta(ctx, bearerToken, relPath, c.TargetRef)
	if err != nil {
		return nil, err
	}
	if mode == "create" && exists {
		return nil, fmt.Errorf("file %q already exists on %s", relPath, c.TargetRef)
	}
	if mode == "edit" {
		if !exists {
			return nil, fmt.Errorf("file %q does not exist on %s", relPath, c.TargetRef)
		}
		if !req.Force && req.BaseCommit != "" && existing.LastCommitID != "" && existing.LastCommitID != req.BaseCommit {
			// Check if file's last commit on branch actually differs from base_commit.
			// Note: BaseCommit passed by UI is the snapshot HEAD or file's last commit; if HEAD matches repo HEAD or file hasn't changed since BaseCommit, allow.
			// We compare against file's last_commit_id OR check if repo HEAD == BaseCommit.
			headSHA, _ := c.getBranchHead(ctx, bearerToken, c.TargetRef)
			if headSHA != "" && req.BaseCommit != headSHA {
				return nil, fmt.Errorf("%w (remote last commit %s)", ErrConflict, existing.LastCommitID)
			}
		}
	}

	mdAction := "update"
	if mode == "create" {
		mdAction = "create"
	}
	actions = append(actions, commitAction{
		Action:   mdAction,
		FilePath: relPath,
		Content:  req.Content,
		Encoding: "text",
	})

	for _, att := range req.Attachments {
		attPath, err := ValidateRelPath(att.Path)
		if err != nil {
			return nil, fmt.Errorf("attachment %q: %w", att.Path, err)
		}
		if seenPaths[attPath] {
			return nil, fmt.Errorf("duplicate file path in commit: %q", attPath)
		}
		seenPaths[attPath] = true
		ext := strings.ToLower(path.Ext(attPath))
		if !allowedImgExts[ext] {
			return nil, fmt.Errorf("unsupported attachment extension %q", ext)
		}
		b64 := strings.TrimSpace(att.Base64Content)
		if idx := strings.Index(b64, ";base64,"); idx >= 0 {
			b64 = b64[idx+len(";base64,"):]
		}
		decoded, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			return nil, fmt.Errorf("invalid base64 for attachment %q: %w", attPath, err)
		}
		if len(decoded) == 0 || len(decoded) > maxAttachmentRawBytes {
			return nil, fmt.Errorf("attachment %q size %d out of bounds (max 10 MiB)", attPath, len(decoded))
		}
		_, attExists, err := c.getFileMeta(ctx, bearerToken, attPath, c.TargetRef)
		if err != nil {
			return nil, err
		}
		act := "create"
		if attExists {
			act = "update"
		}
		actions = append(actions, commitAction{
			Action:   act,
			FilePath: attPath,
			Content:  b64,
			Encoding: "base64",
		})
	}

	branch := sanitizeBranchName(req.Branch)
	if branch == "" {
		branch = generateBranchName(req.Username, relPath)
	}
	if strings.EqualFold(branch, c.TargetRef) || strings.EqualFold(branch, "master") || strings.EqualFold(branch, "main") {
		return nil, errors.New("direct commits to default branch are not allowed; please use a feature branch")
	}

	title := strings.TrimSpace(req.Title)
	if title == "" {
		if mode == "create" {
			title = "docs: add " + path.Base(relPath)
		} else {
			title = "docs: update " + path.Base(relPath)
		}
	}
	commitMsg := strings.TrimSpace(req.CommitMessage)
	if commitMsg == "" {
		commitMsg = title
	}
	desc := strings.TrimSpace(req.Description)
	if desc == "" {
		desc = fmt.Sprintf("Edited via GPUWorks Artifacts web editor.\n\n- Target file: `%s`", relPath)
		if len(req.Attachments) > 0 {
			desc += fmt.Sprintf("\n- Image attachments: %d file(s)", len(req.Attachments))
		}
	}

	// 1. Create branch from TargetRef.
	if err := c.createBranch(ctx, bearerToken, branch, c.TargetRef); err != nil {
		return nil, fmt.Errorf("create branch %q: %w", branch, err)
	}

	// 2. Commit all actions atomically onto the new branch.
	commitBody := map[string]any{
		"branch":         branch,
		"commit_message": commitMsg,
		"actions":        actions,
	}
	var commitResp struct {
		ID string `json:"id"`
	}
	if err := c.doJSON(ctx, http.MethodPost, c.projectAPI()+"/repository/commits", bearerToken, commitBody, &commitResp); err != nil {
		return nil, fmt.Errorf("create commit: %w", err)
	}

	// 3. Create Merge Request targeting TargetRef.
	mrBody := map[string]any{
		"source_branch":        branch,
		"target_branch":        c.TargetRef,
		"title":                title,
		"description":          desc,
		"remove_source_branch": true,
	}
	var mrResp struct {
		IID    int    `json:"iid"`
		WebURL string `json:"web_url"`
		Title  string `json:"title"`
	}
	if err := c.doJSON(ctx, http.MethodPost, c.projectAPI()+"/merge_requests", bearerToken, mrBody, &mrResp); err != nil {
		return nil, fmt.Errorf("create merge request: %w", err)
	}

	return &SubmitMRResult{
		IID:       mrResp.IID,
		WebURL:    mrResp.WebURL,
		Title:     mrResp.Title,
		Branch:    branch,
		CommitSHA: commitResp.ID,
	}, nil
}

// ListOpenMRs returns recent open merge requests on the artifacts repository.
func (c *Client) ListOpenMRs(ctx context.Context, token string, usePrivateHeader bool) ([]OpenMR, error) {
	if token == "" || c.BaseURL == "" {
		return nil, nil
	}
	endpoint := c.projectAPI() + "/merge_requests?state=opened&order_by=updated_at&sort=desc&per_page=30"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	if usePrivateHeader {
		req.Header.Set("PRIVATE-TOKEN", token)
	} else {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode == http.StatusUnauthorized {
		return nil, ErrUnauthorized
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("list MRs HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var raw []struct {
		IID          int       `json:"iid"`
		Title        string    `json:"title"`
		WebURL       string    `json:"web_url"`
		SourceBranch string    `json:"source_branch"`
		UpdatedAt    time.Time `json:"updated_at"`
		Author       struct {
			Name     string `json:"name"`
			Username string `json:"username"`
		} `json:"author"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, err
	}
	out := make([]OpenMR, 0, len(raw))
	for _, r := range raw {
		out = append(out, OpenMR{
			IID:          r.IID,
			Title:        r.Title,
			WebURL:       r.WebURL,
			SourceBranch: r.SourceBranch,
			AuthorName:   r.Author.Name,
			AuthorUser:   r.Author.Username,
			UpdatedAt:    r.UpdatedAt,
		})
	}
	return out, nil
}

type fileMetaResp struct {
	LastCommitID string `json:"last_commit_id"`
	BlobID       string `json:"blob_id"`
}

func (c *Client) getFileMeta(ctx context.Context, bearerToken, relPath, ref string) (*fileMetaResp, bool, error) {
	endpoint := c.projectAPI() + "/repository/files/" + url.PathEscape(relPath) + "?ref=" + url.QueryEscape(ref)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, false, err
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken)
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, false, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode == http.StatusNotFound {
		return nil, false, nil
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return nil, false, ErrUnauthorized
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, false, fmt.Errorf("check file HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var meta fileMetaResp
	if err := json.Unmarshal(body, &meta); err != nil {
		return nil, false, err
	}
	return &meta, true, nil
}

func (c *Client) getBranchHead(ctx context.Context, bearerToken, ref string) (string, error) {
	endpoint := c.projectAPI() + "/repository/branches/" + url.PathEscape(ref)
	var br struct {
		Commit struct {
			ID string `json:"id"`
		} `json:"commit"`
	}
	if err := c.doJSON(ctx, http.MethodGet, endpoint, bearerToken, nil, &br); err != nil {
		return "", err
	}
	return br.Commit.ID, nil
}

func (c *Client) createBranch(ctx context.Context, bearerToken, branch, ref string) error {
	endpoint := c.projectAPI() + "/repository/branches?branch=" + url.QueryEscape(branch) + "&ref=" + url.QueryEscape(ref)
	return c.doJSON(ctx, http.MethodPost, endpoint, bearerToken, nil, nil)
}

func (c *Client) doJSON(ctx context.Context, method, endpoint, bearerToken string, payload any, out any) error {
	var bodyReader io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, bodyReader)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode == http.StatusUnauthorized {
		return ErrUnauthorized
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("gitlab HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBody)))
	}
	if out != nil && len(respBody) > 0 {
		return json.Unmarshal(respBody, out)
	}
	return nil
}

func sanitizeBranchName(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = branchSafeRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-./")
	for strings.Contains(s, "..") {
		s = strings.ReplaceAll(s, "..", "-")
	}
	for strings.Contains(s, "//") {
		s = strings.ReplaceAll(s, "//", "/")
	}
	return s
}

func generateBranchName(username, relPath string) string {
	userSlug := sanitizeBranchName(strings.ToLower(username))
	if userSlug == "" {
		userSlug = "user"
	}
	base := strings.TrimSuffix(path.Base(relPath), path.Ext(relPath))
	slug := sanitizeBranchName(strings.ToLower(base))
	if slug == "" {
		slug = "doc"
	}
	if len(slug) > 32 {
		slug = strings.TrimRight(slug[:32], "-._")
	}
	ts := time.Now().UTC().Format("20060102-150405")
	return fmt.Sprintf("web-edit/%s/%s-%s", userSlug, slug, ts)
}
