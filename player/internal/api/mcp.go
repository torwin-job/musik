package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/torwin-job/musik/player/internal/db"
)

type mcpAuthKey struct{}

func mcpAuthFrom(ctx context.Context) (db.MCPAuth, bool) {
	auth, ok := ctx.Value(mcpAuthKey{}).(db.MCPAuth)
	return auth, ok
}

// mcpAuthGate authenticates /mcp with a user-issued MCP token. It deliberately
// ignores browser cookies and device/API tokens: MCP is a separate credential.
func (s *Server) mcpAuthGate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		secret := ""
		h := r.Header.Get("Authorization")
		if strings.HasPrefix(h, "Bearer ") {
			secret = strings.TrimSpace(strings.TrimPrefix(h, "Bearer "))
		}
		auth, err := s.Store.AuthenticateMCPToken(r.Context(), secret)
		if err == nil && s.Cfg.MultiUser && auth.UserID == "" {
			err = db.ErrMCPTokenInvalid
		}
		if err == nil && !s.Cfg.MultiUser && auth.UserID != "" {
			err = db.ErrMCPTokenInvalid
		}
		if err == nil && !s.Cfg.MultiUser && auth.ProfileID != s.Store.ProfileID {
			err = db.ErrMCPTokenInvalid
		}
		if err != nil {
			w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token", error_description="valid MCP token required"`)
			writeErr(w, http.StatusUnauthorized, "auth_required", "valid MCP bearer token required")
			return
		}
		ctx := context.WithValue(r.Context(), mcpAuthKey{}, auth)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func (s *Server) mcpHandler() http.Handler {
	stream := mcp.NewStreamableHTTPHandler(func(r *http.Request) *mcp.Server {
		auth, ok := mcpAuthFrom(r.Context())
		if !ok {
			return nil
		}
		return s.buildMCPServer(auth)
	}, &mcp.StreamableHTTPOptions{
		Stateless:                  true,
		JSONResponse:               true,
		DisableLocalhostProtection: true,
	})
	return s.mcpAuthGate(stream)
}

func (s *Server) buildMCPServer(auth db.MCPAuth) *mcp.Server {
	srv := mcp.NewServer(&mcp.Implementation{
		Name: "musik", Title: "musik", Version: Version,
	}, &mcp.ServerOptions{
		Instructions: "Сервер musik управляет музыкальной библиотекой, рекомендациями, плейлистами и воспроизведением на подключённых устройствах. Перед выбором устройства вызови list_devices; чтобы включить музыку — play с нужным kind. Яндекс Музыка доступна только при включённом плагине и выполненном входе.",
	})
	scopes := map[string]bool{}
	for _, sc := range auth.Scopes {
		scopes[sc] = true
	}
	if scopes[string(db.MCPScopeRead)] {
		s.registerMCPReadTools(srv, auth)
	}
	if scopes[string(db.MCPScopeControl)] {
		s.registerMCPControlTools(srv, auth)
	}
	if scopes[string(db.MCPScopeEdit)] {
		s.registerMCPEditTools(srv, auth)
	}
	if scopes[string(db.MCPScopePlugins)] && auth.Admin {
		s.registerMCPPluginTools(srv, auth)
	}
	return srv
}

type toolErr struct {
	Code    string
	Message string
}

func (e *toolErr) Error() string {
	if e.Code == "" {
		return e.Message
	}
	return e.Code + ": " + e.Message
}

func newToolErr(code, message string) error { return &toolErr{Code: code, Message: message} }

func (s *Server) withMCPProfile(ctx context.Context, auth db.MCPAuth, fn func(*Server) error) error {
	if !s.Cfg.MultiUser {
		if auth.ProfileID != s.Store.ProfileID {
			return newToolErr("profile_unavailable", "MCP-токен привязан к другому профилю")
		}
		return fn(s)
	}
	p, err := s.acquireProfile(auth.ProfileID)
	if err != nil {
		return newToolErr("profile_unavailable", "профиль недоступен")
	}
	defer s.releaseProfile(p)
	return fn(s.bind(p))
}

func addMCPTool[In any](srv *mcp.Server, base *Server, auth db.MCPAuth, scope string, tool *mcp.Tool,
	fn func(ctx context.Context, bound *Server, auth db.MCPAuth, in In) (any, string, error)) {
	mcp.AddTool(srv, tool, func(ctx context.Context, _ *mcp.CallToolRequest, in In) (*mcp.CallToolResult, any, error) {
		allowed := false
		for _, sc := range auth.Scopes {
			if sc == scope {
				allowed = true
				break
			}
		}
		if !allowed {
			return nil, nil, newToolErr("forbidden_scope", "токену не разрешён scope "+scope)
		}
		var data any
		var text string
		err := base.withMCPProfile(ctx, auth, func(bound *Server) error {
			var runErr error
			data, text, runErr = fn(ctx, bound, auth, in)
			return runErr
		})
		if err != nil {
			return nil, nil, err
		}
		return mcpResult(data, text), nil, nil
	})
}

