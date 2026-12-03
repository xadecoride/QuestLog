FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/questlog-api ./cmd/server
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/questlog-backup ./cmd/backup

FROM alpine:3.23
RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -S -g 10001 questlog \
    && adduser -S -D -H -u 10001 -G questlog questlog \
    && mkdir -p /app/data \
    && chown -R questlog:questlog /app
WORKDIR /app
COPY --from=build /out/questlog-api /app/questlog-api
COPY --from=build /out/questlog-backup /app/questlog-backup
USER questlog
ENV HOST=0.0.0.0 PORT=8080 SQLITE_PATH=/app/data/questlog.db GIN_MODE=release ALLOW_INSECURE_LOOPBACK=false
EXPOSE 8080
ENTRYPOINT ["/app/questlog-api"]
