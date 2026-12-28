package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"gpuworks.zstack.ai/artifacts-app/internal/access"
	"gpuworks.zstack.ai/artifacts-app/internal/audit"
	"gpuworks.zstack.ai/artifacts-app/internal/auth"
	"gpuworks.zstack.ai/artifacts-app/internal/config"
	"gpuworks.zstack.ai/artifacts-app/internal/dingtalk"
	"gpuworks.zstack.ai/artifacts-app/internal/gitlab"
	"gpuworks.zstack.ai/artifacts-app/internal/imghost"
	"gpuworks.zstack.ai/artifacts-app/internal/repo"
	"gpuworks.zstack.ai/artifacts-app/internal/server"
)

func main() {
	cfg, err := config.LoadFromEnv()
	if err != nil {
		log.Fatalf("load config: %v", err)
	}

	skipFetch := os.Getenv("ARTIFACTS_SKIP_FETCH") == "1"
	rm := repo.NewManager(repo.Options{
		RepoDir:   cfg.RepoDir,
		RemoteURL: cfg.AuthRemoteURL(),
		Branch:    cfg.GitBranch,
		SkipFetch: skipFetch,
	})

	am, err := auth.NewManager(cfg)
	if err != nil {
		log.Fatalf("init auth: %v", err)
	}
	dt, err := dingtalk.NewManager(cfg)
	if err != nil {
		log.Fatalf("init dingtalk: %v", err)
	}
	acc, err := access.NewStore(
		cfg.AccessFilePath(),
		cfg.DingTalkAdminUsers,
		cfg.DingTalkAllowedUsers,
		cfg.DingTalkAllowedDepts,
	)
	if err != nil {
		log.Fatalf("init access store: %v", err)
	}
	aud, err := audit.NewLogger(audit.Options{
		Dir:           cfg.AuditDirPath(),
		RetentionDays: cfg.AuditRetentionDays,
		MaxBytes:      cfg.AuditMaxBytes,
	})
	if err != nil {
		log.Fatalf("init audit logger: %v", err)
	}
	defer aud.Close()

	gl := gitlab.NewClient(cfg.GitLabURL, cfg.ArtifactsProject, cfg.GitBranch)
	up := imghost.NewUploader(cfg.FreeImageURL, cfg.FreeImageAPIKey, cfg.PicuiBaseURL, cfg.PicuiToken)

	srv, err := server.New(cfg, rm, am, gl, up, server.Deps{
		DingTalk: dt,
		Access:   acc,
		Audit:    aud,
	})
	if err != nil {
		log.Fatalf("init server: %v", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// Initial sync before serving traffic (with generous timeout for first clone).
	initCtx, initCancel := context.WithTimeout(ctx, 10*time.Minute)
	snap, _, err := rm.Sync(initCtx, true)
	initCancel()
	if err != nil {
		log.Printf("WARNING: initial sync failed (will retry in background): %v", err)
	} else {
		log.Printf("indexed %d files in %d dirs from %s@%s", snap.TotalFiles, snap.TotalDirs, cfg.GitBranch, snap.ShortCommit)
	}

	// Background incremental git sync loop.
	if !skipFetch && cfg.SyncInterval > 0 {
		go func() {
			ticker := time.NewTicker(cfg.SyncInterval)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					syncCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
					s, changed, err := rm.Sync(syncCtx, false)
					cancel()
					if err != nil {
						log.Printf("background sync error: %v", err)
					} else if changed {
						log.Printf("synced new commit %s (%d files)", s.ShortCommit, s.TotalFiles)
					}
				}
			}
		}()
	}

	// Periodic audit log compression & retention maintenance.
	go func() {
		ticker := time.NewTicker(time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				_ = aud.Maintain()
			}
		}
	}()

	httpSrv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
		WriteTimeout:      120 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	go func() {
		log.Printf("artifacts-server listening on %s (base=%s, dingtalk_gate=%v, admins=%d, gitlab_oauth=%v, audit_retention=%dd, imghosts=%v)",
			cfg.ListenAddr, cfg.BasePath, cfg.DingTalkEnabled(), len(cfg.DingTalkAdminUsers), cfg.OAuthEnabled(), cfg.AuditRetentionDays, up.AvailableProviders())
		if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("http server failed: %v", err)
		}
	}()

	<-ctx.Done()
	log.Println("shutting down artifacts-server...")
	shutCtx, shutCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer shutCancel()
	_ = httpSrv.Shutdown(shutCtx)
}
