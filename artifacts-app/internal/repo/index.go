package repo

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// FileMeta stores indexed metadata for a single file in the repository.
type FileMeta struct {
	Path          string    `json:"path"`
	Name          string    `json:"name"`
	Dir           string    `json:"dir"`
	Ext           string    `json:"ext"`
	Size          int64     `json:"size"`
	IsMarkdown    bool      `json:"is_markdown"`
	IsHTML        bool      `json:"is_html"`
	IsImage       bool      `json:"is_image"`
	Ignored       bool      `json:"ignored"`
	Title         string    `json:"title,omitempty"`
	Summary       string    `json:"summary,omitempty"`
	Status        string    `json:"status,omitempty"`
	LastCommit    string    `json:"last_commit,omitempty"`
	LastCommitMsg string    `json:"last_commit_msg,omitempty"`
	LastAuthor    string    `json:"last_author,omitempty"`
	UpdatedAt     time.Time `json:"updated_at"`
}

// CommitInfo summarizes a recent git commit.
type CommitInfo struct {
	SHA       string    `json:"sha"`
	ShortSHA  string    `json:"short_sha"`
	Author    string    `json:"author"`
	Subject   string    `json:"subject"`
	Timestamp time.Time `json:"timestamp"`
	Files     []string  `json:"files"`
}

// TreeNode represents a node in the repository sidebar file tree.
type TreeNode struct {
	Name       string      `json:"n"`
	Path       string      `json:"p"`
	Type       string      `json:"t"` // "d" or "f"
	Title      string      `json:"title,omitempty"`
	Status     string      `json:"status,omitempty"`
	Ignored    bool        `json:"ign,omitempty"`
	UpdatedUnix int64      `json:"u,omitempty"`
	Children   []*TreeNode `json:"ch,omitempty"`
}

// SearchHit represents a single search result.
type SearchHit struct {
	Path        string    `json:"path"`
	Name        string    `json:"name"`
	Title       string    `json:"title,omitempty"`
	Status      string    `json:"status,omitempty"`
	Snippet     string    `json:"snippet,omitempty"`
	MatchType   string    `json:"match_type"` // "path", "title", "content"
	Score       int       `json:"score"`
	IsMarkdown  bool      `json:"is_markdown"`
	IsHTML      bool      `json:"is_html"`
	IsImage     bool      `json:"is_image"`
	Ignored     bool      `json:"ignored"`
	UpdatedAt   time.Time `json:"updated_at"`
	LastAuthor  string    `json:"last_author,omitempty"`
}

type mdDoc struct {
	meta      *FileMeta
	pathLower string
	titleLow  string
	bodyRaw   string
	bodyLower string
}

// Snapshot is an immutable, point-in-time index of the git checkout.
type Snapshot struct {
	HeadCommit    string
	ShortCommit   string
	HeadMessage   string
	HeadAuthor    string
	HeadTimestamp time.Time
	SyncedAt      time.Time
	Branch        string

	Tree          *TreeNode
	FilesByPath   map[string]*FileMeta
	DirPaths      map[string]bool
	RecentFiles   []*FileMeta
	RecentCommits []CommitInfo
	TotalFiles    int
	TotalDirs     int

	searchDocs []mdDoc
	allFiles   []*FileMeta
}

// Manager synchronizes the local git clone and serves atomic read snapshots.
type Manager struct {
	repoDir      string
	remoteURL    string
	branch       string
	syncMu       sync.Mutex
	snap         atomic.Pointer[Snapshot]
	lastSyncErr  atomic.Value // string
	skipFetch    bool
}

type Options struct {
	RepoDir   string
	RemoteURL string
	Branch    string
	SkipFetch bool // useful in unit tests with a local pre-populated repo
}

func NewManager(opts Options) *Manager {
	branch := opts.Branch
	if branch == "" {
		branch = "master"
	}
	m := &Manager{
		repoDir:   opts.RepoDir,
		remoteURL: opts.RemoteURL,
		branch:    branch,
		skipFetch: opts.SkipFetch,
	}
	m.lastSyncErr.Store("")
	return m
}

func (m *Manager) RepoDir() string { return m.repoDir }
func (m *Manager) Branch() string  { return m.branch }

func (m *Manager) Snapshot() *Snapshot {
	return m.snap.Load()
}

