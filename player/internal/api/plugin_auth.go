package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/torwin-job/musik/player/internal/app"
	"github.com/torwin-job/musik/player/internal/plugins"
)

func (s *Server) handlePluginAuthStatus(w http.ResponseWriter, r *http.Request) {
	host, ok := s.pluginHost(w)
	if !ok {
		return
	}
	view, err := host.AuthStatus(r.Context(), r.PathValue("id"))
	if err != nil {
		writePluginAuthErr(w, r, err)
		return
	}
	writeAuthView(w, view)
}

func (s *Server) handlePluginAuthStart(w http.ResponseWriter, r *http.Request) {
	host, ok := s.pluginHost(w)
	if !ok {
		return
	}
	view, err := host.AuthStart(r.Context(), r.PathValue("id"))
	if err != nil {
		writePluginAuthErr(w, r, err)
		return
	}
	writeAuthView(w, view)
}

func (s *Server) handlePluginAuthPoll(w http.ResponseWriter, r *http.Request) {
	host, ok := s.pluginHost(w)
	if !ok {
		return
	}
	var body struct {
		Handle string `json:"handle"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", "handle is invalid")
		return
	}
	view, err := host.AuthPoll(r.Context(), r.PathValue("id"), body.Handle)
	if err != nil {
		writePluginAuthErr(w, r, err)
		return
	}
	writeAuthView(w, view)
}

func (s *Server) handlePluginAuthSecret(w http.ResponseWriter, r *http.Request) {
	host, ok := s.pluginHost(w)
	if !ok {
		return
	}
	var body struct {
		Secret string `json:"secret"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", "secret is invalid")
		return
	}
	view, err := host.AuthSubmit(r.Context(), r.PathValue("id"), body.Secret)
	if err != nil {
		writePluginAuthErr(w, r, err)
		return
	}
	writeAuthView(w, view)
}

func (s *Server) handlePluginAuthLogout(w http.ResponseWriter, r *http.Request) {
	host, ok := s.pluginHost(w)
	if !ok {
		return
	}
	view, err := host.AuthLogout(r.Context(), r.PathValue("id"))
	if err != nil {
		writePluginAuthErr(w, r, err)
		return
	}
	writeAuthView(w, view)
}

func writeAuthView(w http.ResponseWriter, view plugins.AuthView) {
	switch view.Op {
	case plugins.AuthOpStatus:
		methods := view.Methods
		if methods == nil {
			methods = []string{}
		}
		body := map[string]any{"connected": view.Connected, "methods": methods}
		if view.Account != "" {
			body["account"] = view.Account
		}
		if view.Detail != "" {
			body["detail"] = view.Detail
		}
		if view.Warning != "" {
			body["warning"] = view.Warning
		}
		writeJSON(w, body)
	case plugins.AuthOpStart:
		body := map[string]any{
			"user_code":        view.UserCode,
			"handle":           view.Handle,
			"verification_url": view.VerificationURL,
			"interval":         view.Interval,
			"expires_in":       view.ExpiresIn,
		}
		if view.Message != "" {
			body["message"] = view.Message
		}
		writeJSON(w, body)
	case plugins.AuthOpPoll:
		body := map[string]any{"status": view.Status}
		if view.Error != "" {
			body["error"] = view.Error
		}
		writeJSON(w, body)
	default:
		writeJSON(w, map[string]any{"ok": true})
	}
}

func writePluginAuthErr(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, context.Canceled) || errors.Is(r.Context().Err(), context.Canceled) {
		return
	}
	switch {
	case errors.Is(err, app.ErrPluginNotFound):
		writeErr(w, http.StatusNotFound, "not_found", "not found")
	case errors.Is(err, app.ErrPluginAuthInvalid):
		writeErr(w, http.StatusBadRequest, "invalid_request", "auth input is invalid")
	case errors.Is(err, context.DeadlineExceeded):
		writeErr(w, http.StatusGatewayTimeout, "plugin_timeout", "auth timed out")
	default:
		writeErr(w, http.StatusBadGateway, "plugin_auth", "auth failed")
	}
}
