package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"questlog/backend/internal/config"
	"questlog/backend/internal/httpapi"
	"questlog/backend/internal/storage"
)

func main() {
	if err := run(); err != nil {
		slog.Error("questlog-api stopped", "error", err)
		os.Exit(1)
	}
}

func run() error {
	settings, err := config.Load()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	initCtx, cancelInit := context.WithTimeout(ctx, 10*time.Second)
	db, err := storage.OpenSQLite(initCtx, settings.SQLitePath)
	if err == nil {
		err = storage.Migrate(initCtx, db)
	}
	cancelInit()
	if err != nil {
		if db != nil {
			_ = db.Close()
		}
		return err
	}
	defer func() { _ = db.Close() }()

	server := &http.Server{
		Addr:              settings.Host + ":" + settings.Port,
		Handler:           httpapi.NewRouter(db, httpapi.Options{Workspaces: storage.WorkspaceStore{DB: db}, Sync: storage.SyncStore{DB: db}, AllowInsecureLoopback: settings.AllowInsecureLoopback, TrustedProxies: settings.TrustedProxies}),
		MaxHeaderBytes:    8 * 1024,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	serverErrors := make(chan error, 1)
	go func() {
		slog.Info("questlog-api listening", "port", settings.Port)
		serverErrors <- server.ListenAndServe()
	}()

	select {
	case err := <-serverErrors:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return fmt.Errorf("serve HTTP: %w", err)
	case <-ctx.Done():
		slog.Info("questlog-api shutting down")
		shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancelShutdown()
		if err := server.Shutdown(shutdownCtx); err != nil {
			_ = server.Close()
			return fmt.Errorf("shutdown HTTP: %w", err)
		}
		return nil
	}
}
