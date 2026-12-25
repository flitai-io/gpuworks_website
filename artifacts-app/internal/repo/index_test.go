package repo

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func initTestGitRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	run := func(env []string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), env...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	write := func(rel, body string) {
		t.Helper()
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	run(nil, "init", "-b", "master")
	run(nil, "config", "user.name", "Tester")
	run(nil, "config", "user.email", "tester@example.com")

	write("README.md", "# Artifacts Root\n\nWelcome to GPUWorks artifacts.\n")
	write("work/2026-11-01-old/plan.md", "---\ntitle: \"Old Plan\"\nstatus: superseded\n---\n\n# Old Plan\n\nLegacy content keyword-alpha.\n")
	write(".ignore", "work/2026-11-01-old/plan.md\n")
	run(nil, "add", ".")
	run([]string{"GIT_AUTHOR_DATE=2026-11-01T10:00:00Z", "GIT_COMMITTER_DATE=2026-11-01T10:00:00Z"}, "commit", "-m", "initial commit")

	write("work/2026-12-25-skydive/article/开源版Skydive体验.md", "---\ntitle: \"开源版 Skydive 体验\"\nstatus: active\n---\n\n# 开源版 Skydive 体验\n\n这里记录实测数据与图片 ![arch](images/01.png)。\n")
	write("work/2026-12-25-skydive/article/images/01.png", "\x89PNG\r\n\x1a\nfakepng")
	write("work/2026-12-25-skydive/article/开源版Skydive体验.html", "<!doctype html><html><body><h1>HTML Report</h1></body></html>")
	run(nil, "add", ".")
	run([]string{"GIT_AUTHOR_DATE=2026-12-25T08:00:00Z", "GIT_COMMITTER_DATE=2026-12-25T08:00:00Z"}, "commit", "-m", "add skydive Chinese docs and html")

	return dir
}

func TestSyncIndexAndSearch(t *testing.T) {
	repoDir := initTestGitRepo(t)
	mgr := NewManager(Options{RepoDir: repoDir, Branch: "master", SkipFetch: true})

	snap, changed, err := mgr.Sync(context.Background(), true)
	if err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	if !changed {
		t.Fatal("expected initial sync to report changed=true")
	}

	// Second sync with unchanged HEAD should be a no-op.
	_, changed2, err := mgr.Sync(context.Background(), false)
	if err != nil {
		t.Fatalf("second Sync failed: %v", err)
	}
	if changed2 {
		t.Fatal("expected unchanged HEAD sync to return changed=false")
	}

	// Verify Chinese file indexed with exact path and git commit timestamp.
	cnPath := "work/2026-12-25-skydive/article/开源版Skydive体验.html"
	fm, ok := snap.FilesByPath[cnPath]
	if !ok {
		t.Fatalf("missing Chinese HTML path %q in snapshot", cnPath)
	}
	if !fm.IsHTML || fm.LastAuthor != "Tester" || fm.LastCommitMsg != "add skydive Chinese docs and html" {
		t.Fatalf("unexpected FileMeta: %+v", fm)
	}

	// Verify recent files order: newer Dec 25 files come before Nov 1 README, and ignored file excluded.
	if len(snap.RecentFiles) == 0 {
		t.Fatal("expected non-empty RecentFiles")
	}
	if snap.RecentFiles[0].UpdatedAt.Year() != 2026 || snap.RecentFiles[0].UpdatedAt.Month() != 12 {
		t.Fatalf("expected newest file from Dec 2026 first, got %+v", snap.RecentFiles[0])
	}
	for _, f := range snap.RecentFiles {
		if f.Path == "work/2026-11-01-old/plan.md" {
			t.Fatal("ignored file should not appear in RecentFiles")
		}
	}

	// Verify dated directories under work/ are sorted newest-first.
	var workNode *TreeNode
	for _, c := range snap.Tree.Children {
		if c.Path == "work" {
			workNode = c
		}
	}
	if workNode == nil || len(workNode.Children) < 2 {
		t.Fatalf("expected >=2 dirs under work/, got %+v", workNode)
	}
	if workNode.Children[0].Name != "2026-12-25-skydive" {
		t.Fatalf("expected newest dated dir first, got %q", workNode.Children[0].Name)
	}

	// Full-text Chinese search.
	hits := snap.Search(SearchOptions{Query: "实测数据"})
	if len(hits) != 1 || hits[0].Path != "work/2026-12-25-skydive/article/开源版Skydive体验.md" {
		t.Fatalf("unexpected Chinese full-text search hits: %+v", hits)
	}

	// Ignored file excluded by default, included when IncludeIgnored=true.
	if got := snap.Search(SearchOptions{Query: "keyword-alpha"}); len(got) != 0 {
		t.Fatalf("expected 0 hits for ignored doc by default, got %+v", got)
	}
	if got := snap.Search(SearchOptions{Query: "keyword-alpha", IncludeIgnored: true}); len(got) != 1 {
		t.Fatalf("expected 1 hit when IncludeIgnored=true, got %+v", got)
	}
}
