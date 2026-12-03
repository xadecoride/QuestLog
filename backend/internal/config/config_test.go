package config

import (
	"net/netip"
	"testing"
)

func TestLoadDefaults(t *testing.T) {
	t.Setenv("PORT", "")
	t.Setenv("SQLITE_PATH", "")
	config, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if config.Port != "8080" || config.SQLitePath != "data/questlog.db" {
		t.Fatalf("unexpected defaults: %+v", config)
	}
}

func TestTransportConfig(t *testing.T) {
	t.Setenv("HOST", "::1")
	t.Setenv("ALLOW_INSECURE_LOOPBACK", "false")
	t.Setenv("TRUSTED_PROXY_CIDRS", "172.30.81.2/32")
	value, err := Load()
	if err != nil || value.Host != "[::1]" || value.AllowInsecureLoopback || len(value.TrustedProxies) != 1 || value.TrustedProxies[0] != netip.MustParsePrefix("172.30.81.2/32") {
		t.Fatal("invalid transport configuration")
	}
	for _, key := range []string{"HOST", "ALLOW_INSECURE_LOOPBACK", "TRUSTED_PROXY_CIDRS"} {
		original := map[string]string{"HOST": "::1", "ALLOW_INSECURE_LOOPBACK": "false", "TRUSTED_PROXY_CIDRS": "172.30.81.2/32"}[key]
		t.Setenv(key, "invalid")
		if _, err := Load(); err == nil {
			t.Fatal("invalid config accepted")
		}
		t.Setenv(key, original)
	}
	t.Setenv("TRUSTED_PROXY_CIDRS", "0.0.0.0/0")
	if _, err := Load(); err == nil {
		t.Fatal("wildcard proxy trust accepted")
	}
}

func TestLoadCustomValues(t *testing.T) {
	t.Setenv("PORT", "8090")
	t.Setenv("SQLITE_PATH", "data/dev.db")
	config, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if config.Port != "8090" || config.SQLitePath != "data/dev.db" {
		t.Fatalf("unexpected config: %+v", config)
	}
}

func TestLoadRejectsInvalidPort(t *testing.T) {
	for _, port := range []string{"0", "65536", "abc", "-1"} {
		t.Run(port, func(t *testing.T) {
			t.Setenv("PORT", port)
			if _, err := Load(); err == nil {
				t.Fatalf("expected invalid PORT %q to fail", port)
			}
		})
	}
}
