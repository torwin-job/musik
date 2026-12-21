package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/torwin-job/musik/player/internal/db"
)

const (
	deviceOnlineWindow = 90 * time.Second
	deviceCommandWait  = 25 * time.Second
	devicePollTick     = 250 * time.Millisecond
)

var deviceDefaultCapabilities = []string{"play_session", "pause", "resume", "seek", "next", "previous", "volume"}

func validDeviceID(id string) bool {
	if id == "" || len(id) > 128 {
		return false
	}
	for _, r := range id {
		if r > unicode.MaxASCII || !(unicode.IsLetter(r) || unicode.IsDigit(r) || strings.ContainsRune("._:-", r)) {
			return false
		}
	}
	return true
}

func validCapabilities(caps []string) ([]string, bool) {
	allowed := map[string]bool{}
	for _, c := range deviceDefaultCapabilities {
		allowed[c] = true
	}
	out := make([]string, 0, len(caps))
	seen := map[string]bool{}
	for _, raw := range caps {
		c := strings.TrimSpace(raw)
		if !allowed[c] {
			return nil, false
		}
		if !seen[c] {
			seen[c] = true
			out = append(out, c)
		}
	}
	return out, true
}

func deviceOnline(lastSeen string) bool {
	t, err := time.Parse(time.RFC3339Nano, lastSeen)
	if err != nil {
		t, err = time.Parse(time.RFC3339, lastSeen)
	}
	if err != nil {
		return false
	}
	return time.Since(t) <= deviceOnlineWindow
}

func deviceJSON(d db.PlaybackDevice) map[string]any {
	return map[string]any{
		"device_id": d.DeviceID, "name": d.Name, "kind": d.Kind,
		"controllable": d.Controllable, "capabilities": d.Capabilities,
		"created_at": d.CreatedAt, "last_seen_at": d.LastSeenAt,
		"online": deviceOnline(d.LastSeenAt),
	}
}

func (s *Server) handleDevicesList(w http.ResponseWriter, r *http.Request) {
	devices, err := s.Store.ListDevices(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "devices", "devices unavailable")
		return
	}
	out := make([]map[string]any, 0, len(devices))
	for _, d := range devices {
		out = append(out, deviceJSON(d))
	}
	st, ok, err := s.Store.LoadPlaybackState()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db", err.Error())
		return
	}
	payload := map[string]any{"devices": out, "count": len(out)}
	if ok {
		payload["playback"] = st
		if st.DeviceID != "" {
			payload["active_device_id"] = st.DeviceID
		}
	}
	writeJSON(w, payload)
}

func (s *Server) handleDeviceRegister(w http.ResponseWriter, r *http.Request) {
	var req struct {
		DeviceID     string   `json:"device_id"`
		Name         string   `json:"name"`
		Kind         string   `json:"kind"`
		Controllable *bool    `json:"controllable"`
		Capabilities []string `json:"capabilities"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_json", "bad json")
		return
	}
	req.DeviceID = strings.TrimSpace(req.DeviceID)
	if !validDeviceID(req.DeviceID) {
		writeErr(w, http.StatusBadRequest, "device_id", "device_id must be 1 to 128 latin letters, digits or ._:-")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" {
		req.Name = "Устройство"
	}
	if utf8.RuneCountInString(req.Name) > 100 {
		req.Name = string([]rune(req.Name)[:100])
	}
	req.Kind = strings.ToLower(strings.TrimSpace(req.Kind))
	if req.Kind == "" {
		req.Kind = "web"
	}
	if len(req.Kind) > 32 {
		writeErr(w, http.StatusBadRequest, "device_kind", "device kind is too long")
		return
	}
	caps := req.Capabilities
	if len(caps) == 0 {
		caps = deviceDefaultCapabilities
	}
	caps, ok := validCapabilities(caps)
	if !ok {
		writeErr(w, http.StatusBadRequest, "capabilities", "unknown device capability")
		return
	}
	controllable := true
	if req.Controllable != nil {
		controllable = *req.Controllable
	}
	device, err := s.Store.RegisterDevice(r.Context(), db.PlaybackDevice{
		DeviceID: req.DeviceID, Name: req.Name, Kind: req.Kind,
		Controllable: controllable, Capabilities: caps,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "device", "device could not be registered")
		return
	}
	writeJSON(w, map[string]any{"ok": true, "device": device, "online": true})
}

func (s *Server) handleDeviceRemove(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("device_id")
	if err := s.Store.RemoveDevice(r.Context(), deviceID); errors.Is(err, db.ErrDeviceNotFound) {
		writeErr(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	} else if err != nil {
		writeErr(w, http.StatusInternalServerError, "device", "device could not be removed")
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

func (s *Server) handleDeviceCommandsPoll(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("device_id")
	device, err := s.Store.GetDevice(r.Context(), deviceID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "device", "device unavailable")
		return
	}
	if device == nil {
		writeErr(w, http.StatusNotFound, "device_not_found", "register the device first")
		return
	}
	wait := 25
	if raw := r.URL.Query().Get("wait"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			wait = n
		}
	}
	if wait < 0 {
		wait = 0
	}
	if wait > int(deviceCommandWait/time.Second) {
		wait = int(deviceCommandWait / time.Second)
	}
	_ = s.Store.TouchDevice(r.Context(), deviceID)
	deadline := time.Now().Add(time.Duration(wait) * time.Second)
	lastTouch := time.Now()
	for {
		commands, err := s.Store.ClaimDeviceCommands(r.Context(), deviceID, db.DeviceCommandLease, 10)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "device_commands", "commands unavailable")
			return
		}
		if len(commands) > 0 {
			_ = s.Store.TouchDevice(r.Context(), deviceID)
			writeJSON(w, map[string]any{"commands": commands})
			return
		}
		if !time.Now().Before(deadline) {
			break
		}
		if time.Since(lastTouch) >= 10*time.Second {
			_ = s.Store.TouchDevice(r.Context(), deviceID)
			lastTouch = time.Now()
		}
		timer := time.NewTimer(devicePollTick)
		select {
		case <-r.Context().Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
	writeJSON(w, map[string]any{"commands": []any{}})
}

func (s *Server) handleDeviceCommandAck(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("device_id")
	commandID := r.PathValue("id")
	var req struct {
		OK     bool   `json:"ok"`
		Error  string `json:"error"`
		Result any    `json:"result"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_json", "bad json")
		return
	}
	err := s.Store.AckDeviceCommand(r.Context(), deviceID, commandID, req.OK, req.Error, req.Result)
	if errors.Is(err, db.ErrDeviceCommandNotFound) {
		writeErr(w, http.StatusNotFound, "command_not_found", "command not found")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "device_command", "command could not be acknowledged")
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}
