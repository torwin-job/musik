package apitest

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func mcpJSONRPC(t *testing.T, server interface {
	Handler() http.Handler
}, token, method string, params any) (map[string]any, int) {
	t.Helper()
	payload, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": method, "params": params,
	})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	server.Handler().ServeHTTP(rec, req)
	var body map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	return body, rec.Code
}

func mcpCallTool(t *testing.T, server interface {
	Handler() http.Handler
}, token, name string, args any) map[string]any {
	t.Helper()
	body, code := mcpJSONRPC(t, server, token, "tools/call", map[string]any{
		"name": name, "arguments": args,
	})
	if code != 200 {
		t.Fatalf("tools/call %s status=%d body=%v", name, code, body)
	}
	if errObj, ok := body["error"]; ok {
		t.Fatalf("tools/call %s protocol error: %v", name, errObj)
	}
	result, _ := body["result"].(map[string]any)
	if result == nil {
		t.Fatalf("tools/call %s missing result: %v", name, body)
	}
	return result
}

func mcpResultText(t *testing.T, result map[string]any) string {
	t.Helper()
	content, _ := result["content"].([]any)
	if len(content) == 0 {
		return ""
	}
	first, _ := content[0].(map[string]any)
	text, _ := first["text"].(string)
	return text
}

func issueMCPToken(t *testing.T, server interface {
	Handler() http.Handler
}, name string, scopes []string) (string, string) {
	t.Helper()
	body := map[string]any{"name": name, "expires_in_days": 30}
	if len(scopes) > 0 {
		body["scopes"] = scopes
	}
	payload, _ := json.Marshal(body)
	req := jsonReq(http.MethodPost, "/api/mcp/tokens", string(payload))
	rec := httptest.NewRecorder()
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("issue MCP token status=%d body=%s", rec.Code, rec.Body.String())
	}
	var out struct {
		Token  map[string]any `json:"token"`
		Secret string         `json:"secret"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.Secret == "" || !strings.HasPrefix(out.Secret, "musik_mcp_") {
		t.Fatalf("issued secret=%q", out.Secret)
	}
	id, _ := out.Token["id"].(string)
	return id, out.Secret
}

func TestMCPTokenLifecycleAndAuth(t *testing.T) {
	server := openTestServer(t)

	// /mcp requires a user-issued MCP token, never an anonymous request or
	// the regular API bearer.
	if body, code := mcpJSONRPC(t, server, "", "initialize", map[string]any{
		"protocolVersion": "2025-11-25", "capabilities": map[string]any{},
		"clientInfo": map[string]any{"name": "test", "version": "1"},
	}); code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated initialize status=%d body=%v", code, body)
	}

	tokenID, secret := issueMCPToken(t, server, "Agent", []string{"read"})

	// Listing returns metadata without the secret.
	rec := serve(server, jsonReq(http.MethodGet, "/api/mcp/tokens", ""))
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), secret) {
		t.Fatalf("list status=%d body=%s", rec.Code, rec.Body.String())
	}

	// initialize + tools/list are scoped to the issued token.
	initBody, code := mcpJSONRPC(t, server, secret, "initialize", map[string]any{
		"protocolVersion": "2025-11-25", "capabilities": map[string]any{},
		"clientInfo": map[string]any{"name": "test", "version": "1"},
	})
	if code != http.StatusOK {
		t.Fatalf("initialize status=%d body=%v", code, initBody)
	}
	initResult, _ := initBody["result"].(map[string]any)
	if info, _ := initResult["serverInfo"].(map[string]any); info["name"] != "musik" {
		t.Fatalf("serverInfo=%v", initResult)
	}

	listBody, code := mcpJSONRPC(t, server, secret, "tools/list", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("tools/list status=%d body=%v", code, listBody)
	}
	listResult, _ := listBody["result"].(map[string]any)
	tools, _ := listResult["tools"].([]any)
	names := map[string]bool{}
	for _, raw := range tools {
		tool, _ := raw.(map[string]any)
		if name, _ := tool["name"].(string); name != "" {
			names[name] = true
		}
	}
	if !names["library_search"] || !names["list_devices"] {
		t.Fatalf("read tools missing: %v", names)
	}
	if names["play"] || names["pause"] || names["create_playlist"] || names["plugin_search"] {
		t.Fatalf("read-only token got non-read tools: %v", names)
	}

	// Revocation is immediate.
	rec = serve(server, jsonReq(http.MethodDelete, "/api/mcp/tokens/"+tokenID, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("revoke status=%d body=%s", rec.Code, rec.Body.String())
	}
	if _, code := mcpJSONRPC(t, server, secret, "tools/list", map[string]any{}); code != http.StatusUnauthorized {
		t.Fatalf("revoked token status=%d, want 401", code)
	}

	// A control token sees play but not edit tools.
	_, controlSecret := issueMCPToken(t, server, "Controller", []string{"read", "control"})
	listBody, code = mcpJSONRPC(t, server, controlSecret, "tools/list", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("control tools/list status=%d body=%v", code, listBody)
	}
	listResult, _ = listBody["result"].(map[string]any)
	tools, _ = listResult["tools"].([]any)
	names = map[string]bool{}
	for _, raw := range tools {
		tool, _ := raw.(map[string]any)
		names[tool["name"].(string)] = true
	}
	if !names["play"] || !names["pause"] {
		t.Fatalf("control token missing playback tools: %v", names)
	}
	if names["create_playlist"] || names["plugin_search"] {
		t.Fatalf("control token got edit/plugins tools: %v", names)
	}

	// Plugin tools are visible only with the plugins scope. In the single-user
	// test server the owner is admin, so the tools register.
	_, pluginSecret := issueMCPToken(t, server, "Plugins", []string{"read", "plugins"})
	listBody, code = mcpJSONRPC(t, server, pluginSecret, "tools/list", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("plugins tools/list status=%d body=%v", code, listBody)
	}
	listResult, _ = listBody["result"].(map[string]any)
	tools, _ = listResult["tools"].([]any)
	names = map[string]bool{}
	for _, raw := range tools {
		tool, _ := raw.(map[string]any)
		names[tool["name"].(string)] = true
	}
	if !names["plugins_list"] || !names["plugin_search"] || !names["plugin_jobs"] {
		t.Fatalf("plugins token missing plugin tools: %v", names)
	}
	if names["play"] {
		t.Fatalf("plugins-only token got control tool: %v", names)
	}
	_, editSecret := issueMCPToken(t, server, "Editor", []string{"read", "edit"})
	listBody, code = mcpJSONRPC(t, server, editSecret, "tools/list", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("edit tools/list status=%d body=%v", code, listBody)
	}
	listResult, _ = listBody["result"].(map[string]any)
	tools, _ = listResult["tools"].([]any)
	names = map[string]bool{}
	for _, raw := range tools {
		tool, _ := raw.(map[string]any)
		names[tool["name"].(string)] = true
	}
	if !names["create_playlist"] || !names["library_rescan"] {
		t.Fatalf("edit token missing edit/rescan tools: %v", names)
	}
}

func TestMCPSearchAndDevicePlaybackFlow(t *testing.T) {
	server := openTestServer(t)
	_, secret := issueMCPToken(t, server, "Agent", []string{"read", "control", "edit"})

	// Register a controllable browser/device.
	rec := serve(server, jsonReq(http.MethodPost, "/api/devices/register",
		`{"device_id":"browser-1","name":"Test browser","kind":"web","capabilities":["play_session","pause","resume","seek","next","previous","volume"]}`))
	if rec.Code != http.StatusOK {
		t.Fatalf("register status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = serve(server, jsonReq(http.MethodGet, "/api/devices", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("devices status=%d body=%s", rec.Code, rec.Body.String())
	}
	var devices struct {
		Devices []map[string]any `json:"devices"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &devices); err != nil || len(devices.Devices) != 1 {
		t.Fatalf("devices=%+v err=%v", devices, err)
	}
	if devices.Devices[0]["online"] != true {
		t.Fatalf("device not online: %v", devices.Devices[0])
	}

	// library_search finds the seeded track.
	res := mcpCallTool(t, server, secret, "library_search", map[string]any{"query": "artist"})
	if res["isError"] == true {
		t.Fatalf("library_search error: %v", mcpResultText(t, res))
	}
	structured, _ := res["structuredContent"].(map[string]any)
	tracks, _ := structured["tracks"].([]any)
	if len(tracks) == 0 {
		t.Fatalf("library_search empty: %v", structured)
	}

	// play creates a session and queues play_session for the device.
	res = mcpCallTool(t, server, secret, "play", map[string]any{
		"kind": "track", "track_id": 11, "device_id": "browser-1", "wait_seconds": 0,
	})
	if res["isError"] == true {
		t.Fatalf("play error: %v", mcpResultText(t, res))
	}
	structured, _ = res["structuredContent"].(map[string]any)
	sessionID, _ := structured["session_id"].(string)
	if sessionID == "" {
		t.Fatalf("play missing session_id: %v", structured)
	}
	cmdResult, _ := structured["command"].(map[string]any)
	if cmdResult == nil || cmdResult["status"] != "queued" {
		t.Fatalf("play command=%v", structured["command"])
	}

	// The device long-poll receives the queued command and acks it.
	rec = serve(server, jsonReq(http.MethodGet, "/api/devices/browser-1/commands?wait=0", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("poll status=%d body=%s", rec.Code, rec.Body.String())
	}
	var polled struct {
		Commands []map[string]any `json:"commands"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &polled); err != nil || len(polled.Commands) != 1 {
		t.Fatalf("polled=%s err=%v", rec.Body.String(), err)
	}
	cmd := polled.Commands[0]
	if cmd["action"] != "play_session" {
		t.Fatalf("command=%v", cmd)
	}
	payload, _ := cmd["payload"].(map[string]any)
	if payload["session_id"] != sessionID {
		t.Fatalf("command payload=%v, want session %s", payload, sessionID)
	}
	cmdID, _ := cmd["id"].(string)
	rec = serve(server, jsonReq(http.MethodPost, "/api/devices/browser-1/commands/"+cmdID+"/ack",
		`{"ok":true,"result":{"playing":true}}`))
	if rec.Code != http.StatusOK {
		t.Fatalf("ack status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Pause with a waiting device: start the poll first, then invoke MCP.
	pollDone := make(chan []map[string]any, 1)
	go func() {
		req := jsonReq(http.MethodGet, "/api/devices/browser-1/commands?wait=5", "")
		rr := httptest.NewRecorder()
		server.Handler().ServeHTTP(rr, req)
		var got struct {
			Commands []map[string]any `json:"commands"`
		}
		_ = json.Unmarshal(rr.Body.Bytes(), &got)
		pollDone <- got.Commands
	}()
	time.Sleep(150 * time.Millisecond)
	pauseRes := make(chan map[string]any, 1)
	go func() {
		pauseRes <- mcpCallTool(t, server, secret, "pause", map[string]any{
			"device_id": "browser-1", "wait_seconds": 5,
		})
	}()
	select {
	case cmds := <-pollDone:
		if len(cmds) != 1 || cmds[0]["action"] != "pause" {
			t.Fatalf("pause commands=%v", cmds)
		}
		ackReq := jsonReq(http.MethodPost, "/api/devices/browser-1/commands/"+cmds[0]["id"].(string)+"/ack",
			`{"ok":true,"result":{"playing":false}}`)
		ackRec := serve(server, ackReq)
		if ackRec.Code != http.StatusOK {
			t.Fatalf("pause ack status=%d body=%s", ackRec.Code, ackRec.Body.String())
		}
	case <-time.After(4 * time.Second):
		t.Fatal("device did not receive pause command")
	}
	select {
	case pause := <-pauseRes:
		if pause["isError"] == true {
			t.Fatalf("pause error: %v", mcpResultText(t, pause))
		}
		structured, _ = pause["structuredContent"].(map[string]any)
		cmdResult, _ = structured["command"].(map[string]any)
		if cmdResult == nil || cmdResult["status"] != "acked" {
			t.Fatalf("pause result=%v", pause)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("pause tool call did not complete")
	}

	// Playlist creation through MCP uses the same profile-scoped store.
	res = mcpCallTool(t, server, secret, "create_playlist", map[string]any{
		"name": "MCP mix", "source": "manual", "track_ids": []int{11, 22},
	})
	if res["isError"] == true {
		t.Fatalf("create_playlist error: %v", mcpResultText(t, res))
	}
	structured, _ = res["structuredContent"].(map[string]any)
	if structured == nil || int64(structured["id"].(float64)) == 0 {
		t.Fatalf("create_playlist result=%v", structured)
	}
	if tracks, _ := structured["tracks"].([]any); len(tracks) != 2 {
		t.Fatalf("create_playlist tracks=%v", structured["tracks"])
	}
	res = mcpCallTool(t, server, secret, "library_rescan", map[string]any{})
	if res["isError"] == true {
		t.Fatalf("library_rescan error: %v", mcpResultText(t, res))
	}
	structured, _ = res["structuredContent"].(map[string]any)
	jobID, _ := structured["job_id"].(float64)
	id, _ := structured["id"].(float64)
	if structured == nil || (jobID == 0 && id == 0) {
		t.Fatalf("library_rescan result=%v", structured)
	}
	// A second call reuses the pending job instead of stacking duplicates.
	res = mcpCallTool(t, server, secret, "library_rescan", map[string]any{})
	if res["isError"] == true {
		t.Fatalf("second library_rescan error: %v", mcpResultText(t, res))
	}
	again, _ := res["structuredContent"].(map[string]any)
	againID, _ := again["job_id"].(float64)
	if again["existing"] != true || againID != jobID {
		t.Fatalf("second library_rescan result=%v, want existing job %v", again, jobID)
	}

	// Device command payload is exposed as JSON in playback state when the
	// browser writes its own device_id.
	rec = serve(server, jsonReq(http.MethodPut, "/api/playback/state",
		`{"session_id":"`+sessionID+`","track_id":11,"position_sec":10,"playing":true,"client_id":"tab-1","device_id":"browser-1","claim":true}`))
	if rec.Code != http.StatusOK {
		t.Fatalf("playback state put status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = serve(server, jsonReq(http.MethodGet, "/api/playback/state", ""))
	if !strings.Contains(rec.Body.String(), `"device_id":"browser-1"`) {
		t.Fatalf("playback state missing device_id: %s", rec.Body.String())
	}
}
