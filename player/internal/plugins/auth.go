package plugins

import "strings"

// AuthView is the public account.auth result. The host drops every other field,
// so a plugin cannot return a stored credential through this view.
type AuthView struct {
	Op              string
	Connected       bool
	Account         string
	Detail          string
	Warning         string
	Methods         []string
	UserCode        string
	Handle          string
	VerificationURL string
	Interval        int
	ExpiresIn       int
	Message         string
	Status          string
	Error           string
	OK              bool
}

// ValidAuthSecret reports whether a pasted credential can be sent to the plugin.
func ValidAuthSecret(secret string) bool {
	return validText(secret, maxURLChars)
}

// ValidAuthHandle reports whether a device-flow handle can be sent back.
func ValidAuthHandle(handle string) bool {
	return validText(handle, maxURLChars)
}

func buildAuthRequest(id, op, handle, secret string) ([]byte, error) {
	if !validRequestID(id) {
		return nil, failure(CodeInvalidRequest, "request id is invalid")
	}
	if !validAuthOp(op) {
		return nil, failure(CodeInvalidRequest, "auth op is invalid")
	}
	input := map[string]any{"op": op}
	switch op {
	case AuthOpPoll:
		if !ValidAuthHandle(handle) {
			return nil, failure(CodeInvalidRequest, "auth handle is invalid")
		}
		input["handle"] = handle
	case AuthOpSubmit:
		if !ValidAuthSecret(secret) {
			return nil, failure(CodeInvalidRequest, "auth secret is invalid")
		}
		input["secret"] = secret
	}
	return encodeLine(map[string]any{
		"type":     "request",
		"protocol": ProtocolVersion,
		"id":       id,
		"action":   CapabilityAuth,
		"input":    input,
	})
}

// ParseAuthResult validates an account.auth result for the op the host sent.
func ParseAuthResult(payload map[string]any, op string) (AuthView, error) {
	if payload == nil {
		return AuthView{}, failure(CodeInvalidRequest, "malformed request")
	}
	if payload["type"] != "result" {
		return AuthView{}, failure(CodeInvalidRequest, "message type is invalid")
	}
	if err := requireProtocol(payload["protocol"]); err != nil {
		return AuthView{}, err
	}
	id, ok := stringField(payload, "id")
	if !ok || !validRequestID(id) {
		return AuthView{}, failure(CodeInvalidRequest, "request id is invalid")
	}
	body, ok := payload["result"].(map[string]any)
	if !ok {
		return AuthView{}, failure(CodeInvalidRequest, "result is invalid")
	}
	got, ok := stringField(body, "op")
	if !ok || got != op || !validAuthOp(op) {
		return AuthView{}, failure(CodeInvalidRequest, "auth result is invalid")
	}
	view := AuthView{Op: op}
	var err error
	switch op {
	case AuthOpStatus:
		err = parseAuthStatus(&view, body)
	case AuthOpStart:
		err = parseAuthStart(&view, body)
	case AuthOpPoll:
		err = parseAuthPoll(&view, body)
	case AuthOpSubmit, AuthOpLogout:
		err = parseAuthAck(&view, body)
	default:
		err = failure(CodeInvalidRequest, "auth result is invalid")
	}
	if err != nil {
		return AuthView{}, err
	}
	return view, nil
}

func parseAuthStatus(view *AuthView, body map[string]any) error {
	connected, ok := body["connected"].(bool)
	if !ok {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	view.Connected = connected
	account, ok := optionalText(body, "account", maxItemText)
	if !ok {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	detail, ok := optionalText(body, "detail", maxProgressMessage)
	if !ok {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	warning, ok := optionalText(body, "warning", maxErrorMessage)
	if !ok {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	methods, ok := authMethods(body["methods"])
	if !ok {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	view.Account = account
	view.Detail = detail
	view.Warning = warning
	view.Methods = methods
	return nil
}

func parseAuthStart(view *AuthView, body map[string]any) error {
	userCode, ok := stringField(body, "user_code")
	if !ok || !validText(userCode, maxAuthCodeChars) {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	handle, ok := stringField(body, "handle")
	if !ok || !ValidAuthHandle(handle) {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	verification, ok := stringField(body, "verification_url")
	if !ok || !validVerificationURL(verification) {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	interval, ok := wholeNumber(body["interval"], 1, maxAuthInterval)
	if !ok {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	expires, ok := wholeNumber(body["expires_in"], 1, maxAuthExpires)
	if !ok {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	message, ok := optionalText(body, "message", maxProgressMessage)
	if !ok {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	view.UserCode = userCode
	view.Handle = handle
	view.VerificationURL = verification
	view.Interval = interval
	view.ExpiresIn = expires
	view.Message = message
	return nil
}

func parseAuthPoll(view *AuthView, body map[string]any) error {
	status, ok := stringField(body, "status")
	if !ok || !validAuthStatus(status) {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	message, ok := optionalText(body, "error", maxErrorMessage)
	if !ok {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	view.Status = status
	view.Error = message
	return nil
}

func parseAuthAck(view *AuthView, body map[string]any) error {
	ok, isBool := body["ok"].(bool)
	if !isBool || !ok {
		return failure(CodeInvalidRequest, "auth result is invalid")
	}
	view.OK = true
	return nil
}

func authMethods(raw any) ([]string, bool) {
	if raw == nil {
		return []string{}, true
	}
	items, ok := raw.([]any)
	if !ok || len(items) > 2 {
		return nil, false
	}
	out := make([]string, 0, len(items))
	seen := map[string]struct{}{}
	for _, item := range items {
		name, ok := item.(string)
		if !ok || (name != AuthMethodDevice && name != AuthMethodSecret) {
			return nil, false
		}
		if _, dup := seen[name]; dup {
			return nil, false
		}
		seen[name] = struct{}{}
		out = append(out, name)
	}
	return out, true
}

func validAuthOp(op string) bool {
	switch op {
	case AuthOpStatus, AuthOpStart, AuthOpPoll, AuthOpSubmit, AuthOpLogout:
		return true
	default:
		return false
	}
}

func validAuthStatus(status string) bool {
	switch status {
	case AuthStatusPending, AuthStatusAuthorized, AuthStatusError:
		return true
	default:
		return false
	}
}

func validVerificationURL(value string) bool {
	return validText(value, maxURLChars) && httpsURLPattern.MatchString(value)
}

func authLeaks(view AuthView, secret, handle string) bool {
	fields := []string{
		view.Account, view.Detail, view.Warning, view.UserCode,
		view.VerificationURL, view.Message, view.Error, view.Status,
	}
	if view.Op != AuthOpStart {
		fields = append(fields, view.Handle)
	}
	for _, field := range fields {
		if containsSecret(field, secret) || containsSecret(field, handle) {
			return true
		}
	}
	return containsSecret(view.Handle, secret)
}

func containsSecret(text, secret string) bool {
	return secret != "" && text != "" && strings.Contains(text, secret)
}
