package httpapi

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"questlog/backend/internal/auth"
	"questlog/backend/internal/storage"
	p "questlog/backend/internal/syncprotocol"
)

type SyncAPI interface {
	Authenticate(context.Context, auth.Identity) error
	Push(context.Context, auth.Identity, p.Push) (p.PushResponse, error)
	Pull(context.Context, auth.Identity, string, int64, int) (p.PullResponse, error)
	Snapshot(context.Context, auth.Identity, string) (p.Snapshot, error)
}

func requestGuard(c *gin.Context, options Options, rate *limiter) (auth.Identity, bool) {
	scheme, allowed := transport(c.Request, options)
	if !allowed {
		fail(c, 403, "HTTPS_REQUIRED")
		return auth.Identity{}, false
	}
	if origin := c.GetHeader("Origin"); origin != "" {
		parsed, err := url.Parse(origin)
		if err != nil || parsed.User != nil || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Scheme != scheme || !strings.EqualFold(parsed.Host, c.Request.Host) || len(c.Request.Header.Values("Origin")) != 1 {
			fail(c, 403, "ORIGIN_REJECTED")
			return auth.Identity{}, false
		}
	}
	if c.GetHeader("Sec-Fetch-Site") == "cross-site" {
		fail(c, 403, "ORIGIN_REJECTED")
		return auth.Identity{}, false
	}
	if !rate.allow(remoteIP(c.Request), time.Now()) {
		c.Header("Retry-After", "60")
		fail(c, 429, "RATE_LIMITED")
		return auth.Identity{}, false
	}
	identity, err := auth.Derive(c.Request.Header.Values("Authorization"))
	if err != nil {
		c.Header("WWW-Authenticate", "Bearer")
		fail(c, 401, "UNAUTHORIZED")
		return identity, false
	}
	return identity, true
}
func boundedBody(c *gin.Context, max int64) ([]byte, bool) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, max)
	body, err := io.ReadAll(c.Request.Body)
	if err != nil {
		var large *http.MaxBytesError
		if errors.As(err, &large) {
			fail(c, 413, "BODY_TOO_LARGE")
		} else {
			fail(c, 400, "INVALID_REQUEST")
		}
		return nil, false
	}
	return body, true
}
func syncFailure(c *gin.Context, err error) {
	switch {
	case errors.Is(err, storage.ErrUnauthorized):
		c.Header("WWW-Authenticate", "Bearer")
		fail(c, 401, "UNAUTHORIZED")
	case errors.Is(err, storage.ErrFullResync):
		fail(c, 409, "FULL_RESYNC_REQUIRED")
	case errors.Is(err, storage.ErrCursor):
		fail(c, 400, "INVALID_CURSOR")
	case errors.Is(err, p.ErrInvalid):
		fail(c, 400, "INVALID_REQUEST")
	case errors.Is(err, storage.ErrSnapshotSize):
		fail(c, 413, "SNAPSHOT_TOO_LARGE")
	default:
		fail(c, 503, "STORAGE_UNAVAILABLE")
	}
}
func syncHandlers(router *gin.Engine, options Options) {
	rate := &limiter{perClient: 120, global: 1200}
	router.POST("/v1/sync/push", func(c *gin.Context) {
		identity, ok := requestGuard(c, options, rate)
		if !ok {
			return
		}
		if c.Request.URL.RawQuery != "" || c.Request.URL.ForceQuery {
			fail(c, 400, "INVALID_REQUEST")
			return
		}
		if strings.Split(c.GetHeader("Content-Type"), ";")[0] != "application/json" {
			fail(c, 400, "INVALID_REQUEST")
			return
		}
		body, ok := boundedBody(c, p.MaxPushBytes)
		if !ok {
			return
		}
		request, err := p.ParsePush(body)
		if err != nil {
			fail(c, 400, "INVALID_REQUEST")
			return
		}
		ctx, cancel := context.WithTimeout(c.Request.Context(), 5*time.Second)
		defer cancel()
		response, err := options.Sync.Push(ctx, identity, request)
		if err != nil {
			syncFailure(c, err)
			return
		}
		c.JSON(200, response)
	})
	router.GET("/v1/sync/pull", func(c *gin.Context) {
		identity, ok := requestGuard(c, options, rate)
		if !ok {
			return
		}
		body, ok := boundedBody(c, 0)
		if !ok {
			return
		}
		if len(body) != 0 {
			fail(c, 400, "INVALID_REQUEST")
			return
		}
		q, err := url.ParseQuery(c.Request.URL.RawQuery)
		if err != nil || !queryFields(q, "device_id", "cursor", "limit") || !p.UUID(q.Get("device_id")) {
			fail(c, 400, "INVALID_REQUEST")
			return
		}
		cursor, err := p.Revision(q.Get("cursor"))
		if err != nil {
			fail(c, 400, "INVALID_CURSOR")
			return
		}
		limit, err := strconv.Atoi(q.Get("limit"))
		if err != nil || strconv.Itoa(limit) != q.Get("limit") || limit < 1 || limit > 100 {
			fail(c, 400, "INVALID_REQUEST")
			return
		}
		ctx, cancel := context.WithTimeout(c.Request.Context(), 5*time.Second)
		defer cancel()
		response, err := options.Sync.Pull(ctx, identity, q.Get("device_id"), cursor, limit)
		if err != nil {
			syncFailure(c, err)
			return
		}
		c.JSON(200, response)
	})
	router.GET("/v1/sync/snapshot", func(c *gin.Context) {
		identity, ok := requestGuard(c, options, rate)
		if !ok {
			return
		}
		_, ok = boundedBody(c, 0)
		if !ok {
			return
		}
		q, err := url.ParseQuery(c.Request.URL.RawQuery)
		if err != nil || !queryFields(q, "device_id") || !p.UUID(q.Get("device_id")) {
			fail(c, 400, "INVALID_REQUEST")
			return
		}
		ctx, cancel := context.WithTimeout(c.Request.Context(), 5*time.Second)
		defer cancel()
		response, err := options.Sync.Snapshot(ctx, identity, q.Get("device_id"))
		if err != nil {
			syncFailure(c, err)
			return
		}
		c.JSON(200, response)
	})
}
func queryFields(q url.Values, keys ...string) bool {
	if len(q) != len(keys) {
		return false
	}
	for _, key := range keys {
		if len(q[key]) != 1 {
			return false
		}
	}
	return true
}
