package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"questlog/backend/internal/auth"
	"questlog/backend/internal/storage"
)

func TestSyncHTTPWithRealSQLiteGuards(t *testing.T) {
	db, err := storage.OpenSQLite(context.Background(), filepath.Join(t.TempDir(), "api.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err = storage.Migrate(context.Background(), db); err != nil {
		t.Fatal(err)
	}
	bearer := "Bearer " + strings.Repeat("A", 43)
	identity, err := auth.Derive([]string{bearer})
	if err != nil {
		t.Fatal(err)
	}
	if err = (storage.WorkspaceStore{DB: db}).Bootstrap(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
	store := storage.SyncStore{DB: db}
	router := NewRouter(db, Options{Sync: store, Workspaces: storage.WorkspaceStore{DB: db}, AllowInsecureLoopback: true})
	fixture, err := os.ReadFile("../../../fixtures/sync-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	body := strings.ReplaceAll(string(fixture), strings.Repeat("a", 64), identity.WorkspaceID)
	device := "019af001-0000-7000-8000-000000000001"
	send := func(method, path, body string, edit func(*http.Request)) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "http://localhost"+path, strings.NewReader(body))
		r.RemoteAddr = "127.0.0.1:4321"
		r.Header.Set("Authorization", bearer)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", "http://localhost")
		if edit != nil {
			edit(r)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("cacheable response")
		}
		if strings.Contains(w.Body.String(), bearer) {
			t.Fatal("credential leak")
		}
		return w
	}
	for _, test := range []struct {
		method, path, body string
		edit               func(*http.Request)
		code               int
	}{
		{"POST", "/v1/sync/push", body, nil, 200},
		{"POST", "/v1/sync/push", body, nil, 200},
		{"POST", "/v1/sync/push?", body, nil, 400},
		{"POST", "/v1/sync/push", strings.Repeat("x", (1<<20)+1), nil, 413},
		{"POST", "/v1/sync/push", body, func(r *http.Request) { r.Header.Del("Authorization") }, 401},
		{"POST", "/v1/sync/push", body, func(r *http.Request) { r.Header.Add("Authorization", bearer) }, 401},
		{"POST", "/v1/sync/push", body, func(r *http.Request) { r.Header.Set("Origin", "https://other.example") }, 403},
		{"POST", "/v1/sync/push", body, func(r *http.Request) { r.RemoteAddr = "192.0.2.1:123"; r.Header.Set("X-Forwarded-Proto", "https") }, 403},
		{"POST", "/v1/sync/push", body, func(r *http.Request) { r.Header.Set("X-Large", strings.Repeat("x", 8193)) }, 431},
		{"POST", "/v1/sync/push", strings.Replace(body, `"logical_counter": 0,`, "", 1), nil, 400},
		{"GET", "/v1/sync/pull?device_id=" + device + "&cursor=0&limit=1", "", nil, 200},
		{"GET", "/v1/sync/pull?device_id=" + device + "&cursor=0&cursor=0&limit=1", "", nil, 400},
		{"GET", "/v1/sync/pull?device_id=" + device + "&cursor=2&limit=1", "", nil, 400},
		{"GET", "/v1/sync/pull?device_id=" + device + "&cursor=0&limit=01", "", nil, 400},
		{"GET", "/v1/sync/snapshot?device_id=" + device, "", nil, 200},
		{"GET", "/v1/sync/snapshot?device_id=" + device + "&unknown=yes", "", nil, 400},
		{"GET", "/v1/sync/snapshot?device_id=" + device, "x", nil, 413},
	} {
		w := send(test.method, test.path, test.body, test.edit)
		if w.Code != test.code {
			t.Fatalf("%s %s: %d want %d, %s", test.method, test.path, w.Code, test.code, w.Body)
		}
	}
	w := send("POST", "/v1/workspaces/bootstrap", "", nil)
	if !strings.Contains(w.Body.String(), `"cursor":"1"`) {
		t.Fatal("bootstrap did not return head", w.Body)
	}
	if _, err = db.Exec("UPDATE sync_heads SET minimum_cursor=1"); err != nil {
		t.Fatal(err)
	}
	w = send("GET", "/v1/sync/pull?device_id="+device+"&cursor=0&limit=100", "", nil)
	if w.Code != 409 || !strings.Contains(w.Body.String(), "FULL_RESYNC_REQUIRED") {
		t.Fatal(w.Code, w.Body)
	}
	for range 120 {
		send("GET", "/v1/sync/snapshot?device_id="+device, "", nil)
	}
	w = send("GET", "/v1/sync/snapshot?device_id="+device, "", nil)
	if w.Code != 429 || w.Header().Get("Retry-After") != "60" {
		t.Fatal("sync limiter", w.Code, w.Header())
	}
}
