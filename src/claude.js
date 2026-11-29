import { spawn } from 'node:child_process'
import { query } from '@anthropic-ai/claude-agent-sdk'

const DEFAULT_CLI_TIMEOUT_MS = 30000
const STDERR_TAIL_MAX = 2000

// Errors returned by Claude Code when `--resume` points at a conversation that
// no longer exists or cannot be loaded. Clearing the stored id lets the next
// message start cleanly instead of repeating the same failure forever.
const BROKEN_RESUME_RE = /no conversation found|session.*not found|invalid session|cannot resume|could not resume|unknown session/i

export function cleanEnv(baseEnv = process.env) {
  const next = { ...baseEnv }
  // Force Claude Code to use the host's authenticated subscription (BYOS)
  // rather than accidentally billing a paid API key present in the shell.
  delete next.ANTHROPIC_API_KEY
  return next
}

export function isBrokenResumeError(message) {
  return BROKEN_RESUME_RE.test(String(message ?? ''))
}

export function execCli(bin, args, { cwd, timeoutMs = DEFAULT_CLI_TIMEOUT_MS, signal, input = null } = {}) {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let finalizado = false
    const child = spawn(bin, args, { cwd, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: true })
    if (input != null) {
      child.stdin.on('error', () => {})
      child.stdin.end(String(input))
    }

    const matar = () => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
    const encerrar = (r) => {
      if (finalizado) return
      finalizado = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', aoAbortar)
      resolve(r)
    }
    const timer = timeoutMs ? setTimeout(() => { matar(); encerrar({ code: null, stdout: out, stderr: err, timedOut: true }) }, timeoutMs) : null
    const aoAbortar = () => { matar(); encerrar({ code: null, stdout: out, stderr: err, aborted: true }) }
    signal?.addEventListener('abort', aoAbortar, { once: true })

    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => encerrar({ code: null, stdout: out, stderr: e.message }))
    child.on('close', (code) => encerrar({ code, stdout: out, stderr: err }))
  })
}

function extractAssistantText(msg) {
  const blocks = msg?.message?.content
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
}

function appendStderr(current, chunk) {
  const combined = current + String(chunk ?? '')
  return combined.length > STDERR_TAIL_MAX ? combined.slice(-STDERR_TAIL_MAX) : combined
}

function makeAbortControl({ signal, timeoutMs }) {
  const controller = new AbortController()
  let timedOut = false
  let aborted = Boolean(signal?.aborted)

  const onExternalAbort = () => {
    aborted = true
    controller.abort()
  }
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  const timer = timeoutMs
    ? setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    : null

  return {
    controller,
    isTimedOut: () => timedOut,
    isAborted: () => aborted,
    cleanup() {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onExternalAbort)
    },
  }
}

