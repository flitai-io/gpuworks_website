package imghost

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestUploadFreeImageAndPicui(t *testing.T) {
	mockFree := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if r.FormValue("key") != "free-key" {
			http.Error(w, "bad key", http.StatusForbidden)
			return
		}
		if _, _, err := r.FormFile("source"); err != nil {
			http.Error(w, "missing source", http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status_code": 200,
			"image":       map[string]any{"url": "https://iili.io/test123.png"},
		})
	}))
	defer mockFree.Close()

	mockPicui := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/upload" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer picui-secret" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if _, _, err := r.FormFile("file"); err != nil {
			http.Error(w, "missing file", http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status": true,
			"data": map[string]any{
				"links": map[string]any{"url": "https://img.picui.cn/free/test.png"},
			},
		})
	}))
	defer mockPicui.Close()

	up := NewUploader(mockFree.URL, "free-key", mockPicui.URL, "picui-secret")
	if len(up.AvailableProviders()) != 2 {
		t.Fatalf("expected 2 providers, got %v", up.AvailableProviders())
	}

	r1, err := up.Upload(context.Background(), "freeimage", "a.png", []byte("pngdata"))
	if err != nil || r1.URL != "https://iili.io/test123.png" {
		t.Fatalf("freeimage upload failed: res=%+v err=%v", r1, err)
	}

	r2, err := up.Upload(context.Background(), "picui", "a.png", []byte("pngdata"))
	if err != nil || r2.URL != "https://img.picui.cn/free/test.png" {
		t.Fatalf("picui upload failed: res=%+v err=%v", r2, err)
	}
}
