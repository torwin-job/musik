package api

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/torwin-job/musik/player/internal/db"
)

func (s *Server) mcpEndpoint() string {
	if s.Cfg.PublicBaseURL != "" {
		return strings.TrimRight(s.Cfg.PublicBaseURL, "/") + "/mcp"
	}
	return "/mcp"
}

// mcpTokenOwner resolves whose tokens the browser session manages. In
// multi-user mode only a real browser session (not a device token) may issue
// tokens; single-user mode uses the installation profile without a user row.
func (s *Server) mcpTokenOwner(w http.ResponseWriter, r *http.Request) (userID, profileID string, ok bool) {
	if s.Cfg.MultiUser {
		p := caller(r)
		if p == nil || p.DeviceToken || p.UserID == "" || p.Profile.ID == "" {
			writeErr(w, http.StatusForbidden, "session_required", "manage MCP tokens from the browser account settings")
			return "", "", false
		}
		return p.UserID, p.Profile.ID, true
	}
	if s.Store.ProfileID == "" {
		writeErr(w, http.StatusConflict, "no_profile", "installation profile is unavailable")
		return "", "", false
	}
	return "", s.Store.ProfileID, true
}

func (s *Server) handleMCPTokensList(w http.ResponseWriter, r *http.Request) {
	userID, profileID, ok := s.mcpTokenOwner(w, r)
	if !ok {
		return
	}
	tokens, err := s.Store.ListMCPTokens(r.Context(), userID, profileID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "mcp_tokens", "MCP tokens unavailable")
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, map[string]any{
		"tokens": tokens, "endpoint": s.mcpEndpoint(), "scopes": db.AllMCPScopes,
	})
}

func (s *Server) handleMCPTokenCreate(w http.ResponseWriter, r *http.Request) {
	userID, profileID, ok := s.mcpTokenOwner(w, r)
	if !ok {
		return
	}
	var req struct {
		Name          string   `json:"name"`
		Scopes        []string `json:"scopes"`
		ExpiresInDays *int     `json:"expires_in_days"`
	}
	if decodeSmall(w, r, &req) != nil {
		writeErr(w, http.StatusBadRequest, "bad_json", "bad json")
		return
	}
	days := 90
	if req.ExpiresInDays != nil {
		days = *req.ExpiresInDays
	}
	if days < 1 || days > 365 {
		writeErr(w, http.StatusBadRequest, "mcp_token_expiry", "expires_in_days must be between 1 and 365")
		return
	}
	token, secret, err := s.Store.CreateMCPToken(
		r.Context(), userID, profileID, req.Name, req.Scopes,
		time.Now().UTC().Add(time.Duration(days)*24*time.Hour),
	)
	if errors.Is(err, db.ErrMCPTokenName) {
		writeErr(w, http.StatusBadRequest, "mcp_token_name", "token name must contain 1 to 128 characters")
		return
	}
	if errors.Is(err, db.ErrMCPTokenScopes) {
		writeErr(w, http.StatusBadRequest, "mcp_token_scopes", "scopes must be read, control, edit or plugins")
		return
	}
	if errors.Is(err, db.ErrProfileNotFound) {
		writeErr(w, http.StatusNotFound, "profile_not_found", "profile not found")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "mcp_token", "MCP token could not be created")
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, map[string]any{"token": token, "secret": secret, "endpoint": s.mcpEndpoint()})
}

func (s *Server) handleMCPTokenRevoke(w http.ResponseWriter, r *http.Request) {
	userID, profileID, ok := s.mcpTokenOwner(w, r)
	if !ok {
		return
	}
	err := s.Store.RevokeMCPToken(r.Context(), userID, profileID, r.PathValue("id"))
	if errors.Is(err, db.ErrMCPTokenNotFound) {
		writeErr(w, http.StatusNotFound, "mcp_token_not_found", "MCP token not found")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "mcp_token", "MCP token could not be revoked")
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, map[string]any{"ok": true})
}
