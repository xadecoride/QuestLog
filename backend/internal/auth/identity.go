package auth

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strings"
)

type Identity struct {
	WorkspaceID string
	Verifier    [32]byte
}

// Derive accepts only a canonical 32-byte bearer. It never retains the bearer.
func Derive(headers []string) (Identity, error) {
	if len(headers) != 1 || len(headers[0]) != 50 || !strings.EqualFold(headers[0][:7], "Bearer ") {
		return Identity{}, errors.New("UNAUTHORIZED")
	}
	token := headers[0][7:]
	key, err := base64.RawURLEncoding.Strict().DecodeString(token)
	if err != nil || len(key) != 32 || base64.RawURLEncoding.EncodeToString(key) != token {
		return Identity{}, errors.New("UNAUTHORIZED")
	}
	id := sha256.Sum256(append([]byte("QuestLog/workspace-id/v1"), key...))
	verifier := sha256.Sum256(append([]byte("QuestLog/auth-verifier/v1"), key...))
	clear(key)
	return Identity{WorkspaceID: hex.EncodeToString(id[:]), Verifier: verifier}, nil
}
