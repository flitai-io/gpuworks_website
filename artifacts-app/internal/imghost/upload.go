package imghost

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"time"
)

const MaxUploadBytes = 15 * 1024 * 1024 // 15 MiB

type Uploader struct {
	FreeImageURL    string
	FreeImageAPIKey string
	PicuiBaseURL    string
	PicuiToken      string
	HTTPClient      *http.Client
}

type UploadResult struct {
	Provider string `json:"provider"`
	URL      string `json:"url"`
}

func NewUploader(freeURL, freeKey, picuiBase, picuiToken string) *Uploader {
	return &Uploader{
		FreeImageURL:    freeURL,
		FreeImageAPIKey: freeKey,
		PicuiBaseURL:    strings.TrimRight(picuiBase, "/"),
		PicuiToken:      picuiToken,
		HTTPClient:      &http.Client{Timeout: 45 * time.Second},
	}
}

func (u *Uploader) AvailableProviders() []string {
	var out []string
	if u.FreeImageURL != "" && u.FreeImageAPIKey != "" {
		out = append(out, "freeimage")
	}
	if u.PicuiBaseURL != "" && u.PicuiToken != "" {
		out = append(out, "picui")
	}
	return out
}

func (u *Uploader) Upload(ctx context.Context, provider, filename string, data []byte) (*UploadResult, error) {
	if len(data) == 0 {
		return nil, errors.New("empty image payload")
	}
	if len(data) > MaxUploadBytes {
		return nil, fmt.Errorf("image exceeds maximum size of %d MiB", MaxUploadBytes/(1024*1024))
	}
	if filename == "" {
		filename = "image.png"
	}

	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "freeimage", "free":
		return u.uploadFreeImage(ctx, filename, data)
	case "picui":
		return u.uploadPicui(ctx, filename, data)
	default:
		return nil, fmt.Errorf("unknown image host provider %q", provider)
	}
}

func (u *Uploader) uploadFreeImage(ctx context.Context, filename string, data []byte) (*UploadResult, error) {
	if u.FreeImageURL == "" || u.FreeImageAPIKey == "" {
		return nil, errors.New("freeimage.host is not configured")
	}
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("key", u.FreeImageAPIKey)
	_ = mw.WriteField("format", "json")
	part, err := mw.CreateFormFile("source", filename)
	if err != nil {
		return nil, err
	}
	if _, err := part.Write(data); err != nil {
		return nil, err
	}
	if err := mw.Close(); err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.FreeImageURL, &buf)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Accept", "application/json")

	resp, err := u.HTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("freeimage request failed: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("freeimage HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var parsed struct {
		StatusCode int `json:"status_code"`
		Image      struct {
			URL string `json:"url"`
		} `json:"image"`
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("parse freeimage response: %w", err)
	}
	if parsed.Image.URL == "" {
		msg := parsed.Error.Message
		if msg == "" {
			msg = string(body)
		}
		return nil, fmt.Errorf("freeimage upload failed: %s", msg)
	}
	return &UploadResult{Provider: "freeimage", URL: parsed.Image.URL}, nil
}

func (u *Uploader) uploadPicui(ctx context.Context, filename string, data []byte) (*UploadResult, error) {
	if u.PicuiBaseURL == "" || u.PicuiToken == "" {
		return nil, errors.New("picui.cn is not configured (missing PICUI_TOKEN)")
	}
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	part, err := mw.CreateFormFile("file", filename)
	if err != nil {
		return nil, err
	}
	if _, err := part.Write(data); err != nil {
		return nil, err
	}
	if err := mw.Close(); err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.PicuiBaseURL+"/upload", &buf)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+u.PicuiToken)

	resp, err := u.HTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("picui request failed: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("picui HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var parsed struct {
		Status  bool   `json:"status"`
		Message string `json:"message"`
		Data    struct {
			Links struct {
				URL string `json:"url"`
			} `json:"links"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("parse picui response: %w", err)
	}
	if !parsed.Status || parsed.Data.Links.URL == "" {
		msg := parsed.Message
		if msg == "" {
			msg = string(body)
		}
		return nil, fmt.Errorf("picui upload failed: %s", msg)
	}
	return &UploadResult{Provider: "picui", URL: parsed.Data.Links.URL}, nil
}
