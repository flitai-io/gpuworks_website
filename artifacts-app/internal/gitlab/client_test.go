package gitlab

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSubmitMRWithAttachmentsAndGuards(t *testing.T) {
	var createdBranch string
	var commitActions []map[string]any
	var mrPayload map[string]any

	mockGL := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer user-tok" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		p := r.URL.Path
		switch {
		case r.Method == http.MethodGet && strings.Contains(p, "/repository/files/"):
			if strings.Contains(r.URL.RawPath, "plan.md") || strings.Contains(p, "plan.md") {
				_ = json.NewEncoder(w).Encode(map[string]any{"last_commit_id": "abc111"})
				return
			}
			http.NotFound(w, r)
		case r.Method == http.MethodGet && strings.Contains(p, "/repository/branches/master"):
			_ = json.NewEncoder(w).Encode(map[string]any{"commit": map[string]any{"id": "head999"}})
		case r.Method == http.MethodPost && strings.HasSuffix(p, "/repository/branches"):
			createdBranch = r.URL.Query().Get("branch")
			_ = json.NewEncoder(w).Encode(map[string]any{"name": createdBranch})
		case r.Method == http.MethodPost && strings.HasSuffix(p, "/repository/commits"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			rawActs, _ := body["actions"].([]any)
			for _, a := range rawActs {
				commitActions = append(commitActions, a.(map[string]any))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "newsha1234"})
		case r.Method == http.MethodPost && strings.HasSuffix(p, "/merge_requests"):
			_ = json.NewDecoder(r.Body).Decode(&mrPayload)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"iid":     77,
				"web_url": "http://dev.zstack.io:9080/wei.wang/gpuworks-artifacts/-/merge_requests/77",
				"title":   mrPayload["title"],
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockGL.Close()

	client := NewClient(mockGL.URL, "wei.wang/gpuworks-artifacts", "master")

	// Reject direct push to master.
	_, err := client.SubmitMR(context.Background(), "user-tok", SubmitMRRequest{
		Mode:       "edit",
		Path:       "work/demo/plan.md",
		Content:    "# updated",
		BaseCommit: "abc111",
		Branch:     "master",
	})
	if err == nil {
		t.Fatal("expected error when targeting branch 'master'")
	}

	// Detect conflict when base_commit mismatches remote.
	_, err = client.SubmitMR(context.Background(), "user-tok", SubmitMRRequest{
		Mode:       "edit",
		Path:       "work/demo/plan.md",
		Content:    "# updated",
		BaseCommit: "stale000",
	})
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict, got %v", err)
	}

	// Happy path: edit markdown + base64 PNG attachment.
	imgB64 := base64.StdEncoding.EncodeToString([]byte("\x89PNG\r\n\x1a\nhello"))
	res, err := client.SubmitMR(context.Background(), "user-tok", SubmitMRRequest{
		Mode:          "edit",
		Path:          "work/demo/plan.md",
		Content:       "# updated\n\n![shot](images/shot.png)\n",
		BaseCommit:    "abc111",
		Title:         "docs: update plan",
		CommitMessage: "docs: update plan",
		Username:      "alice",
		Attachments: []Attachment{
			{Path: "work/demo/images/shot.png", Base64Content: imgB64},
		},
	})
	if err != nil {
		t.Fatalf("SubmitMR failed: %v", err)
	}
	if res.IID != 77 || !strings.HasPrefix(createdBranch, "web-edit/alice/") {
		t.Fatalf("unexpected MR result: %+v (branch=%q)", res, createdBranch)
	}
	if len(commitActions) != 2 {
		t.Fatalf("expected 2 commit actions (md + img), got %d", len(commitActions))
	}
	if commitActions[1]["encoding"] != "base64" || commitActions[1]["action"] != "create" {
		t.Fatalf("unexpected attachment action: %+v", commitActions[1])
	}
}
