package static

import (
	"strings"
	"testing"
)

func TestMCPControlsAndCSRFInEveryEdition(t *testing.T) {
	for _, name := range []string{"index.html", "mozgolika.html", "rainedev.html"} {
		t.Run(name, func(t *testing.T) {
			page, err := FS.ReadFile(name)
			if err != nil {
				t.Fatal(err)
			}
			for _, id := range []string{"mcp-box", "mcp-token-form", "mcp-token-list", "mcp-endpoint", "mcp-token-name", "mcp-token-secret"} {
				if n := strings.Count(string(page), `id="`+id+`"`); n != 1 {
					t.Errorf("id %q count %d; want 1", id, n)
				}
			}
			for _, scope := range []string{"read", "control", "edit", "plugins"} {
				if !strings.Contains(string(page), `name="mcp-scope" value="`+scope+`"`) {
					t.Errorf("missing MCP token scope %q", scope)
				}
			}
		})
	}
	app, err := FS.ReadFile("app.js")
	if err != nil {
		t.Fatal(err)
	}
	src := string(app)
	for _, want := range []string{"function persistentDeviceId", "function startDeviceControl", "function refreshMCPTokens"} {
		if !strings.Contains(src, want) {
			t.Errorf("app.js missing %q", want)
		}
	}
	// Multi-user writes from the direct playback-state fetch need CSRF, and
	// remote play must persist the new state before acking the command.
	start := strings.Index(src, "function pushPlaybackState")
	if start < 0 {
		t.Fatal("pushPlaybackState not found")
	}
	end := strings.Index(src[start:], "\n}")
	if end < 0 {
		t.Fatal("pushPlaybackState end not found")
	}
	fn := src[start : start+end]
	if !strings.Contains(fn, "csrfHeaders()") {
		t.Error("pushPlaybackState must send the CSRF header")
	}
	if !strings.Contains(src, "await pushPlaybackState({ playing: true, claim: true })") {
		t.Error("play_session must persist playback state before ack")
	}
}