func mcpResult(data any, text string) *mcp.CallToolResult {
	if strings.TrimSpace(text) == "" {
		if raw, err := json.Marshal(data); err == nil {
			text = string(raw)
		} else {
			text = "ok"
		}
	}
	res := &mcp.CallToolResult{
		Content: []mcp.Content{&mcp.TextContent{Text: text}},
	}
	if data != nil {
		if _, ok := data.(map[string]any); ok {
			res.StructuredContent = data
		} else {
			res.StructuredContent = data
		}
	}
	return res
}

// mcpInvoke runs an existing API handler in-process for the token's profile.
// Reusing handlers keeps validation, privacy filtering, session state and
// plugin and job behavior identical to the web/API path.
func (s *Server) mcpInvoke(ctx context.Context, auth db.MCPAuth, method, pattern string,
	params map[string]string, query url.Values, body any) (any, error) {
	route, ok := findAPIRoute(method, pattern)
	if !ok {
		return nil, fmt.Errorf("internal: route %s %s is not registered", method, pattern)
	}
	path := pattern
	for name, value := range params {
		path = strings.ReplaceAll(path, "{"+name+"}", url.PathEscape(value))
	}
	var reader *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req, err := http.NewRequestWithContext(ctx, method, path, reader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if query != nil {
		req.URL.RawQuery = query.Encode()
	}
	for name, value := range params {
		req.SetPathValue(name, value)
	}
	p := &principal{
		UserID:  auth.UserID,
		Profile: db.Profile{ID: auth.ProfileID, Name: auth.ProfileName, IsDefault: auth.IsDefault},
	}
	req = req.WithContext(context.WithValue(req.Context(), principalKey{}, p))
	rec := httptest.NewRecorder()
	route.handler(s, rec, req)
	if rec.Code >= 400 {
		var apiErr struct {
			Error string `json:"error"`
			Code  string `json:"code"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &apiErr)
		if apiErr.Code == "" {
			apiErr.Code = "api_error"
		}
		if apiErr.Error == "" {
			apiErr.Error = http.StatusText(rec.Code)
		}
		return nil, newToolErr(apiErr.Code, apiErr.Error)
	}
	if rec.Body.Len() == 0 {
		return map[string]any{}, nil
	}
	dec := json.NewDecoder(bytes.NewReader(rec.Body.Bytes()))
	dec.UseNumber()
	var out any
	if err := dec.Decode(&out); err != nil {
		return nil, err
	}
	return out, nil
}

func findAPIRoute(method, pattern string) (routeDescriptor, bool) {
	for _, route := range apiRoutes {
		if route.method == method && route.path == pattern {
			return route, true
		}
	}
	return routeDescriptor{}, false
}

func asMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return nil
}

func asList(v any) []any {
	if list, ok := v.([]any); ok {
		return list
	}
	return nil
}

func mapString(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[key].(string); ok {
		return v
	}
	return ""
}

func mapInt64(m map[string]any, key string) int64 {
	if m == nil {
		return 0
	}
	switch v := m[key].(type) {
	case json.Number:
		n, _ := v.Int64()
		return n
	case float64:
		return int64(v)
	case int64:
		return v
	case int:
		return int64(v)
	}
	return 0
}

func extractTrackIDs(v any) []int64 {
	var ids []int64
	appendFrom := func(list any) {
		items, ok := list.([]any)
		if !ok {
			return
		}
		seen := map[int64]bool{}
		for _, item := range items {
			m := asMap(item)
			id := mapInt64(m, "id")
			if id == 0 {
				id = mapInt64(m, "track_id")
			}
			if id == 0 {
				if tr := asMap(m["track"]); tr != nil {
					id = mapInt64(tr, "id")
				}
			}
			if id != 0 && !seen[id] {
				seen[id] = true
				ids = append(ids, id)
			}
		}
	}
	m := asMap(v)
	if m != nil {
		appendFrom(m["tracks"])
		appendFrom(m["ids"])
	}
	return ids
}

func describeTrack(m map[string]any) string {
	if m == nil {
		return "трек"
	}
	title := mapString(m, "title")
	artist := mapString(m, "artist")
	if title == "" {
		title = fmt.Sprintf("#%d", mapInt64(m, "id"))
	}
	if artist != "" {
		return artist + " — " + title
	}
	return title
}

func (s *Server) mcpSelectDevice(ctx context.Context, action string, deviceID string) (db.PlaybackDevice, error) {
	devices, err := s.Store.ListDevices(ctx)
	if err != nil {
		return db.PlaybackDevice{}, err
	}
	hasCap := func(d db.PlaybackDevice, cap string) bool {
		for _, c := range d.Capabilities {
			if c == cap {
				return true
			}
		}
		return false
	}
	if deviceID != "" {
		for _, d := range devices {
			if d.DeviceID != deviceID {
				continue
			}
			if !deviceOnline(d.LastSeenAt) {
				return db.PlaybackDevice{}, newToolErr("device_offline", fmt.Sprintf("устройство «%s» не в сети; открой плеер на устройстве и повтори", d.Name))
			}
			if !d.Controllable || !hasCap(d, action) {
				return db.PlaybackDevice{}, newToolErr("device_not_capable", fmt.Sprintf("устройство «%s» не умеет %s", d.Name, action))
			}
			return d, nil
		}
		names := make([]string, 0, len(devices))
		for _, d := range devices {
			names = append(names, d.Name+" ("+d.DeviceID+")")
		}
		hint := "устройства не зарегистрированы"
		if len(names) > 0 {
			hint = "известные устройства: " + strings.Join(names, ", ")
		}
		return db.PlaybackDevice{}, newToolErr("device_not_found", "устройство не найдено; "+hint)
	}
	var candidates []db.PlaybackDevice
	for _, d := range devices {
		if d.Controllable && deviceOnline(d.LastSeenAt) && hasCap(d, action) {
			candidates = append(candidates, d)
		}
	}
	if len(candidates) == 0 {
		hint := "Открой веб-плеер musik в браузере (он автоматически станет управляемым устройством)."
		if len(devices) > 0 {
			names := make([]string, 0, len(devices))
			for _, d := range devices {
				names = append(names, d.Name)
			}
			hint += " Известные устройства: " + strings.Join(names, ", ") + "."
		}
		return db.PlaybackDevice{}, newToolErr("no_online_device", "нет онлайн-устройств, готовых играть. "+hint)
	}
	if state, ok, err := s.Store.LoadPlaybackState(); err == nil && ok && state.DeviceID != "" {
		for _, d := range candidates {
			if d.DeviceID == state.DeviceID {
				return d, nil
			}
		}
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		ti, _ := time.Parse(time.RFC3339Nano, candidates[i].LastSeenAt)
		tj, _ := time.Parse(time.RFC3339Nano, candidates[j].LastSeenAt)
		return ti.After(tj)
	})
	return candidates[0], nil
}

func (s *Server) enqueueCommandWait(ctx context.Context, deviceID, action string, payload any, waitSeconds int) (map[string]any, error) {
	if waitSeconds < 0 {
		waitSeconds = 0
	}
	if waitSeconds > 15 {
		waitSeconds = 15
	}
	cmd, err := s.Store.EnqueueDeviceCommand(ctx, deviceID, action, payload, db.DeviceCommandDefaultTTL)
	if err != nil {
		return nil, err
	}
	if waitSeconds == 0 {
		return map[string]any{"command_id": cmd.ID, "status": "queued"}, nil
	}
	deadline := time.Now().Add(time.Duration(waitSeconds) * time.Second)
	for {
		cur, err := s.Store.GetDeviceCommand(ctx, deviceID, cmd.ID)
		if err != nil {
			return nil, err
		}
		if cur == nil {
			return nil, newToolErr("command_not_found", "команда потерялась")
		}
		switch cur.Status {
		case "acked":
			out := map[string]any{"command_id": cur.ID, "status": "acked"}
			if len(cur.Result) > 0 {
				var result any
				dec := json.NewDecoder(bytes.NewReader(cur.Result))
				dec.UseNumber()
				if dec.Decode(&result) == nil {
					out["result"] = result
				}
			}
			return out, nil
		case "failed":
			code := strings.TrimSpace(cur.Error)
			if code == "" {
				code = "device_error"
			}
			if code == "autoplay_blocked" {
				return nil, newToolErr("autoplay_blocked", "Браузер не разрешил автозапуск звука. Один раз нажми Play во вкладке плеера musik, затем повтори команду.")
			}
			if idx := strings.IndexByte(code, ':'); idx > 0 {
				return nil, newToolErr(code[:idx], code[idx+1:])
			}
			return nil, newToolErr(code, "устройство не выполнило команду")
		case "expired":
			return nil, newToolErr("command_expired", "команда истекла: устройство не ответило вовремя")
		}
		if !time.Now().Before(deadline) {
			return map[string]any{"command_id": cur.ID, "status": cur.Status}, nil
		}
		timer := time.NewTimer(120 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return map[string]any{"command_id": cur.ID, "status": cur.Status}, nil
		case <-timer.C:
		}
	}
}

func mcpWaitSeconds(v *int, def int) int {
	if v == nil {
		return def
	}
	return *v
}

func boolPtr(v bool) *bool { return &v }

func scopeToolAnnotations(readOnly bool) *mcp.ToolAnnotations {
	return &mcp.ToolAnnotations{
		ReadOnlyHint:    readOnly,
		DestructiveHint: boolPtr(false),
		OpenWorldHint:   boolPtr(false),
	}
}
