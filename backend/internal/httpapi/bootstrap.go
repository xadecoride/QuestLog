package httpapi

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"questlog/backend/internal/auth"
	"questlog/backend/internal/storage"
)

type WorkspaceBootstrapper interface {
	Bootstrap(context.Context, auth.Identity) error
}

type Options struct {
	Workspaces            WorkspaceBootstrapper
	Sync                  SyncAPI
	AllowInsecureLoopback bool
	TrustedProxies        []netip.Prefix
}

type limiter struct {
	mu        sync.Mutex
	started   time.Time
	total     int
	clients   map[netip.Addr]int
	perClient int
	global    int
}

func (l *limiter) allow(ip netip.Addr, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.started.IsZero() || now.Sub(l.started) >= time.Minute {
		l.started = now
		l.total = 0
		l.clients = make(map[netip.Addr]int)
	}
	perClient, global := l.perClient, l.global
	if perClient == 0 {
		perClient = 30
	}
	if global == 0 {
		global = 300
	}
	if l.total >= global || l.clients[ip] >= perClient || len(l.clients) >= 4096 && l.clients[ip] == 0 {
		return false
	}
	l.total++
	l.clients[ip]++
	return true
}

func remoteIP(request *http.Request) netip.Addr {
	host, _, err := net.SplitHostPort(request.RemoteAddr)
	if err != nil {
		host = request.RemoteAddr
	}
	ip, _ := netip.ParseAddr(host)
	return ip.Unmap()
}

func transport(request *http.Request, options Options) (string, bool) {
	if request.TLS != nil {
		return "https", true
	}
	ip := remoteIP(request)
	for _, prefix := range options.TrustedProxies {
		if prefix.Contains(ip) && len(request.Header.Values("X-Forwarded-Proto")) == 1 && request.Header.Get("X-Forwarded-Proto") == "https" {
			return "https", true
		}
	}
	host := request.Host
	if value, _, err := net.SplitHostPort(host); err == nil {
		host = value
	}
	hostIP, _ := netip.ParseAddr(strings.Trim(host, "[]"))
	if options.AllowInsecureLoopback && ip.IsLoopback() && (strings.EqualFold(host, "localhost") || hostIP.IsLoopback()) {
		return "http", true
	}
	return "", false
}

func fail(c *gin.Context, status int, code string) {
	c.AbortWithStatusJSON(status, gin.H{"error": gin.H{"code": code}})
}

func bootstrapHandler(options Options) gin.HandlerFunc {
	rate := &limiter{}
	return func(c *gin.Context) {
		scheme, allowed := transport(c.Request, options)
		if !allowed {
			fail(c, 403, "HTTPS_REQUIRED")
			return
		}
		origin := c.GetHeader("Origin")
		if origin != "" {
			parsed, err := url.Parse(origin)
			if err != nil || parsed.User != nil || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Scheme != scheme || !strings.EqualFold(parsed.Host, c.Request.Host) || len(c.Request.Header.Values("Origin")) != 1 {
				fail(c, 403, "ORIGIN_REJECTED")
				return
			}
		}
		if c.GetHeader("Sec-Fetch-Site") == "cross-site" {
			fail(c, 403, "ORIGIN_REJECTED")
			return
		}
		if !rate.allow(remoteIP(c.Request), time.Now()) {
			c.Header("Retry-After", "60")
			fail(c, 429, "RATE_LIMITED")
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1024)
		body, err := io.ReadAll(c.Request.Body)
		if err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				fail(c, 413, "BODY_TOO_LARGE")
			} else {
				fail(c, 400, "INVALID_REQUEST")
			}
			return
		}
		if len(body) != 0 || c.Request.URL.RawQuery != "" || c.Request.URL.ForceQuery {
			fail(c, 400, "INVALID_REQUEST")
			return
		}
		identity, err := auth.Derive(c.Request.Header.Values("Authorization"))
		if err != nil {
			c.Header("WWW-Authenticate", "Bearer")
			fail(c, 401, "UNAUTHORIZED")
			return
		}
		ctx, cancel := context.WithTimeout(c.Request.Context(), 5*time.Second)
		defer cancel()
		if err := options.Workspaces.Bootstrap(ctx, identity); err != nil {
			if errors.Is(err, storage.ErrUnauthorized) {
				c.Header("WWW-Authenticate", "Bearer")
				fail(c, 401, "UNAUTHORIZED")
			} else {
				fail(c, 503, "STORAGE_UNAVAILABLE")
			}
			return
		}
		cursor := "0"
		if current, ok := options.Sync.(interface {
			Cursor(context.Context, string) (string, error)
		}); ok {
			cursor, err = current.Cursor(ctx, identity.WorkspaceID)
			if err != nil {
				fail(c, 503, "STORAGE_UNAVAILABLE")
				return
			}
		}
		c.JSON(200, gin.H{"workspace_id": identity.WorkspaceID, "protocol_version": 1, "server_time": time.Now().UTC().Format(time.RFC3339Nano), "cursor": cursor})
	}
}
