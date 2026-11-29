import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createClaude, cleanEnv, isBrokenResumeError, execCli } from '../src/claude.js'

function fakeStream(messages, { onClose, delayMs = 0, throwAfter = null, waitForAbort = false } = {}) {
  let closed = false
  return {
    close() {
      closed = true
      onClose?.()
    },
    get closed() { return closed },
    async *[Symbol.asyncIterator]() {
      for (const msg of messages) {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
        yield msg
      }
      if (waitForAbort) {
        await new Promise((resolve) => {
          const timer = setInterval(() => {
            if (closed) { clearInterval(timer); resolve() }
          }, 10)
        })
      }
      if (throwAfter) throw throwAfter
    },
  }
}

function makeClaude(handler, opts = {}) {
  const calls = []
  const claude = createClaude({
    sdkQuery: (req) => {
      calls.push(req)
      return handler(req, calls)
    },
    ...opts,
  })
  return { claude, calls }
}

test('cleanEnv removes ANTHROPIC_API_KEY so the SDK always uses the host subscription', () => {
  const env = cleanEnv({ PATH: '/usr/bin', HOME: '/home/user', ANTHROPIC_API_KEY: 'test-api-key-to-strip' })
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HOME, '/home/user')
  assert.equal('ANTHROPIC_API_KEY' in env, false)
})

test('isBrokenResumeError recognises missing/invalid session errors', () => {
  assert.equal(isBrokenResumeError('No conversation found with session ID: abc'), true)
  assert.equal(isBrokenResumeError('Session xyz not found'), true)
  assert.equal(isBrokenResumeError('rate limit exceeded'), false)
})

test('new session runs with bypassPermissions, strips API key, and returns sessionId + text', async () => {
  const dispatched = []
  const { claude, calls } = makeClaude(
    () => fakeStream([
      { type: 'system', subtype: 'init', session_id: 'sid-new-1' },
      { type: 'assistant', session_id: 'sid-new-1', message: { content: [{ type: 'text', text: 'oi' }] } },
      { type: 'result', subtype: 'success', is_error: false, result: 'pronto', session_id: 'sid-new-1' },
    ]),
    { env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'test-api-key-nope' } },
  )

  const r = await claude.run({
    cwd: '/tmp/proj',
    name: 'api',
    prompt: 'faz isso',
    slowNoticeMs: 5000,
    onDispatch: (d) => dispatched.push(d),
  })

  assert.deepEqual(r, { ok: true, text: 'pronto', sessionId: 'sid-new-1', error: null })
  assert.deepEqual(dispatched, [{ sessionId: 'sid-new-1' }])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].prompt, 'faz isso')
  assert.equal(calls[0].options.cwd, '/tmp/proj')
  assert.equal(calls[0].options.permissionMode, 'bypassPermissions')
  assert.equal(calls[0].options.allowDangerouslySkipPermissions, true)
  assert.equal(calls[0].options.strictMcpConfig, true)
  assert.equal(calls[0].options.title, 'api')
  assert.equal(calls[0].options.resume, undefined)
  assert.equal(calls[0].options.pathToClaudeCodeExecutable, undefined)
  assert.equal('ANTHROPIC_API_KEY' in calls[0].options.env, false)
})

test('resumed session passes resume and omits title', async () => {
  const { claude, calls } = makeClaude(() => fakeStream([
    { type: 'result', subtype: 'success', is_error: false, result: 'continuado', session_id: 'sid-old' },
  ]))

  const r = await claude.run({ cwd: '/tmp', name: 'api', sessionId: 'sid-old', prompt: 'e agora?', slowNoticeMs: 5000 })
  assert.equal(r.ok, true)
  assert.equal(calls[0].options.resume, 'sid-old')
  assert.equal(calls[0].options.title, undefined)
})

test('appendSystemPrompt becomes preset systemPrompt with append + snapshot', async () => {
  const { claude, calls } = makeClaude(() => fakeStream([
    { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'sid-1' },
  ]))

  await claude.run({ cwd: '/tmp', prompt: 'oi', appendSystemPrompt: 'formata pro whatsapp', slowNoticeMs: 5000 })
  assert.deepEqual(calls[0].options.systemPrompt, {
    type: 'preset',
    preset: 'claude_code',
    append: 'formata pro whatsapp',
    snapshot: true,
  })
})

test('model and custom bin are forwarded only when explicitly set', async () => {
  const { claude, calls } = makeClaude(() => fakeStream([
    { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'sid-1' },
  ]))

  await claude.run({ cwd: '/tmp', prompt: 'a', model: 'sonnet', bin: '/custom/claude', slowNoticeMs: 5000 })
  await claude.run({ cwd: '/tmp', prompt: 'b', bin: 'claude', slowNoticeMs: 5000 })

  assert.equal(calls[0].options.model, 'sonnet')
  assert.equal(calls[0].options.pathToClaudeCodeExecutable, '/custom/claude')
  assert.equal(calls[1].options.model, undefined)
  assert.equal(calls[1].options.pathToClaudeCodeExecutable, undefined)
})

