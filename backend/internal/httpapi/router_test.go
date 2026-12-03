package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

type fakeDatabase struct{ err error }

func (db fakeDatabase) PingContext(context.Context) error { return db.err }

func TestHealth(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, test := range []struct {
		name     string
		err      error
		code     int
		status   string
		database string
	}{
		{"ready", nil, http.StatusOK, "ok", "ready"},
		{"unavailable", errors.New("private internal database detail"), http.StatusServiceUnavailable, "error", "unavailable"},
	} {
		t.Run(test.name, func(t *testing.T) {
			router := NewRouter(fakeDatabase{err: test.err})
			response := httptest.NewRecorder()
			router.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/healthz", nil))
			if response.Code != test.code {
				t.Fatalf("HTTP %d, want %d", response.Code, test.code)
			}
			var health HealthResponse
			if err := json.Unmarshal(response.Body.Bytes(), &health); err != nil {
				t.Fatal(err)
			}
			if health.Status != test.status || health.Database != test.database || health.Service != "questlog-api" {
				t.Fatalf("unexpected health response: %+v", health)
			}
			if response.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("health response must not be cached")
			}
			if strings.Contains(response.Body.String(), "private") {
				t.Fatal("internal database detail leaked")
			}
		})
	}
}

func TestNoPrematureSyncRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := NewRouter(fakeDatabase{})
	response := httptest.NewRecorder()
	router.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/v1/sync/push", nil))
	if response.Code != http.StatusNotFound {
		t.Fatalf("sync must not be implemented in stage 1.1, got HTTP %d", response.Code)
	}
}
