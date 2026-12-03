package httpapi

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"questlog/backend/internal/auth"
)

type fakeBootstrap struct {
	err   error
	panic bool
	calls int
}

func (s *fakeBootstrap) Bootstrap(ctx context.Context, _ auth.Identity) error {
	s.calls++
	if s.panic {
		panic("private bearer payload")
	}
	deadline, ok := ctx.Deadline()
	if !ok || time.Until(deadline) > 5*time.Second {
		panic("missing bounded deadline")
	}
	return s.err
}

func TestBootstrapGuardsAndRedaction(t *testing.T) {
	for _, tc := range []struct {
		name  string
		body  string
		edit  func(*http.Request)
		code  int
		dbErr error
		panic bool
	}{
		{name: "success", code: 200}, {name: "body", body: "{}", code: 400}, {name: "oversized", body: strings.Repeat("x", 1025), code: 413},
		{name: "query", edit: func(r *http.Request) { r.URL.RawQuery = "secret=private" }, code: 400},
		{name: "missing auth", edit: func(r *http.Request) { r.Header.Del("Authorization") }, code: 401},
		{name: "duplicate auth", edit: func(r *http.Request) { r.Header.Add("Authorization", r.Header.Get("Authorization")) }, code: 401},
		{name: "spoof proto", edit: func(r *http.Request) { r.RemoteAddr = "192.0.2.1:1234"; r.Header.Set("X-Forwarded-Proto", "https") }, code: 403},
		{name: "spoof host", edit: func(r *http.Request) { r.Host = "evil.example" }, code: 403},
		{name: "cross origin", edit: func(r *http.Request) { r.Header.Set("Origin", "http://evil.example") }, code: 403},
		{name: "cross site", edit: func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, code: 403},
		{name: "storage failure", dbErr: errors.New("private database path and bearer"), code: 503},
		{name: "panic", panic: true, code: 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := &fakeBootstrap{err: tc.dbErr, panic: tc.panic}
			router := NewRouter(fakeDatabase{}, Options{Workspaces: store, AllowInsecureLoopback: true})
			r := httptest.NewRequest("POST", "http://localhost/v1/workspaces/bootstrap", strings.NewReader(tc.body))
			r.RemoteAddr = "127.0.0.1:1234"
			r.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 43))
			r.Header.Set("Origin", "http://localhost")
			if tc.edit != nil {
				tc.edit(r)
			}
			w := httptest.NewRecorder()
			router.ServeHTTP(w, r)
			if w.Code != tc.code {
				t.Fatalf("HTTP %d want %d: %s", w.Code, tc.code, w.Body.String())
			}
			if strings.Contains(w.Body.String(), "private") || strings.Contains(w.Body.String(), strings.Repeat("A", 43)) {
				t.Fatal("secret leaked")
			}
			if w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("cacheable response")
			}
			if tc.code != 200 && tc.code != 503 && tc.code != 500 && store.calls != 0 {
				t.Fatal("DB touched before validation")
			}
		})
	}
}

func TestTLSAndTrustedProxy(t *testing.T) {
	options := Options{TrustedProxies: []netip.Prefix{netip.MustParsePrefix("192.0.2.2/32")}}
	for _, tc := range []struct {
		remote, proto string
		tls           bool
		allowed       bool
	}{{"192.0.2.1:1", "", true, true}, {"192.0.2.2:1", "https", false, true}, {"192.0.2.1:1", "https", false, false}, {"192.0.2.2:1", "https,http", false, false}, {"127.0.0.1:1", "", false, false}} {
		r := httptest.NewRequest("POST", "https://example.com/", nil)
		r.RemoteAddr = tc.remote
		r.TLS = nil
		r.Header.Set("X-Forwarded-Proto", tc.proto)
		if tc.tls {
			r.TLS = &tls.ConnectionState{}
		}
		_, ok := transport(r, options)
		if ok != tc.allowed {
			t.Fatal("wrong transport trust decision")
		}
	}
	store := &fakeBootstrap{}
	server := httptest.NewTLSServer(NewRouter(fakeDatabase{}, Options{Workspaces: store}))
	defer server.Close()
	r, _ := http.NewRequest("POST", server.URL+"/v1/workspaces/bootstrap", nil)
	r.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 43))
	response, err := server.Client().Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	io.Copy(io.Discard, response.Body)
	if response.StatusCode != 200 {
		t.Fatal("direct TLS rejected")
	}
}

func TestRateLimitsAndHealthExemption(t *testing.T) {
	router := NewRouter(fakeDatabase{}, Options{Workspaces: &fakeBootstrap{}, AllowInsecureLoopback: true})
	for i := range 31 {
		r := httptest.NewRequest("POST", "http://localhost/v1/workspaces/bootstrap", nil)
		r.RemoteAddr = "127.0.0.1:1234"
		r.Header.Set("X-Forwarded-For", string(rune('a'+i)))
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		want := 401
		if i == 30 {
			want = 429
		}
		if w.Code != want {
			t.Fatalf("rate HTTP %d want %d", w.Code, want)
		}
	}
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/healthz", nil))
	if w.Code != 200 {
		t.Fatal("health rate limited")
	}
	l := &limiter{}
	now := time.Now()
	for i := range 300 {
		ip := netip.AddrFrom4([4]byte{10, 0, byte(i / 20), byte(i % 20)})
		if !l.allow(ip, now) {
			t.Fatal("global rejected too early")
		}
	}
	if l.allow(netip.MustParseAddr("192.0.2.1"), now) {
		t.Fatal("global limit ignored")
	}
	if !l.allow(netip.MustParseAddr("192.0.2.1"), now.Add(time.Minute)) || len(l.clients) != 1 {
		t.Fatal("window/map did not reset")
	}
}

func TestHeaderLimitEmptyQueryAndNoRedirects(t *testing.T) {
	store := &fakeBootstrap{}
	router := NewRouter(fakeDatabase{}, Options{Workspaces: store, AllowInsecureLoopback: true})
	for _, test := range []struct {
		target string
		header string
		status int
	}{
		{"http://localhost/v1/workspaces/bootstrap?", "", 400},
		{"http://localhost/v1/workspaces/bootstrap/", "", 404},
		{"http://localhost/v1/workspaces/bootstrap", strings.Repeat("x", 8192), 431},
	} {
		request := httptest.NewRequest("POST", test.target, nil)
		request.RemoteAddr = "127.0.0.1:1234"
		request.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 43))
		request.Header.Set("X-Extra", test.header)
		response := httptest.NewRecorder()
		router.ServeHTTP(response, request)
		if response.Code != test.status || response.Header().Get("Location") != "" || response.Header().Get("Cache-Control") != "no-store" || store.calls != 0 {
			t.Fatalf("invalid request accepted or redirected: %d", response.Code)
		}
	}
}
