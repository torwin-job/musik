package db

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestMCPTokensAreHashedScopedAndRevocable(t *testing.T) {
	store, _ := openTestStore(t)
	ctx := context.Background()
	profileID := store.ProfileID
	if profileID == "" {
		t.Fatal("missing installation profile")
	}
	token, secret, err := store.CreateMCPToken(ctx, "", profileID, "Agent", []string{"read", "control"}, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if token.ID == "" || secret == "" || len(token.Scopes) != 2 {
		t.Fatalf("token=%+v secret=%q", token, secret)
	}
	var storedHash string
	if err := store.DB.Get(ctx, &storedHash, `SELECT secret_hash FROM mcp_tokens WHERE id = ?`, token.ID); err != nil || storedHash == secret || len(storedHash) != 64 {
		t.Fatalf("stored hash=%q err=%v", storedHash, err)
	}
	auth, err := store.AuthenticateMCPToken(ctx, secret)
	if err != nil || auth.TokenID != token.ID || auth.ProfileID != profileID || auth.UserID != "" || len(auth.Scopes) != 2 {
		t.Fatalf("auth=%+v err=%v", auth, err)
	}
	var lastUsed string
	if err := store.DB.Get(ctx, &lastUsed, `SELECT last_used_at FROM mcp_tokens WHERE id = ?`, token.ID); err != nil || lastUsed == "" {
		t.Fatalf("last_used_at=%q err=%v", lastUsed, err)
	}
	tokens, err := store.ListMCPTokens(ctx, "", profileID)
	if err != nil || len(tokens) != 1 || tokens[0].ID != token.ID {
		t.Fatalf("list=%+v err=%v", tokens, err)
	}

	if _, _, err := store.CreateMCPToken(ctx, "", profileID, "Bad", []string{"admin"}, time.Now().Add(time.Hour)); !errors.Is(err, ErrMCPTokenScopes) {
		t.Fatalf("bad scope err=%v", err)
	}
	if _, _, err := store.CreateMCPToken(ctx, "", profileID, "", nil, time.Now().Add(time.Hour)); !errors.Is(err, ErrMCPTokenName) {
		t.Fatalf("empty name err=%v", err)
	}

	if err := store.RevokeMCPToken(ctx, "", profileID, token.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.AuthenticateMCPToken(ctx, secret); !errors.Is(err, ErrMCPTokenInvalid) {
		t.Fatalf("revoked token err=%v", err)
	}
	if err := store.RevokeMCPToken(ctx, "", profileID, token.ID); err != nil {
		t.Fatalf("idempotent revoke err=%v", err)
	}
	if err := store.RevokeMCPToken(ctx, "", profileID, "missing"); !errors.Is(err, ErrMCPTokenNotFound) {
		t.Fatalf("missing token err=%v", err)
	}

	expiring, expiringSecret, err := store.CreateMCPToken(ctx, "", profileID, "Short", nil, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB.Exec(`UPDATE mcp_tokens SET expires_at = ? WHERE id = ?`, deviceTokenTimestamp(time.Now().Add(-time.Minute)), expiring.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.AuthenticateMCPToken(ctx, expiringSecret); !errors.Is(err, ErrMCPTokenInvalid) {
		t.Fatalf("expired token err=%v", err)
	}
}

func TestMCPTokensFollowMultiUserOwnership(t *testing.T) {
	store, _ := openTestStore(t)
	ctx := context.Background()
	userA, profileA, err := store.CreateUserWithDefaultProfile(ctx, "MCP owner A")
	if err != nil {
		t.Fatal(err)
	}
	userB, profileB, err := store.CreateUserWithDefaultProfile(ctx, "MCP owner B")
	if err != nil {
		t.Fatal(err)
	}
	token, secret, err := store.CreateMCPToken(ctx, userA, profileA.ID, "A token", nil, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	auth, err := store.AuthenticateMCPToken(ctx, secret)
	if err != nil || auth.UserID != userA || auth.ProfileID != profileA.ID {
		t.Fatalf("auth=%+v err=%v", auth, err)
	}
	if _, _, err := store.CreateMCPToken(ctx, userA, profileB.ID, "foreign", nil, time.Now().Add(time.Hour)); !errors.Is(err, ErrProfileNotFound) {
		t.Fatalf("foreign profile err=%v", err)
	}
	if err := store.RevokeMCPToken(ctx, userB, profileB.ID, token.ID); !errors.Is(err, ErrMCPTokenNotFound) {
		t.Fatalf("foreign revoke err=%v", err)
	}
	if _, err := store.DB.Exec(`UPDATE users SET status = 'disabled' WHERE id = ?`, userA); err != nil {
		t.Fatal(err)
	}
	if _, err := store.AuthenticateMCPToken(ctx, secret); !errors.Is(err, ErrMCPTokenInvalid) {
		t.Fatalf("disabled owner token err=%v", err)
	}
}

func TestDeviceCommandClaimAckRetryAndExpiry(t *testing.T) {
	store, _ := openTestStore(t)
	ctx := context.Background()
	device, err := store.RegisterDevice(ctx, PlaybackDevice{
		DeviceID: "browser-1", Name: "Test", Kind: "web", Controllable: true,
		Capabilities: []string{"play_session", "pause"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if device.DeviceID != "browser-1" || !device.Controllable || len(device.Capabilities) != 2 {
		t.Fatalf("device=%+v", device)
	}
	cmd, err := store.EnqueueDeviceCommand(ctx, device.DeviceID, "play_session", map[string]any{"session_id": "s1"}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	claimed, err := store.ClaimDeviceCommands(ctx, device.DeviceID, 10*time.Second, 10)
	if err != nil || len(claimed) != 1 || claimed[0].ID != cmd.ID || claimed[0].Action != "play_session" {
		t.Fatalf("claimed=%+v err=%v", claimed, err)
	}
	if string(claimed[0].Payload) != `{"session_id":"s1"}` {
		t.Fatalf("payload=%s", claimed[0].Payload)
	}
	again, err := store.ClaimDeviceCommands(ctx, device.DeviceID, 10*time.Second, 10)
	if err != nil || len(again) != 0 {
		t.Fatalf("leased command reclaimed: %+v err=%v", again, err)
	}
	// Simulate a lost lease: the same command is delivered again but deduplicated by id.
	if _, err := store.DB.Exec(`UPDATE device_commands SET delivered_at = ? WHERE id = ?`, deviceTokenTimestamp(time.Now().Add(-time.Minute)), cmd.ID); err != nil {
		t.Fatal(err)
	}
	retried, err := store.ClaimDeviceCommands(ctx, device.DeviceID, 10*time.Second, 10)
	if err != nil || len(retried) != 1 || retried[0].Attempts != 2 {
		t.Fatalf("retried=%+v err=%v", retried, err)
	}
	if err := store.AckDeviceCommand(ctx, device.DeviceID, cmd.ID, true, "", map[string]any{"playing": true}); err != nil {
		t.Fatal(err)
	}
	// Ack is idempotent for the same device.
	if err := store.AckDeviceCommand(ctx, device.DeviceID, cmd.ID, false, "late", nil); err != nil {
		t.Fatalf("second ack err=%v", err)
	}
	if got, err := store.GetDeviceCommand(ctx, device.DeviceID, cmd.ID); err != nil || got == nil || got.Status != "acked" {
		t.Fatalf("command=%+v err=%v", got, err)
	}

	expired, err := store.EnqueueDeviceCommand(ctx, device.DeviceID, "pause", map[string]any{}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB.Exec(`UPDATE device_commands SET expires_at = ? WHERE id = ?`, deviceTokenTimestamp(time.Now().Add(-time.Minute)), expired.ID); err != nil {
		t.Fatal(err)
	}
	if cmds, err := store.ClaimDeviceCommands(ctx, device.DeviceID, 10*time.Second, 10); err != nil || len(cmds) != 0 {
		t.Fatalf("expired command delivered=%+v err=%v", cmds, err)
	}
	if got, err := store.GetDeviceCommand(ctx, device.DeviceID, expired.ID); err != nil || got == nil || got.Status != "expired" {
		t.Fatalf("expired status=%+v err=%v", got, err)
	}
	if err := store.RemoveDevice(ctx, device.DeviceID); err != nil {
		t.Fatal(err)
	}
	if err := store.RemoveDevice(ctx, device.DeviceID); !errors.Is(err, ErrDeviceNotFound) {
		t.Fatalf("second remove err=%v", err)
	}
}
