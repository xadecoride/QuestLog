package auth

import (
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestSharedVector(t *testing.T) {
	data, err := os.ReadFile("../../../fixtures/auth-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var vector map[string]string
	if err := json.Unmarshal(data, &vector); err != nil {
		t.Fatal(err)
	}
	master, _ := base64.RawURLEncoding.DecodeString(vector["master"])
	for field, info := range map[string]string{"auth": "workspace-auth", "enc": "content-encryption"} {
		key, err := hkdf.Key(sha256.New, master, []byte("QuestLog/v1"), info, 32)
		if err != nil || base64.RawURLEncoding.EncodeToString(key) != vector[field] {
			t.Fatal("derivation fixture mismatch")
		}
	}
	id, err := Derive([]string{"Bearer " + vector["auth"]})
	if err != nil || id.WorkspaceID != vector["workspace_id"] || hex.EncodeToString(id.Verifier[:]) != vector["verifier"] {
		t.Fatal("identity fixture mismatch")
	}
	for _, value := range []string{vector["master"], base64.RawURLEncoding.EncodeToString(id.Verifier[:])} {
		other, err := Derive([]string{"Bearer " + value})
		if err != nil || other.WorkspaceID == id.WorkspaceID {
			t.Fatal("master/hash must not authenticate the original workspace")
		}
	}
}

func TestRejectNoncanonicalAuthorization(t *testing.T) {
	valid := "Bearer " + base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	for _, headers := range [][]string{nil, {valid, valid}, {"Basic " + valid}, {valid + "="}, {" " + valid}, {valid + " "}, {strings.TrimSuffix(valid, "A") + "B"}, {"Bearer " + strings.Repeat("x", 43)}} {
		if _, err := Derive(headers); err == nil {
			t.Fatal("invalid authorization accepted")
		}
	}
}
