package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

var deviceRe = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,64}$`)

type DeviceStore struct {
	mu      sync.RWMutex
	path    string
	field   string
	devices map[string]map[string]any
}

func newDeviceStore(path, field string) *DeviceStore {
	s := &DeviceStore{path: path, field: field, devices: map[string]map[string]any{}}
	var disk struct {
		Devices map[string]map[string]any `json:"devices"`
	}
	if b, err := os.ReadFile(path); err == nil {
		if err := json.Unmarshal(b, &disk); err == nil && disk.Devices != nil {
			s.devices = disk.Devices
		}
	}
	return s
}

func (s *DeviceStore) handleGet(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	writeJSON(w, http.StatusOK, map[string]any{"devices": s.devices})
}

func (s *DeviceStore) handlePut(maxBytes int64) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		device := r.PathValue("device")
		if !deviceRe.MatchString(device) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid device name"})
			return
		}
		var body map[string]json.RawMessage
		if !decodeJSON(w, r, maxBytes, &body) {
			return
		}
		raw, ok := body[s.field]
		if !ok || !isJSONArray(raw) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Expected object with '" + s.field + "' array"})
			return
		}

		now := utcNowISO()
		s.mu.Lock()
		defer s.mu.Unlock()

		prev, hadPrev := s.devices[device]
		s.devices[device] = map[string]any{
			"device":    device,
			"updatedAt": now,
			s.field:     raw,
		}
		if err := writeJSONAtomic(s.path, map[string]any{"devices": s.devices}); err != nil {
			if hadPrev {
				s.devices[device] = prev
			} else {
				delete(s.devices, device)
			}
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to persist state"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "device": device, "updatedAt": now})
	}
}

type BookmarksState struct {
	Revision  int             `json:"revision"`
	UpdatedAt *string         `json:"updatedAt"`
	UpdatedBy *string         `json:"updatedBy"`
	Tree      json.RawMessage `json:"tree"`
}

type BookmarksStore struct {
	mu    sync.RWMutex
	path  string
	state BookmarksState
}

func newBookmarksStore(path string) *BookmarksStore {
	s := &BookmarksStore{path: path, state: BookmarksState{Tree: json.RawMessage("null")}}
	if b, err := os.ReadFile(path); err == nil {
		var disk BookmarksState
		if err := json.Unmarshal(b, &disk); err == nil {
			if len(disk.Tree) == 0 {
				disk.Tree = json.RawMessage("null")
			}
			s.state = disk
		}
	}
	return s
}

func (s *BookmarksStore) handleGet(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	writeJSON(w, http.StatusOK, s.state)
}

func (s *BookmarksStore) handlePut(maxBytes int64) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			BaseRevision *int            `json:"baseRevision"`
			Device       string          `json:"device"`
			Tree         json.RawMessage `json:"tree"`
		}
		if !decodeJSON(w, r, maxBytes, &body) {
			return
		}
		if body.BaseRevision == nil || *body.BaseRevision < 0 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid baseRevision"})
			return
		}
		if !deviceRe.MatchString(body.Device) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid device name"})
			return
		}
		if !isJSONArray(body.Tree) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Expected 'tree' array"})
			return
		}

		s.mu.Lock()
		defer s.mu.Unlock()

		if *body.BaseRevision != s.state.Revision {
			writeJSON(w, http.StatusConflict, map[string]any{"error": "conflict", "current": s.state})
			return
		}
		now := utcNowISO()
		next := BookmarksState{
			Revision:  s.state.Revision + 1,
			UpdatedAt: &now,
			UpdatedBy: &body.Device,
			Tree:      body.Tree,
		}
		if err := writeJSONAtomic(s.path, next); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to persist bookmarks"})
			return
		}
		s.state = next
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"revision":  next.Revision,
			"updatedAt": now,
			"updatedBy": body.Device,
		})
	}
}

func utcNowISO() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func envOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func isJSONArray(raw json.RawMessage) bool {
	s := strings.TrimSpace(string(raw))
	return strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]")
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func decodeJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	if err := json.NewDecoder(r.Body).Decode(dst); err != nil {
		var maxErr *http.MaxBytesError
		switch {
		case errors.As(err, &maxErr):
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "Payload too large"})
		case errors.Is(err, io.EOF):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Empty JSON body"})
		default:
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		}
		return false
	}
	return true
}

func writeJSONAtomic(path string, data any) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	encoded, err := json.Marshal(data)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

func withMiddleware(token string, next http.Handler) http.Handler {
	tokenBytes := []byte(token)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		defer func() {
			log.Printf("%s %s (%s)", r.Method, r.URL.Path, time.Since(start).Round(time.Microsecond))
		}()

		if origin := r.Header.Get("Origin"); strings.HasPrefix(origin, "chrome-extension://") || strings.HasPrefix(origin, "moz-extension://") {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, PUT, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Max-Age", "86400")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/v1/") {
			auth := r.Header.Get("Authorization")
			provided := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
			if !strings.HasPrefix(auth, "Bearer ") || subtle.ConstantTimeCompare([]byte(provided), tokenBytes) != 1 {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unauthorized"})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func main() {
	token := strings.TrimSpace(os.Getenv("HELIUM_SYNC_TOKEN"))
	if token == "" {
		log.Fatal("ERROR: HELIUM_SYNC_TOKEN is required")
	}
	dataDir := envOr("DATA_DIR", "/app/data")
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		log.Fatalf("ERROR: failed to create DATA_DIR: %v", err)
	}
	maxBytes, err := strconv.ParseInt(envOr("MAX_BODY_BYTES", "10485760"), 10, 64)
	if err != nil || maxBytes <= 0 {
		maxBytes = 10 * 1024 * 1024
	}

	tabs := newDeviceStore(filepath.Join(dataDir, "tabs.json"), "windows")
	extensions := newDeviceStore(filepath.Join(dataDir, "extensions.json"), "extensions")
	bookmarks := newBookmarksStore(filepath.Join(dataDir, "bookmarks.json"))

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "time": utcNowISO()})
	})
	mux.HandleFunc("GET /api/v1/tabs", tabs.handleGet)
	mux.HandleFunc("PUT /api/v1/tabs/{device}", tabs.handlePut(maxBytes))
	mux.HandleFunc("GET /api/v1/extensions", extensions.handleGet)
	mux.HandleFunc("PUT /api/v1/extensions/{device}", extensions.handlePut(maxBytes))
	mux.HandleFunc("GET /api/v1/bookmarks", bookmarks.handleGet)
	mux.HandleFunc("PUT /api/v1/bookmarks", bookmarks.handlePut(maxBytes))

	addr := envOr("HOST", "127.0.0.1") + ":" + envOr("PORT", "8087")
	srv := &http.Server{
		Addr:              addr,
		Handler:           withMiddleware(token, mux),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	go func() {
		log.Printf("helium-sync (Go) listening on http://%s (data: %s)", addr, dataDir)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("server error: %v", err)
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}