test('falls back to last assistant text when result string is empty', async () => {
  const { claude } = makeClaude(() => fakeStream([
    { type: 'assistant', session_id: 'sid-1', message: { content: [{ type: 'text', text: 'do bloco assistant' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: '', session_id: 'sid-1' },
  ]))

  const r = await claude.run({ cwd: '/tmp', prompt: 'oi', slowNoticeMs: 5000 })
  assert.deepEqual(r, { ok: true, text: 'do bloco assistant', sessionId: 'sid-1', error: null })
})

test('empty text on success returns a clear error', async () => {
  const { claude } = makeClaude(() => fakeStream([
    { type: 'result', subtype: 'success', is_error: false, result: '   ', session_id: 'sid-1' },
  ]))

  const r = await claude.run({ cwd: '/tmp', name: 'api', prompt: 'oi', slowNoticeMs: 5000 })
  assert.equal(r.ok, false)
  assert.match(r.error, /sem responder em texto/)
})

test('broken resume error sets sessionBroken so handler resets claudeSessionId', async () => {
  const { claude } = makeClaude(() => fakeStream([
    { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: dead-1'], session_id: 'dead-1' },
  ]))

  const r = await claude.run({ cwd: '/tmp', sessionId: 'dead-1', prompt: 'oi', slowNoticeMs: 5000 })
  assert.equal(r.ok, false)
  assert.equal(r.sessionBroken, true)
  assert.match(r.error, /No conversation found/)
})

test('non-resume error does not mark sessionBroken', async () => {
  const { claude } = makeClaude(() => fakeStream([
    { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['rate limit'], session_id: 'sid-1' },
  ]))

  const r = await claude.run({ cwd: '/tmp', sessionId: 'sid-1', prompt: 'oi', slowNoticeMs: 5000 })
  assert.equal(r.ok, false)
  assert.ok(!r.sessionBroken)
  assert.match(r.error, /rate limit/)
})

test('slowNoticeMs and heartbeatMs fire while query is running and stop when done', async () => {
  const notices = []
  const { claude } = makeClaude(() => fakeStream([
    { type: 'system', subtype: 'init', session_id: 'sid-1' },
    { type: 'result', subtype: 'success', is_error: false, result: 'fim', session_id: 'sid-1' },
  ], { delayMs: 45 }))

  const r = await claude.run({
    cwd: '/tmp',
    prompt: 'lento',
    slowNoticeMs: 20,
    heartbeatMs: 25,
    onSlow: (ms) => notices.push(ms),
  })

  assert.equal(r.ok, true)
  const countAtEnd = notices.length
  assert.ok(countAtEnd >= 1, 'should have fired at least once')
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(notices.length, countAtEnd, 'timers must be cleared after completion')
})

test('external abort signal interrupts query and closes stream', async () => {
  let closed = false
  let abortedInOptions = false
  const { claude } = makeClaude(({ options }) => {
    options.abortController.signal.addEventListener('abort', () => { abortedInOptions = true })
    return {
      close() { closed = true },
      async *[Symbol.asyncIterator]() {
        await new Promise((_, reject) => {
          options.abortController.signal.addEventListener('abort', () => reject(new Error('aborted')))
        })
      },
    }
  })

  const ac = new AbortController()
  const running = claude.run({ cwd: '/tmp', prompt: 'trava', slowNoticeMs: 5000, signal: ac.signal })
  setTimeout(() => ac.abort(), 15)
  const r = await running

  assert.equal(r.ok, false)
  assert.equal(r.error, 'Interrompido.')
  assert.equal(abortedInOptions, true)
  assert.equal(closed, true)
})

test('timeoutMs aborts query and reports timeout clearly', async () => {
  const { claude } = makeClaude(({ options }) => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      await new Promise((_, reject) => {
        options.abortController.signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
    },
  }))

  const r = await claude.run({ cwd: '/tmp', prompt: 'trava', slowNoticeMs: 5000, timeoutMs: 30 })
  assert.equal(r.ok, false)
  assert.match(r.error, /tempo limite/)
})

test('oneShot runs ephemeral, toolless by default, with strict isolation and returns text', async () => {
  const { claude, calls } = makeClaude(
    () => fakeStream([
      { type: 'result', subtype: 'success', is_error: false, result: 'Formalizado.', structured_output: { a: 1 }, session_id: 'ephem' },
    ]),
    { env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'test-api-key-nope' } },
  )

  const r = await claude.oneShot({ cwd: '/tmp', prompt: 'formaliza', model: 'sonnet', timeoutMs: 5000 })
  assert.deepEqual(r, {
    ok: true,
    text: 'Formalizado.',
    structuredOutput: { a: 1 },
    error: null,
    timedOut: false,
    aborted: false,
  })
  assert.equal(calls[0].options.persistSession, false)
  assert.deepEqual(calls[0].options.tools, [])
  assert.deepEqual(calls[0].options.settingSources, [])
  assert.equal(calls[0].options.strictMcpConfig, true)
  assert.equal(calls[0].options.permissionMode, 'dontAsk')
  assert.equal(calls[0].options.maxTurns, 1)
  assert.equal('ANTHROPIC_API_KEY' in calls[0].options.env, false)
})

test('oneShot reports timeout cleanly', async () => {
  const { claude } = makeClaude(({ options }) => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      await new Promise((_, reject) => {
        options.abortController.signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
    },
  }))

  const r = await claude.oneShot({ cwd: '/tmp', prompt: 'lento', timeoutMs: 25 })
  assert.equal(r.ok, false)
  assert.equal(r.timedOut, true)
  assert.match(r.error, /tempo esgotado/)
})

test('execCli still executes external tools like git/gh cleanly', async () => {
  const r = await execCli(process.execPath, ['-e', 'process.stdout.write("ok")'], { timeoutMs: 5000 })
  assert.equal(r.code, 0)
  assert.equal(r.stdout, 'ok')
})
