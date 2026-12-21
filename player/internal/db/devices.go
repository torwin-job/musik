package db

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
)

var (
	ErrDeviceNotFound        = errors.New("device not found")
	ErrDeviceCommandNotFound = errors.New("device command not found")
)

const DeviceCommandDefaultTTL = 30 * time.Second
const DeviceCommandLease = 10 * time.Second

type PlaybackDevice struct {
	ProfileID    string   `json:"-"`
	DeviceID     string   `json:"device_id"`
	Name         string   `json:"name"`
	Kind         string   `json:"kind"`
	Controllable bool     `json:"controllable"`
	Capabilities []string `json:"capabilities"`
	CreatedAt    string   `json:"created_at"`
	LastSeenAt   string   `json:"last_seen_at"`
}

type DeviceCommand struct {
	ID          string          `json:"id"`
	DeviceID    string          `json:"device_id"`
	Action      string          `json:"action"`
	Payload     json.RawMessage `json:"payload"`
	Status      string          `json:"status"`
	Attempts    int             `json:"attempts,omitempty"`
	CreatedAt   string          `json:"created_at"`
	DeliveredAt *string         `json:"delivered_at,omitempty"`
	AckedAt     *string         `json:"acked_at,omitempty"`
	ExpiresAt   string          `json:"expires_at"`
	Error       string          `json:"error,omitempty"`
	Result      json.RawMessage `json:"result,omitempty"`
}

func parseCapabilities(raw string) []string {
	out := []string{}
	if strings.TrimSpace(raw) == "" {
		return out
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return []string{}
	}
	return out
}

func marshalCapabilities(caps []string) string {
	if caps == nil {
		caps = []string{}
	}
	raw, err := json.Marshal(caps)
	if err != nil {
		return "[]"
	}
	return string(raw)
}

func (s *Store) RegisterDevice(ctx context.Context, device PlaybackDevice) (PlaybackDevice, error) {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	device.LastSeenAt = now
	if device.CreatedAt == "" {
		device.CreatedAt = now
	}
	controllable := 0
	if device.Controllable {
		controllable = 1
	}
	_, err := s.DB.ExecContext(ctx, `
INSERT INTO playback_devices(profile_id, device_id, name, kind, controllable, capabilities_json, created_at, last_seen_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(profile_id, device_id) DO UPDATE SET
  name = excluded.name,
  kind = excluded.kind,
  controllable = excluded.controllable,
  capabilities_json = excluded.capabilities_json,
  last_seen_at = excluded.last_seen_at`,
		s.ProfileID, device.DeviceID, device.Name, device.Kind, controllable,
		marshalCapabilities(device.Capabilities), device.CreatedAt, device.LastSeenAt)
	if err != nil {
		return PlaybackDevice{}, err
	}
	loaded, err := s.GetDevice(ctx, device.DeviceID)
	if err != nil {
		return PlaybackDevice{}, err
	}
	if loaded == nil {
		return PlaybackDevice{}, ErrDeviceNotFound
	}
	return *loaded, nil
}

func scanPlaybackDevice(scan func(...any) error) (PlaybackDevice, error) {
	var d PlaybackDevice
	var controllable int
	var caps string
	if err := scan(&d.ProfileID, &d.DeviceID, &d.Name, &d.Kind, &controllable, &caps, &d.CreatedAt, &d.LastSeenAt); err != nil {
		return PlaybackDevice{}, err
	}
	d.Controllable = controllable != 0
	d.Capabilities = parseCapabilities(caps)
	return d, nil
}

