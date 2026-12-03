package httpapi

import (
	"context"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
)

type DatabasePinger interface {
	PingContext(context.Context) error
}

type HealthResponse struct {
	Status   string `json:"status"`
	Service  string `json:"service"`
	Database string `json:"database"`
}

func NewRouter(db DatabasePinger, settings ...Options) *gin.Engine {
	router := gin.New()
	router.RedirectTrailingSlash = false
	router.RedirectFixedPath = false
	// Never use gin.Recovery: it dumps request headers (including credentials).
	router.Use(func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		c.Header("X-Content-Type-Options", "nosniff")
		defer func() {
			if recover() != nil {
				fail(c, 500, "INTERNAL_ERROR")
			}
		}()
		headerBytes := len(c.Request.Host)
		for name, values := range c.Request.Header {
			for _, value := range values {
				headerBytes += len(name) + len(value) + 4
			}
		}
		if headerBytes > 8*1024 {
			fail(c, http.StatusRequestHeaderFieldsTooLarge, "HEADERS_TOO_LARGE")
			return
		}
		c.Next()
	})
	// No forwarded-client-IP trust by default; configure only known proxies later.
	_ = router.SetTrustedProxies(nil)

	router.GET("/healthz", func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		ctx, cancel := context.WithTimeout(c.Request.Context(), 2*time.Second)
		defer cancel()
		if err := db.PingContext(ctx); err != nil {
			c.JSON(http.StatusServiceUnavailable, HealthResponse{
				Status: "error", Service: "questlog-api", Database: "unavailable",
			})
			return
		}
		c.JSON(http.StatusOK, HealthResponse{
			Status: "ok", Service: "questlog-api", Database: "ready",
		})
	})

	if len(settings) == 1 && settings[0].Workspaces != nil {
		router.POST("/v1/workspaces/bootstrap", bootstrapHandler(settings[0]))
	}
	if len(settings) == 1 && settings[0].Sync != nil {
		syncHandlers(router, settings[0])
	}
	return router
}