func (m *Manager) LastSyncError() string {
	if v, ok := m.lastSyncErr.Load().(string); ok {
		return v
	}
	return ""
}

// Sync fetches latest changes (unless SkipFetch) and rebuilds the index if HEAD changed or force is true.
func (m *Manager) Sync(ctx context.Context, force bool) (*Snapshot, bool, error) {
	m.syncMu.Lock()
	defer m.syncMu.Unlock()

	if !m.skipFetch {
		if err := m.ensureCheckout(ctx); err != nil {
			m.lastSyncErr.Store(err.Error())
			return m.snap.Load(), false, err
		}
	}

	headSHA, shortSHA, headAuthor, headTime, headSubject, err := m.readHeadCommit(ctx)
	if err != nil {
		m.lastSyncErr.Store(err.Error())
		return m.snap.Load(), false, err
	}

	prev := m.snap.Load()
	if !force && prev != nil && prev.HeadCommit == headSHA {
		m.lastSyncErr.Store("")
		return prev, false, nil
	}

	next, err := m.buildSnapshot(ctx, headSHA, shortSHA, headAuthor, headTime, headSubject)
	if err != nil {
		m.lastSyncErr.Store(err.Error())
		return prev, false, err
	}
	m.snap.Store(next)
	m.lastSyncErr.Store("")
	return next, true, nil
}

func (m *Manager) ensureCheckout(ctx context.Context) error {
	if m.remoteURL == "" {
		return fmt.Errorf("git remote URL is empty")
	}
	gitDir := filepath.Join(m.repoDir, ".git")
	if _, err := os.Stat(gitDir); os.IsNotExist(err) {
		if err := os.MkdirAll(filepath.Dir(m.repoDir), 0o755); err != nil {
			return fmt.Errorf("create parent dir: %w", err)
		}
		tmpDir := m.repoDir + ".cloning"
		_ = os.RemoveAll(tmpDir)
		if _, err := runGit(ctx, "", "clone", "--branch", m.branch, "--single-branch", m.remoteURL, tmpDir); err != nil {
			_ = os.RemoveAll(tmpDir)
			return fmt.Errorf("git clone: %w", err)
		}
		if err := os.Rename(tmpDir, m.repoDir); err != nil {
			return fmt.Errorf("rename cloned repo: %w", err)
		}
		return nil
	}

	// Keep remote URL updated in case token changed.
	if _, err := runGit(ctx, m.repoDir, "remote", "set-url", "origin", m.remoteURL); err != nil {
		return fmt.Errorf("git remote set-url: %w", err)
	}
	if _, err := runGit(ctx, m.repoDir, "fetch", "--prune", "origin", m.branch); err != nil {
		return fmt.Errorf("git fetch: %w", err)
	}
	if _, err := runGit(ctx, m.repoDir, "reset", "--hard", "FETCH_HEAD"); err != nil {
		return fmt.Errorf("git reset: %w", err)
	}
	if _, err := runGit(ctx, m.repoDir, "clean", "-fd"); err != nil {
		return fmt.Errorf("git clean: %w", err)
	}
	return nil
}

func (m *Manager) readHeadCommit(ctx context.Context) (sha, shortSHA, author string, ts time.Time, subject string, err error) {
	out, err := runGit(ctx, m.repoDir, "log", "-1", "--format=%H%x00%h%x00%an%x00%aI%x00%s", "HEAD")
	if err != nil {
		return "", "", "", time.Time{}, "", fmt.Errorf("read HEAD commit: %w", err)
	}
	parts := strings.Split(strings.TrimSpace(string(out)), "\x00")
	if len(parts) < 5 {
		return "", "", "", time.Time{}, "", fmt.Errorf("unexpected git log HEAD output")
	}
	t, _ := time.Parse(time.RFC3339, parts[3])
	return parts[0], parts[1], parts[2], t, parts[4], nil
}

func runGit(ctx context.Context, dir string, args ...string) ([]byte, error) {
	fullArgs := append([]string{"-c", "core.quotepath=false"}, args...)
	cmd := exec.CommandContext(ctx, "git", fullArgs...)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		// Sanitize stderr so embedded tokens in remote URLs are never leaked.
		msg := sanitizeGitErr(stderr.String())
		return nil, fmt.Errorf("%w: %s", err, msg)
	}
	return stdout.Bytes(), nil
}