export function createClaude({
  sdkQuery = query,
  now = () => Date.now(),
  env = process.env,
} = {}) {
  async function run({
    bin = 'claude',
    name = null,
    cwd,
    prompt,
    sessionId = null,
    slowNoticeMs = 8000,
    heartbeatMs = null,
    timeoutMs = null,
    appendSystemPrompt = null,
    model = null,
    strictMcpConfig = true,
    onSlow,
    onNotice,
    onDispatch,
    signal,
  } = {}) {
    void onNotice
    const startedAt = now()
    let finished = false
    let heartbeat = null
    const notifySlow = () => { if (!finished) onSlow?.(now() - startedAt) }
    const slowTimer = slowNoticeMs
      ? setTimeout(() => {
        notifySlow()
        if (heartbeatMs && !finished) heartbeat = setInterval(notifySlow, heartbeatMs)
      }, slowNoticeMs)
      : null

    const abortControl = makeAbortControl({ signal, timeoutMs })
    let currentSessionId = sessionId ?? null
    let dispatchedSessionId = null
    let stderrTail = ''
    let lastAssistantText = ''
    let resultMsg = null
    let stream = null

    try {
      if (abortControl.isAborted()) {
        return { ok: false, text: '', sessionId: currentSessionId, error: 'Interrompido.' }
      }

      const options = {
        cwd,
        env: cleanEnv(env),
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        abortController: abortControl.controller,
        stderr: (chunk) => { stderrTail = appendStderr(stderrTail, chunk) },
      }
      if (bin && bin !== 'claude') options.pathToClaudeCodeExecutable = bin
      if (model) options.model = model
      if (strictMcpConfig) options.strictMcpConfig = true
      if (sessionId) options.resume = sessionId
      else if (name) options.title = name
      if (appendSystemPrompt) {
        options.systemPrompt = {
          type: 'preset',
          preset: 'claude_code',
          append: appendSystemPrompt,
          snapshot: true,
        }
      }

      stream = sdkQuery({ prompt, options })

      for await (const msg of stream) {
        if (msg?.session_id && msg.session_id !== dispatchedSessionId) {
          currentSessionId = msg.session_id
          dispatchedSessionId = msg.session_id
          onDispatch?.({ sessionId: currentSessionId })
        }
        if (msg?.type === 'assistant') {
          const text = extractAssistantText(msg)
          if (text) lastAssistantText = text
        }
        if (msg?.type === 'result') {
          resultMsg = msg
          break
        }
      }

      if (abortControl.isTimedOut()) {
        return {
          ok: false,
          text: '',
          sessionId: currentSessionId,
          error: `Passei do tempo limite (${Math.round(timeoutMs / 1000)}s) e cancelei.`,
        }
      }
      if (abortControl.isAborted()) {
        return { ok: false, text: '', sessionId: currentSessionId, error: 'Interrompido.' }
      }

      if (resultMsg) {
        if (resultMsg.subtype === 'success' && !resultMsg.is_error) {
          const text = typeof resultMsg.result === 'string' && resultMsg.result.trim()
            ? resultMsg.result
            : lastAssistantText
          if (!text.trim()) {
            return {
              ok: false,
              text: '',
              sessionId: currentSessionId,
              error: `${name ?? 'claude'} recebeu, mas terminou sem responder em texto`,
            }
          }
          return { ok: true, text, sessionId: currentSessionId, error: null }
        }

        const detail = [
          Array.isArray(resultMsg.errors) ? resultMsg.errors.filter(Boolean).join('; ') : null,
          typeof resultMsg.result === 'string' ? resultMsg.result : null,
          stderrTail.trim(),
          resultMsg.subtype,
        ].find((v) => typeof v === 'string' && v.trim()) || 'o claude falhou sem descrição'
        const sessionBroken = Boolean(sessionId && isBrokenResumeError(detail))
        return {
          ok: false,
          text: '',
          sessionId: currentSessionId,
          ...(sessionBroken ? { sessionBroken: true } : {}),
          error: detail.trim().slice(0, 400),
        }
      }

      if (lastAssistantText.trim()) {
        return { ok: true, text: lastAssistantText, sessionId: currentSessionId, error: null }
      }
      return {
        ok: false,
        text: '',
        sessionId: currentSessionId,
        error: stderrTail.trim().slice(0, 400) || `${name ?? 'claude'} terminou sem responder em texto`,
      }
    } catch (err) {
      if (abortControl.isTimedOut()) {
        return {
          ok: false,
          text: '',
          sessionId: currentSessionId,
          error: `Passei do tempo limite (${Math.round(timeoutMs / 1000)}s) e cancelei.`,
        }
      }
      if (abortControl.isAborted()) {
        return { ok: false, text: '', sessionId: currentSessionId, error: 'Interrompido.' }
      }
      const detail = stderrTail.trim() || err?.message || String(err)
      const sessionBroken = Boolean(sessionId && isBrokenResumeError(detail))
      return {
        ok: false,
        text: '',
        sessionId: currentSessionId,
        ...(sessionBroken ? { sessionBroken: true } : {}),
        error: detail.slice(0, 400),
      }
    } finally {
      finished = true
      if (slowTimer) clearTimeout(slowTimer)
      if (heartbeat) clearInterval(heartbeat)
      abortControl.cleanup()
      try {
        stream?.close?.()
      } catch {}
    }
  }

  async function oneShot({
    bin = 'claude',
    cwd,
    prompt,
    model = null,
    timeoutMs = null,
    signal,
    tools = [],
    disallowedTools = [],
    settingSources = [],
    strictMcpConfig = true,
    maxTurns = 1,
    permissionMode = 'dontAsk',
    hooks = null,
    outputFormat = null,
  } = {}) {
    const abortControl = makeAbortControl({ signal, timeoutMs })
    let stderrTail = ''
    let lastAssistantText = ''
    let resultMsg = null
    let stream = null

    try {
      if (abortControl.isAborted()) {
        return { ok: false, text: '', structuredOutput: null, error: 'Interrompido.', timedOut: false, aborted: true }
      }

      const options = {
        cwd,
        env: cleanEnv(env),
        tools,
        settingSources,
        strictMcpConfig,
        persistSession: false,
        permissionMode,
        abortController: abortControl.controller,
        stderr: (chunk) => { stderrTail = appendStderr(stderrTail, chunk) },
      }
      if (bin && bin !== 'claude') options.pathToClaudeCodeExecutable = bin
      if (model) options.model = model
      if (disallowedTools?.length) options.disallowedTools = disallowedTools
      if (typeof maxTurns === 'number') options.maxTurns = maxTurns
      if (hooks) options.hooks = hooks
      if (outputFormat) options.outputFormat = outputFormat

      stream = sdkQuery({ prompt, options })

      for await (const msg of stream) {
        if (msg?.type === 'assistant') {
          const text = extractAssistantText(msg)
          if (text) lastAssistantText = text
        }
        if (msg?.type === 'result') {
          resultMsg = msg
          break
        }
      }

      if (abortControl.isTimedOut()) {
        return { ok: false, text: '', structuredOutput: null, error: 'tempo esgotado', timedOut: true, aborted: false }
      }
      if (abortControl.isAborted()) {
        return { ok: false, text: '', structuredOutput: null, error: 'Interrompido.', timedOut: false, aborted: true }
      }

      if (resultMsg) {
        if (resultMsg.subtype === 'success' && !resultMsg.is_error) {
          const text = typeof resultMsg.result === 'string' && resultMsg.result.trim()
            ? resultMsg.result
            : lastAssistantText
          return {
            ok: true,
            text,
            structuredOutput: resultMsg.structured_output ?? null,
            error: null,
            timedOut: false,
            aborted: false,
          }
        }
        const detail = [
          Array.isArray(resultMsg.errors) ? resultMsg.errors.filter(Boolean).join('; ') : null,
          typeof resultMsg.result === 'string' ? resultMsg.result : null,
          stderrTail.trim(),
          resultMsg.subtype,
        ].find((v) => typeof v === 'string' && v.trim()) || 'o claude falhou sem descrição'
        return { ok: false, text: '', structuredOutput: null, error: detail.trim().slice(0, 400), timedOut: false, aborted: false }
      }

      if (lastAssistantText.trim()) {
        return { ok: true, text: lastAssistantText, structuredOutput: null, error: null, timedOut: false, aborted: false }
      }
      return {
        ok: false,
        text: '',
        structuredOutput: null,
        error: stderrTail.trim().slice(0, 400) || 'claude terminou sem responder',
        timedOut: false,
        aborted: false,
      }
    } catch (err) {
      if (abortControl.isTimedOut()) {
        return { ok: false, text: '', structuredOutput: null, error: 'tempo esgotado', timedOut: true, aborted: false }
      }
      if (abortControl.isAborted()) {
        return { ok: false, text: '', structuredOutput: null, error: 'Interrompido.', timedOut: false, aborted: true }
      }
      const detail = stderrTail.trim() || err?.message || String(err)
      return { ok: false, text: '', structuredOutput: null, error: detail.slice(0, 400), timedOut: false, aborted: false }
    } finally {
      abortControl.cleanup()
      try {
        stream?.close?.()
      } catch {}
    }
  }

  return { run, oneShot }
}

const claudePadrao = createClaude()

export function runClaude(opts) {
  return claudePadrao.run(opts)
}

export function oneShotClaude(opts) {
  return claudePadrao.oneShot(opts)
}
