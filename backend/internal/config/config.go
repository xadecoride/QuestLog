package config

import (
	"fmt"
	"net/netip"
	"os"
	"strconv"
	"strings"
)

type Config struct {
	Port                  string
	SQLitePath            string
	Host                  string
	AllowInsecureLoopback bool
	TrustedProxies        []netip.Prefix
}

func Load() (Config, error) {
	port := valueOrDefault("PORT", "8080")
	number, err := strconv.Atoi(port)
	if err != nil || number < 1 || number > 65535 {
		return Config{}, fmt.Errorf("PORT must be an integer between 1 and 65535")
	}

	insecure, err := strconv.ParseBool(valueOrDefault("ALLOW_INSECURE_LOOPBACK", "true"))
	if err != nil {
		return Config{}, fmt.Errorf("invalid ALLOW_INSECURE_LOOPBACK")
	}
	var proxies []netip.Prefix
	if value := strings.TrimSpace(os.Getenv("TRUSTED_PROXY_CIDRS")); value != "" {
		for _, entry := range strings.Split(value, ",") {
			prefix, err := netip.ParsePrefix(strings.TrimSpace(entry))
			if err != nil || prefix.Bits() == 0 {
				return Config{}, fmt.Errorf("invalid TRUSTED_PROXY_CIDRS")
			}
			proxies = append(proxies, prefix.Masked())
		}
	}
	host := valueOrDefault("HOST", "127.0.0.1")
	if _, err := netip.ParseAddr(host); err != nil {
		return Config{}, fmt.Errorf("HOST must be an IP address")
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return Config{
		Host: host, AllowInsecureLoopback: insecure, TrustedProxies: proxies,
		Port:       port,
		SQLitePath: valueOrDefault("SQLITE_PATH", "data/questlog.db"),
	}, nil
}

func valueOrDefault(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}