func sanitizeGitErr(s string) string {
	s = strings.TrimSpace(s)
	// Strip oauth2:<token>@
	for _, scheme := range []string{"http://oauth2:", "https://oauth2:"} {
		for {
			idx := strings.Index(s, scheme)
			if idx < 0 {
				break
			}
			at := strings.Index(s[idx:], "@")
			if at < 0 {
				break
			}
			s = s[:idx+len(scheme)] + "<redacted>" + s[idx+at:]
		}
	}
	return s
}

type fileGitMeta struct {
	commitSHA string
	shortSHA  string
	author    string
	subject   string
	ts        time.Time
}

func (m *Manager) scanGitHistory(ctx context.Context) (map[string]fileGitMeta, []CommitInfo, error) {
	out, err := runGit(ctx, m.repoDir, "log", "--no-renames", "--name-status", "--format=COMMIT%x00%H%x00%h%x00%aI%x00%an%x00%s")
	if err != nil {
		return nil, nil, fmt.Errorf("scan git history: %w", err)
	}

	byFile := make(map[string]fileGitMeta, 4096)
	recentCommits := make([]CommitInfo, 0, 100)

	scanner := bufio.NewScanner(bytes.NewReader(out))
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)

	var curCommit *CommitInfo
	var curMeta fileGitMeta

	flushCommit := func() {
		if curCommit != nil && len(recentCommits) < 100 {
			recentCommits = append(recentCommits, *curCommit)
		}
		curCommit = nil
	}

	for scanner.Scan() {
		line := scanner.Text()
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "COMMIT\x00") {
			flushCommit()
			parts := strings.SplitN(line, "\x00", 6)
			if len(parts) < 6 {
				continue
			}
			t, _ := time.Parse(time.RFC3339, parts[3])
			curMeta = fileGitMeta{
				commitSHA: parts[1],
				shortSHA:  parts[2],
				ts:        t,
				author:    parts[4],
				subject:   parts[5],
			}
			if len(recentCommits) < 100 {
				curCommit = &CommitInfo{
					SHA:       parts[1],
					ShortSHA:  parts[2],
					Timestamp: t,
					Author:    parts[4],
					Subject:   parts[5],
				}
			}
			continue
		}

		// File status line: "M\tpath/to/file"
		tab := strings.IndexByte(line, '\t')
		if tab <= 0 {
			continue
		}
		status := line[:tab]
		rel := strings.TrimSpace(line[tab+1:])
		if rel == "" {
			continue
		}
		if curCommit != nil && len(curCommit.Files) < 50 && status != "D" {
			curCommit.Files = append(curCommit.Files, rel)
		}
		if _, exists := byFile[rel]; !exists {
			byFile[rel] = curMeta
		}
	}
	flushCommit()
	return byFile, recentCommits, scanner.Err()
}

func loadIgnoreSet(repoDir string) map[string]bool {
	res := make(map[string]bool)
	data, err := os.ReadFile(filepath.Join(repoDir, ".ignore"))
	if err != nil {
		return res
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		res[strings.TrimPrefix(line, "/")] = true
	}
	return res
}