func (s *Store) GetDevice(ctx context.Context, deviceID string) (*PlaybackDevice, error) {
	d, err := scanPlaybackDevice(s.DB.QueryRowContext(ctx, `
SELECT profile_id, device_id, name, kind, controllable, capabilities_json, created_at, last_seen_at
FROM playback_devices WHERE profile_id = ? AND device_id = ?`, s.ProfileID, deviceID).Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &d, nil
}

func (s *Store) ListDevices(ctx context.Context) ([]PlaybackDevice, error) {
	rows, err := s.DB.QueryContext(ctx, `
SELECT profile_id, device_id, name, kind, controllable, capabilities_json, created_at, last_seen_at
FROM playback_devices WHERE profile_id = ? ORDER BY last_seen_at DESC, device_id`, s.ProfileID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PlaybackDevice{}
	for rows.Next() {
		d, err := scanPlaybackDevice(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) TouchDevice(ctx context.Context, deviceID string) error {
	result, err := s.DB.ExecContext(ctx, `
UPDATE playback_devices SET last_seen_at = ? WHERE profile_id = ? AND device_id = ?`,
		time.Now().UTC().Format(time.RFC3339Nano), s.ProfileID, deviceID)
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n == 0 {
		return ErrDeviceNotFound
	}
	return nil
}

func (s *Store) RemoveDevice(ctx context.Context, deviceID string) error {
	result, err := s.DB.ExecContext(ctx, `DELETE FROM playback_devices WHERE profile_id = ? AND device_id = ?`, s.ProfileID, deviceID)
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n == 0 {
		return ErrDeviceNotFound
	}
	return nil
}

func (s *Store) EnqueueDeviceCommand(ctx context.Context, deviceID, action string, payload any, ttl time.Duration) (DeviceCommand, error) {
	if ttl <= 0 {
		ttl = DeviceCommandDefaultTTL
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return DeviceCommand{}, err
	}
	if len(raw) == 0 || string(raw) == "null" {
		raw = []byte("{}")
	}
	now := time.Now().UTC()
	cmd := DeviceCommand{
		ID: uuid.NewString(), DeviceID: deviceID, Action: action, Payload: raw,
		Status: "queued", CreatedAt: deviceTokenTimestamp(now),
		ExpiresAt: deviceTokenTimestamp(now.Add(ttl)),
	}
	_, err = s.DB.ExecContext(ctx, `
INSERT INTO device_commands(id, profile_id, device_id, action, payload_json, status, attempts, created_at, expires_at)
VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, ?)`,
		cmd.ID, s.ProfileID, deviceID, action, string(raw), cmd.CreatedAt, cmd.ExpiresAt)
	if err != nil {
		return DeviceCommand{}, err
	}
	return cmd, nil
}

func scanDeviceCommand(scan func(...any) error) (DeviceCommand, error) {
	var c DeviceCommand
	var payload string
	var delivered, acked sql.NullString
	var result sql.NullString
	if err := scan(&c.ID, &c.DeviceID, &c.Action, &payload, &c.Status, &c.Attempts,
		&c.CreatedAt, &delivered, &acked, &c.ExpiresAt, &c.Error, &result); err != nil {
		return DeviceCommand{}, err
	}
	if json.Valid([]byte(payload)) {
		c.Payload = json.RawMessage(payload)
	} else {
		c.Payload = json.RawMessage("{}")
	}
	if delivered.Valid {
		c.DeliveredAt = &delivered.String
	}
	if acked.Valid {
		c.AckedAt = &acked.String
	}
	if result.Valid && json.Valid([]byte(result.String)) {
		c.Result = json.RawMessage(result.String)
	}
	return c, nil
}

// ClaimDeviceCommands returns up to limit queued commands for one device and
// leases them to the polling client. Undelivered leases are retried until
// their TTL or attempt limit expires.
func (s *Store) ClaimDeviceCommands(ctx context.Context, deviceID string, lease time.Duration, limit int) ([]DeviceCommand, error) {
	if lease <= 0 {
		lease = DeviceCommandLease
	}
	if limit <= 0 || limit > 20 {
		limit = 10
	}
	nowTime := time.Now().UTC()
	now := deviceTokenTimestamp(nowTime)
	leaseBefore := deviceTokenTimestamp(nowTime.Add(-lease))
	out := []DeviceCommand{}
	err := s.DB.InTx(ctx, func(tx *Tx) error {
		if _, err := tx.ExecContext(ctx, `
UPDATE device_commands SET status = 'expired'
WHERE profile_id = ? AND device_id = ? AND status IN ('queued', 'delivered') AND expires_at <= ?`,
			s.ProfileID, deviceID, now); err != nil {
			return err
		}
		rows, err := tx.QueryContext(ctx, `
SELECT id, device_id, action, payload_json, status, attempts, created_at, delivered_at, acked_at, expires_at, COALESCE(error,''), result_json
FROM device_commands
WHERE profile_id = ? AND device_id = ?
  AND (status = 'queued' OR (status = 'delivered' AND delivered_at IS NOT NULL AND delivered_at <= ? AND attempts < 3))
  AND expires_at > ?
ORDER BY created_at, id
LIMIT ?`+tx.Dialect.LockForUpdate(),
			s.ProfileID, deviceID, leaseBefore, now, limit)
		if err != nil {
			return err
		}
		claimed := []DeviceCommand{}
		for rows.Next() {
			cmd, err := scanDeviceCommand(rows.Scan)
			if err != nil {
				rows.Close()
				return err
			}
			claimed = append(claimed, cmd)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
		for _, cmd := range claimed {
			if _, err := tx.ExecContext(ctx, `
UPDATE device_commands SET status = 'delivered', delivered_at = ?, attempts = attempts + 1
WHERE profile_id = ? AND device_id = ? AND id = ?`,
				now, s.ProfileID, deviceID, cmd.ID); err != nil {
				return err
			}
			cmd.Status = "delivered"
			cmd.DeliveredAt = &now
			cmd.Attempts++
			out = append(out, cmd)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (s *Store) AckDeviceCommand(ctx context.Context, deviceID, commandID string, ok bool, errMsg string, result any) error {
	status := "failed"
	if ok {
		status = "acked"
	}
	var resultRaw any
	if result != nil {
		if raw, err := json.Marshal(result); err == nil {
			resultRaw = string(raw)
		}
	}
	now := deviceTokenTimestamp(time.Now())
	res, err := s.DB.ExecContext(ctx, `
UPDATE device_commands SET status = ?, acked_at = ?, error = ?, result_json = ?
WHERE profile_id = ? AND device_id = ? AND id = ? AND status IN ('queued', 'delivered')`,
		status, now, errMsg, resultRaw, s.ProfileID, deviceID, commandID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n > 0 {
		return nil
	}
	cmd, err := s.GetDeviceCommand(ctx, deviceID, commandID)
	if err != nil {
		return err
	}
	if cmd == nil {
		return ErrDeviceCommandNotFound
	}
	return nil
}

func (s *Store) GetDeviceCommand(ctx context.Context, deviceID, commandID string) (*DeviceCommand, error) {
	cmd, err := scanDeviceCommand(s.DB.QueryRowContext(ctx, `
SELECT id, device_id, action, payload_json, status, attempts, created_at, delivered_at, acked_at, expires_at, COALESCE(error,''), result_json
FROM device_commands WHERE profile_id = ? AND device_id = ? AND id = ?`,
		s.ProfileID, deviceID, commandID).Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &cmd, nil
}

func (s *Store) RemoveDeviceCommands(ctx context.Context, deviceID string) error {
	_, err := s.DB.ExecContext(ctx, `DELETE FROM device_commands WHERE profile_id = ? AND device_id = ?`, s.ProfileID, deviceID)
	return err
}
