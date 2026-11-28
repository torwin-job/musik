package plugins

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"sync"
)

// AuthJob is one account.auth task. Handle and Secret stay on stdin.
type AuthJob struct {
	ID     string
	Op     string
	Handle string
	Secret string
}

// Auth runs plugin once for an account.auth task.
// Cancelling ctx sends SIGTERM. The run also stops after AuthTimeout.
func (r *Runner) Auth(ctx context.Context, plugin Plugin, job AuthJob) (AuthView, error) {
	if err := ctx.Err(); err != nil {
		return AuthView{}, cancelled(plugin.ID, job.ID, err)
	}
	if !hasCapability(plugin, CapabilityAuth) {
		return AuthView{}, &Failure{
			Code: CodeUnsupportedAction, Message: "unsupported action",
			PluginID: plugin.ID, JobID: job.ID, ExitCode: -1,
		}
	}
	if !validPluginID(plugin.ID) {
		return AuthView{}, tag(failure(CodeInvalidRequest, "plugin id is invalid"), plugin.ID, job.ID)
	}
	line, err := buildAuthRequest(job.ID, job.Op, job.Handle, job.Secret)
	if err != nil {
		return AuthView{}, tag(err, plugin.ID, job.ID)
	}
	if err := checkExecutable(plugin.Executable); err != nil {
		return AuthView{}, tag(err, plugin.ID, job.ID)
	}

	runCtx, stop := context.WithTimeout(ctx, r.limits.AuthTimeout)
	defer stop()
	if err := r.acquire(runCtx); err != nil {
		return AuthView{}, signalFailure(plugin.ID, job.ID, err)
	}
	defer r.release()

	secret := job.Secret
	if secret == "" {
		secret = job.Handle
	}
	proc, err := startProcess(plugin.Executable, argRun, secret, r.limits.KillGrace)
	if err != nil {
		return AuthView{}, tag(failure(CodeInternal, "executable failed"), plugin.ID, job.ID)
	}
	if _, err := proc.stdin.Write(line); err != nil {
		_ = proc.stdin.Close()
		_, _, _ = r.wait(runCtx, proc, secret, func(reader io.Reader, _ func(error)) {
			_, _ = io.Copy(io.Discard, reader)
		})
		return AuthView{}, &Failure{
			Code: CodeInternal, Message: "executable failed",
			PluginID: plugin.ID, JobID: job.ID, ExitCode: -1,
		}
	}
	_ = proc.stdin.Close()

	collected := &authOutcome{}
	stderr, exit, cause := r.wait(runCtx, proc, secret, func(reader io.Reader, abort func(error)) {
		readAuthStdout(reader, job, runCtx, collected, abort)
	})
	stderr = Redact(stderr, job.Handle)
	stderr = Redact(stderr, job.Secret)
	return interpretAuth(plugin, job, collected, stderr, exit, cause)
}

type authOutcome struct {
	mu       sync.Mutex
	result   *AuthView
	plugin   *ErrorMessage
	proto    bool
	terminal bool
}

func (o *authOutcome) setProto() {
	o.mu.Lock()
	o.proto = true
	o.mu.Unlock()
}

func (o *authOutcome) setResult(result AuthView) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.terminal {
		o.proto = true
		return false
	}
	o.terminal = true
	o.result = &result
	return true
}

func (o *authOutcome) setPlugin(message ErrorMessage) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.terminal {
		o.proto = true
		return false
	}
	o.terminal = true
	o.plugin = &message
	return true
}

func (o *authOutcome) snapshot() (result *AuthView, plugin *ErrorMessage, proto bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.result, o.plugin, o.proto
}

func (o *authOutcome) terminalLocked() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.terminal
}

func interpretAuth(plugin Plugin, job AuthJob, collected *authOutcome, stderr string, exit int, cause error) (AuthView, error) {
	result, pluginMsg, proto := collected.snapshot()
	fail := func(code, message string, cause error) *Failure {
		message = Redact(Redact(message, job.Secret), job.Handle)
		return &Failure{
			Code: code, Message: message, PluginID: plugin.ID, JobID: job.ID,
			ExitCode: exit, Stderr: stderr, cause: cause,
		}
	}
	if errors.Is(cause, errProtocolStop) || (cause == nil && proto) {
		return AuthView{}, fail(CodeInternal, "plugin protocol is invalid", nil)
	}
	if errors.Is(cause, context.DeadlineExceeded) {
		return AuthView{}, fail(CodeInternal, "plugin timed out", cause)
	}
	if errors.Is(cause, context.Canceled) {
		if pluginMsg != nil && exit == 1 && !proto {
			return AuthView{}, fail(pluginMsg.Code, pluginMsg.Message, cause)
		}
		return AuthView{}, fail(CodeCancelled, "plugin cancelled", cause)
	}
	if proto || exit == 2 {
		if exit == 2 {
			return AuthView{}, fail(CodeInternal, "plugin configuration is unusable", nil)
		}
		return AuthView{}, fail(CodeInternal, "plugin protocol is invalid", nil)
	}
	if result != nil && pluginMsg != nil {
		return AuthView{}, fail(CodeInternal, "plugin protocol is invalid", nil)
	}
	if result != nil {
		if exit != 0 || authLeaks(*result, job.Secret, job.Handle) {
			return AuthView{}, fail(CodeInternal, "plugin protocol is invalid", nil)
		}
		return *result, nil
	}
	if pluginMsg != nil {
		if exit != 1 {
			return AuthView{}, fail(CodeInternal, "plugin exit status does not match its response", nil)
		}
		return AuthView{}, fail(pluginMsg.Code, pluginMsg.Message, nil)
	}
	return AuthView{}, fail(CodeInternal, "plugin exited without a result", nil)
}

func readAuthStdout(r io.Reader, job AuthJob, parent context.Context, out *authOutcome, abort func(error)) {
	reader := bufio.NewReaderSize(r, 32<<10)
	for {
		if parent.Err() != nil {
			return
		}
		line, err := readLine(reader, maxLineBytes)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return
			}
			if parent.Err() == nil {
				out.setProto()
				abort(errProtocolStop)
			}
			return
		}
		if len(bytes.TrimSpace(line)) == 0 {
			out.setProto()
			abort(errProtocolStop)
			return
		}
		payload, err := decodeObject(line)
		if err != nil {
			out.setProto()
			abort(errProtocolStop)
			return
		}
		switch payload["type"] {
		case "progress":
			if out.terminalLocked() {
				out.setProto()
				abort(errProtocolStop)
				return
			}
			progress, err := ParseProgress(payload)
			if err != nil || progress.ID != job.ID {
				out.setProto()
				abort(errProtocolStop)
				return
			}
		case "result":
			result, err := ParseAuthResult(payload, job.Op)
			id, _ := payload["id"].(string)
			if err != nil || result.Op != job.Op || id != job.ID {
				out.setProto()
				abort(errProtocolStop)
				return
			}
			if !out.setResult(result) {
				abort(errProtocolStop)
				return
			}
		case "error":
			message, err := ParseError(payload)
			if err != nil || message.ID != job.ID {
				out.setProto()
				abort(errProtocolStop)
				return
			}
			message.Message = Redact(Redact(message.Message, job.Secret), job.Handle)
			if !out.setPlugin(message) {
				abort(errProtocolStop)
				return
			}
		default:
			out.setProto()
			abort(errProtocolStop)
			return
		}
	}
}