func (m *Manager) buildSnapshot(ctx context.Context, headSHA, shortSHA, headAuthor string, headTime time.Time, headSubject string) (*Snapshot, error) {
	gitHistory, recentCommits, err := m.scanGitHistory(ctx)
	if err != nil {
		return nil, err
	}
	ignored := loadIgnoreSet(m.repoDir)

	filesByPath := make(map[string]*FileMeta, 8192)
	dirPaths := make(map[string]bool, 1024)
	var allFiles []*FileMeta
	var searchDocs []mdDoc

	err = filepath.WalkDir(m.repoDir, func(fullPath string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		name := d.Name()
		if d.IsDir() {
			if name == ".git" {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if name == ".git" || name == ".gitignore" || name == ".ignore" {
			return nil
		}
		relFS, err := filepath.Rel(m.repoDir, fullPath)
		if err != nil {
			return nil
		}
		rel := filepath.ToSlash(relFS)
		if strings.HasPrefix(rel, ".git/") {
			return nil
		}

		info, err := d.Info()
		if err != nil {
			return nil
		}
		ext := strings.ToLower(path.Ext(name))
		isMD := ext == ".md"
		isHTML := ext == ".html" || ext == ".htm"
		isImg := isImageExt(ext)

		dir := path.Dir(rel)
		if dir == "." {
			dir = ""
		}
		for cur := dir; cur != ""; {
			dirPaths[cur] = true
			p := path.Dir(cur)
			if p == "." {
				break
			}
			cur = p
		}

		fm := &FileMeta{
			Path:       rel,
			Name:       name,
			Dir:        dir,
			Ext:        ext,
			Size:       info.Size(),
			IsMarkdown: isMD,
			IsHTML:     isHTML,
			IsImage:    isImg,
			Ignored:    ignored[rel],
			UpdatedAt:  info.ModTime(),
		}

		if gm, ok := gitHistory[rel]; ok {
			fm.LastCommit = gm.shortSHA
			fm.LastCommitMsg = gm.subject
			fm.LastAuthor = gm.author
			if !gm.ts.IsZero() {
				fm.UpdatedAt = gm.ts
			}
		}

		if isMD && info.Size() <= 2*1024*1024 {
			if rawBytes, rerr := os.ReadFile(fullPath); rerr == nil {
				text := string(rawBytes)
				meta, body := parseMarkdownMeta(text, name)
				fm.Title = meta.title
				fm.Summary = meta.summary
				fm.Status = meta.status
				searchDocs = append(searchDocs, mdDoc{
					meta:      fm,
					pathLower: strings.ToLower(rel),
					titleLow:  strings.ToLower(fm.Title),
					bodyRaw:   body,
					bodyLower: strings.ToLower(body),
				})
			}
		}

		filesByPath[rel] = fm
		allFiles = append(allFiles, fm)
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("walk repo: %w", err)
	}

	tree := buildTree(allFiles, dirPaths)

	recent := make([]*FileMeta, 0, len(allFiles))
	for _, f := range allFiles {
		if f.Ignored {
			continue
		}
		recent = append(recent, f)
	}
	sort.Slice(recent, func(i, j int) bool {
		if !recent[i].UpdatedAt.Equal(recent[j].UpdatedAt) {
			return recent[i].UpdatedAt.After(recent[j].UpdatedAt)
		}
		return recent[i].Path < recent[j].Path
	})

	// Filter commit file lists to existing files so frontend links are always valid.
	for i := range recentCommits {
		valid := make([]string, 0, len(recentCommits[i].Files))
		for _, fp := range recentCommits[i].Files {
			if _, ok := filesByPath[fp]; ok {
				valid = append(valid, fp)
			}
		}
		recentCommits[i].Files = valid
	}

	return &Snapshot{
		HeadCommit:    headSHA,
		ShortCommit:   shortSHA,
		HeadMessage:   headSubject,
		HeadAuthor:    headAuthor,
		HeadTimestamp: headTime,
		SyncedAt:      time.Now().UTC(),
		Branch:        m.branch,
		Tree:          tree,
		FilesByPath:   filesByPath,
		DirPaths:      dirPaths,
		RecentFiles:   recent,
		RecentCommits: recentCommits,
		TotalFiles:    len(allFiles),
		TotalDirs:     len(dirPaths),
		searchDocs:    searchDocs,
		allFiles:      allFiles,
	}, nil
}

func isImageExt(ext string) bool {
	switch ext {
	case ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif":
		return true
	default:
		return false
	}
}

type mdParsedMeta struct {
	title   string
	summary string
	status  string
}

func parseMarkdownMeta(text, filename string) (mdParsedMeta, string) {
	var res mdParsedMeta
	body := text

	if strings.HasPrefix(text, "---\n") || strings.HasPrefix(text, "---\r\n") {
		normalized := strings.ReplaceAll(text, "\r\n", "\n")
		if end := strings.Index(normalized[4:], "\n---"); end >= 0 {
			fmBlock := normalized[4 : 4+end]
			body = strings.TrimLeft(normalized[4+end+4:], "\r\n")
			for _, line := range strings.Split(fmBlock, "\n") {
				k, v, ok := strings.Cut(line, ":")
				if !ok {
					continue
				}
				k = strings.TrimSpace(strings.ToLower(k))
				v = strings.TrimSpace(v)
				v = strings.Trim(v, `"'`)
				switch k {
				case "title":
					res.title = v
				case "summary":
					res.summary = v
				case "status":
					res.status = v
				}
			}
		}
	}

	if res.title == "" {
		for _, line := range strings.Split(body, "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "# ") {
				res.title = strings.TrimSpace(strings.Trim(strings.TrimPrefix(trimmed, "# "), "*`"))
				break
			}
		}
	}
	if res.title == "" {
		res.title = strings.TrimSuffix(filename, path.Ext(filename))
	}
	return res, body
}

func buildTree(files []*FileMeta, dirPaths map[string]bool) *TreeNode {
	root := &TreeNode{
		Name: "artifacts",
		Path: "",
		Type: "d",
	}
	dirNodes := map[string]*TreeNode{"": root}

	sortedDirs := make([]string, 0, len(dirPaths))
	for d := range dirPaths {
		sortedDirs = append(sortedDirs, d)
	}
	sort.Slice(sortedDirs, func(i, j int) bool {
		ci := strings.Count(sortedDirs[i], "/")
		cj := strings.Count(sortedDirs[j], "/")
		if ci != cj {
			return ci < cj
		}
		return sortedDirs[i] < sortedDirs[j]
	})

	for _, d := range sortedDirs {
		node := &TreeNode{
			Name: path.Base(d),
			Path: d,
			Type: "d",
		}
		dirNodes[d] = node
		parent := path.Dir(d)
		if parent == "." {
			parent = ""
		}
		if pNode, ok := dirNodes[parent]; ok {
			pNode.Children = append(pNode.Children, node)
		}
	}

	for _, f := range files {
		pNode, ok := dirNodes[f.Dir]
		if !ok {
			pNode = root
		}
		pNode.Children = append(pNode.Children, &TreeNode{
			Name:        f.Name,
			Path:        f.Path,
			Type:        "f",
			Title:       f.Title,
			Status:      f.Status,
			Ignored:     f.Ignored,
			UpdatedUnix: f.UpdatedAt.Unix(),
		})
	}

	// Propagate latest mtime up to directories and sort children (dirs first, then files;
	// for dated top-level directories like work/ and archive/, newest date first feels natural).
	var finalize func(n *TreeNode) int64
	finalize = func(n *TreeNode) int64 {
		var latest int64
		for _, c := range n.Children {
			if c.Type == "d" {
				u := finalize(c)
				if u > latest {
					latest = u
				}
			} else if c.UpdatedUnix > latest {
				latest = c.UpdatedUnix
			}
		}
		n.UpdatedUnix = latest

		datedParent := n.Path == "work" || n.Path == "archive" || n.Path == "research"
		sort.Slice(n.Children, func(i, j int) bool {
			a, b := n.Children[i], n.Children[j]
			if a.Type != b.Type {
				return a.Type == "d"
			}
			if datedParent && a.Type == "d" {
				// Newer YYYY-MM-DD directories first.
				return a.Name > b.Name
			}
			// README.md first among files.
			if a.Type == "f" {
				aReadme := strings.EqualFold(a.Name, "README.md")
				bReadme := strings.EqualFold(b.Name, "README.md")
				if aReadme != bReadme {
					return aReadme
				}
			}
			return strings.ToLower(a.Name) < strings.ToLower(b.Name)
		})
		return latest
	}
	finalize(root)
	return root
}

// SearchOptions configures Snapshot.Search.
type SearchOptions struct {
	Query          string
	Scope          string // e.g. "work", "research", "archive", or ""
	IncludeIgnored bool
	Limit          int
}

// Search matches both file paths/names and markdown titles/content.
func (s *Snapshot) Search(opts SearchOptions) []SearchHit {
	q := strings.TrimSpace(strings.ToLower(opts.Query))
	if q == "" {
		return nil
	}
	terms := strings.Fields(q)
	if len(terms) == 0 {
		return nil
	}
	limit := opts.Limit
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	scopePrefix := strings.Trim(opts.Scope, "/")
	if scopePrefix != "" {
		scopePrefix += "/"
	}

	hitsByPath := make(map[string]SearchHit, 64)

	// 1. Match all file paths / names / titles.
	for _, f := range s.allFiles {
		if f.Ignored && !opts.IncludeIgnored {
			continue
		}
		if scopePrefix != "" && !strings.HasPrefix(f.Path, scopePrefix) {
			continue
		}
		pLow := strings.ToLower(f.Path)
		nLow := strings.ToLower(f.Name)
		tLow := strings.ToLower(f.Title)
		if !allTermsIn(terms, pLow+" "+tLow) {
			continue
		}
		score := 40
		matchType := "path"
		if strings.Contains(nLow, q) {
			score += 60
		}
		if tLow != "" && strings.Contains(tLow, q) {
			score += 80
			matchType = "title"
		}
		if f.IsMarkdown {
			score += 15
		} else if f.IsHTML {
			score += 10
		}
		hitsByPath[f.Path] = SearchHit{
			Path:       f.Path,
			Name:       f.Name,
			Title:      f.Title,
			Status:     f.Status,
			Snippet:    f.Summary,
			MatchType:  matchType,
			Score:      score,
			IsMarkdown: f.IsMarkdown,
			IsHTML:     f.IsHTML,
			IsImage:    f.IsImage,
			Ignored:    f.Ignored,
			UpdatedAt:  f.UpdatedAt,
			LastAuthor: f.LastAuthor,
		}
	}

	// 2. Match markdown full-text content.
	for _, doc := range s.searchDocs {
		f := doc.meta
		if f.Ignored && !opts.IncludeIgnored {
			continue
		}
		if scopePrefix != "" && !strings.HasPrefix(f.Path, scopePrefix) {
			continue
		}
		if !allTermsIn(terms, doc.bodyLower) && !allTermsIn(terms, doc.pathLower+" "+doc.titleLow+" "+doc.bodyLower) {
			continue
		}
		snippet, idx := extractSnippet(doc.bodyRaw, doc.bodyLower, terms)
		existing, has := hitsByPath[f.Path]
		if has {
			if snippet != "" {
				existing.Snippet = snippet
			}
			existing.Score += 30
			hitsByPath[f.Path] = existing
			continue
		}
		if idx < 0 {
			continue
		}
		score := 25
		if strings.Contains(doc.bodyLower, q) {
			score += 25
		}
		hitsByPath[f.Path] = SearchHit{
			Path:       f.Path,
			Name:       f.Name,
			Title:      f.Title,
			Status:     f.Status,
			Snippet:    snippet,
			MatchType:  "content",
			Score:      score,
			IsMarkdown: true,
			Ignored:    f.Ignored,
			UpdatedAt:  f.UpdatedAt,
			LastAuthor: f.LastAuthor,
		}
	}

	results := make([]SearchHit, 0, len(hitsByPath))
	for _, h := range hitsByPath {
		results = append(results, h)
	}
	sort.Slice(results, func(i, j int) bool {
		if results[i].Score != results[j].Score {
			return results[i].Score > results[j].Score
		}
		if !results[i].UpdatedAt.Equal(results[j].UpdatedAt) {
			return results[i].UpdatedAt.After(results[j].UpdatedAt)
		}
		return results[i].Path < results[j].Path
	})
	if len(results) > limit {
		results = results[:limit]
	}
	return results
}

func allTermsIn(terms []string, haystack string) bool {
	for _, t := range terms {
		if !strings.Contains(haystack, t) {
			return false
		}
	}
	return true
}

func extractSnippet(raw, lower string, terms []string) (string, int) {
	pos := -1
	for _, t := range terms {
		if idx := strings.Index(lower, t); idx >= 0 && (pos < 0 || idx < pos) {
			pos = idx
		}
	}
	if pos < 0 {
		return "", -1
	}
	// Work on runes to avoid splitting UTF-8 Chinese characters.
	// Find approximate rune offset from byte offset safely.
	prefixBytes := raw
	if pos < len(raw) {
		prefixBytes = raw[:pos]
	}
	runePos := len([]rune(prefixBytes))
	runes := []rune(raw)
	start := runePos - 60
	if start < 0 {
		start = 0
	}
	end := runePos + 140
	if end > len(runes) {
		end = len(runes)
	}
	s := strings.TrimSpace(string(runes[start:end]))
	s = strings.Join(strings.Fields(s), " ")
	if start > 0 {
		s = "…" + s
	}
	if end < len(runes) {
		s = s + "…"
	}
	return s, pos
}
