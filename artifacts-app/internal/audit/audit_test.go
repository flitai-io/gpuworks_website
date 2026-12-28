package audit

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAuditCompressionRetentionCapAndQuery(t *testing.T) {
	dir := t.TempDir()
	baseTime := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	curTime := baseTime

	// Pre-create an old uncompressed file from 200 days ago (should be pruned)
	// and a file from 2 days ago (should be gzipped).
	oldDay := baseTime.AddDate(0, 0, -200).Format("2006-01-02")
	prevDay := baseTime.AddDate(0, 0, -2).Format("2006-01-02")
	if err := os.WriteFile(filepath.Join(dir, "audit-"+oldDay+".jsonl"),
		[]byte(`{"t":1700000000,"e":"view","u":"旧人","p":"/"}`+"\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	prevLine := `{"t":1798279200,"e":"view","u":"王为","d":"产品研发中心","p":"work/plan.md","ip":"10.0.0.1","ua":"Chrome/macOS"}` + "\n"
	if err := os.WriteFile(filepath.Join(dir, "audit-"+prevDay+".jsonl"), []byte(strings.Repeat(prevLine, 50)), 0o640); err != nil {
		t.Fatal(err)
	}

	logger, err := NewLogger(Options{
		Dir:           dir,
		RetentionDays: 180,
		MaxBytes:      10 * 1024 * 1024,
		Location:      time.UTC,
		Now:           func() time.Time { return curTime },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer logger.Close()

	// Expired file must be deleted.
	if _, err := os.Stat(filepath.Join(dir, "audit-"+oldDay+".jsonl")); !os.IsNotExist(err) {
		t.Fatalf("expected expired file to be pruned")
	}
	// Previous day's file must be compressed into .jsonl.gz and raw removed.
	if _, err := os.Stat(filepath.Join(dir, "audit-"+prevDay+".jsonl")); !os.IsNotExist(err) {
		t.Fatalf("expected previous day raw file to be removed after gzip")
	}
	gzInfo, err := os.Stat(filepath.Join(dir, "audit-"+prevDay+".jsonl.gz"))
	if err != nil {
		t.Fatalf("expected compressed .jsonl.gz: %v", err)
	}
	// 50 repeated lines (~6 KB raw) should compress to well under 500 bytes.
	if gzInfo.Size() > 500 {
		t.Fatalf("expected high gzip compression, got %d bytes", gzInfo.Size())
	}

	// Write today's events + verify 10s dedup on same view.
	logger.Record(Record{Type: EventLogin, User: "邹烨", Dept: "产品研发中心", Meta: "scan", IP: "1.2.3.4", UA: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"})
	logger.Record(Record{Type: EventView, User: "邹烨", Dept: "产品研发中心", Path: "README.md", IP: "1.2.3.4", UA: "DingTalk/7.5 (iPhone; CPU iPhone OS 18_0)"})
	curTime = curTime.Add(3 * time.Second)
	logger.Record(Record{Type: EventView, User: "邹烨", Dept: "产品研发中心", Path: "README.md", IP: "1.2.3.4"}) // deduped
	curTime = curTime.Add(12 * time.Second)
	logger.Record(Record{Type: EventView, User: "邹烨", Dept: "产品研发中心", Path: "README.md", IP: "1.2.3.4"}) // recorded

	res, err := logger.Query(QueryOptions{Days: 7, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	// 50 from prevDay + 1 login + 2 views = 53
	if res.TotalMatch != 53 {
		t.Fatalf("expected 53 total matched events, got %d", res.TotalMatch)
	}
	if len(res.ByUser) != 2 {
		t.Fatalf("expected 2 users, got %+v", res.ByUser)
	}
	// Verify UA compaction.
	foundDingTalkUA := false
	for _, r := range res.Recent {
		if r.UA == "DingTalk/iOS" {
			foundDingTalkUA = true
		}
	}
	if !foundDingTalkUA {
		t.Fatalf("expected compact UA DingTalk/iOS in recent records: %+v", res.Recent[:3])
	}
}

func TestAuditMaxBytesCap(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)

	// Create 5 historical .jsonl.gz files of ~2KB each (total ~10KB), cap at 4KB.
	payload := make([]byte, 2048)
	for i := range payload {
		payload[i] = byte(i % 251)
	}
	for i := 5; i >= 1; i-- {
		day := now.AddDate(0, 0, -i).Format("2006-01-02")
		if err := os.WriteFile(filepath.Join(dir, "audit-"+day+".jsonl.gz"), payload, 0o640); err != nil {
			t.Fatal(err)
		}
	}

	logger, err := NewLogger(Options{
		Dir:           dir,
		RetentionDays: 180,
		MaxBytes:      4096,
		Location:      time.UTC,
		Now:           func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer logger.Close()

	st := logger.StorageStats()
	if st.TotalBytes > 4096 {
		t.Fatalf("expected total bytes <= 4096 after cap enforcement, got %d", st.TotalBytes)
	}
	if st.FileCount == 0 {
		t.Fatal("expected newest archived file(s) to survive cap enforcement")
	}
}
