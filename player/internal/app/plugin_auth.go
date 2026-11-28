package app

import (
	"context"
	"crypto/rand"
	"encoding/hex"

	"github.com/torwin-job/musik/player/internal/plugins"
)

// AuthStatus asks the plugin whether an account session exists.
func (h *PluginHost) AuthStatus(ctx context.Context, pluginID string) (plugins.AuthView, error) {
	return h.auth(ctx, pluginID, plugins.AuthJob{Op: plugins.AuthOpStatus})
}

// AuthStart begins the plugin's device login. The handle is opaque to the host.
func (h *PluginHost) AuthStart(ctx context.Context, pluginID string) (plugins.AuthView, error) {
	return h.auth(ctx, pluginID, plugins.AuthJob{Op: plugins.AuthOpStart})
}

// AuthPoll continues a device login. handle is not stored.
func (h *PluginHost) AuthPoll(ctx context.Context, pluginID, handle string) (plugins.AuthView, error) {
	if !plugins.ValidAuthHandle(handle) {
		return plugins.AuthView{}, ErrPluginAuthInvalid
	}
	return h.auth(ctx, pluginID, plugins.AuthJob{Op: plugins.AuthOpPoll, Handle: handle})
}

// AuthSubmit gives the plugin a credential to store itself. The host does not write it.
func (h *PluginHost) AuthSubmit(ctx context.Context, pluginID, secret string) (plugins.AuthView, error) {
	if !plugins.ValidAuthSecret(secret) {
		return plugins.AuthView{}, ErrPluginAuthInvalid
	}
	return h.auth(ctx, pluginID, plugins.AuthJob{Op: plugins.AuthOpSubmit, Secret: secret})
}

// AuthLogout asks the plugin to drop its stored session.
func (h *PluginHost) AuthLogout(ctx context.Context, pluginID string) (plugins.AuthView, error) {
	return h.auth(ctx, pluginID, plugins.AuthJob{Op: plugins.AuthOpLogout})
}

func (h *PluginHost) auth(ctx context.Context, pluginID string, job plugins.AuthJob) (plugins.AuthView, error) {
	if err := ctx.Err(); err != nil {
		return plugins.AuthView{}, err
	}
	if h == nil {
		return plugins.AuthView{}, ErrPluginNotFound
	}
	plugin, ok := h.lookup(pluginID)
	if !ok || !canAuth(plugin) {
		return plugins.AuthView{}, ErrPluginNotFound
	}
	id, err := newAuthID()
	if err != nil {
		return plugins.AuthView{}, err
	}
	job.ID = id
	return h.runner.Auth(ctx, plugin, job)
}

func newAuthID() (string, error) {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return "a" + hex.EncodeToString(buf[:]), nil
}
