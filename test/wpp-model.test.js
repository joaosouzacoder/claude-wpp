import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaude } from '../src/claude.js'
import { createHandler } from '../src/handler.js'
import { createSessions } from '../src/sessions.js'
import { createStore } from '../src/store.js'
import { openDb } from '../src/db.js'
import { createOutbox } from '../src/outbox.js'

// The butler session runs on its own model; every other session inherits the
// machine's default, which is the owner's to choose.
function claudeFalso() {
  const opcoes = []
  const claude = createClaude({
    sdkQuery: ({ options }) => {
      opcoes.push(options)
      return {
        close() {},
        async *[Symbol.asyncIterator]() {
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'sid-1' }
        },
      }
    },
  })
  return { claude, opcoes }
}

test('run passa model só quando um modelo é pedido', async () => {
  const { claude, opcoes } = claudeFalso()
  await claude.run({ cwd: '/tmp/x', prompt: 'oi', model: 'sonnet', timeoutMs: 1000, slowNoticeMs: 5000 })
  await claude.run({ cwd: '/tmp/x', prompt: 'oi', timeoutMs: 1000, slowNoticeMs: 5000 })

  assert.equal(opcoes[0].model, 'sonnet')
  assert.equal(opcoes[1].model, undefined, 'sem pedido, a sessão fica no default da máquina')
})

function montarHandler() {
  const dir = mkdtempSync(join(tmpdir(), 'wpp-model-'))
  const db = openDb(':memory:')
  const pedidos = []
  const sessions = createSessions({ store: createStore(join(dir, 'state.json')), defaultCwd: dir })
  const handler = createHandler({
    sessions,
    run: async (o) => { pedidos.push({ name: o.name, model: o.model }); return { ok: true, text: 'ok', sessionId: 'sid', error: null } },
    transcribe: async () => ({ ok: true, text: '', error: null }),
    reply: async () => {},
    config: { slowNoticeMs: 10, timeoutMs: 1000, maxMessageChars: 500, claudeBin: 'claude', defaultCwd: dir, wppModel: 'sonnet' },
    wpp: {
      outbox: createOutbox({ db, now: () => 1000 }),
      agentCwd: dir,
      tick: async () => {},
      undo: async () => ({ ok: true, job: {} }),
      botContatos: () => [],
      formalizar: async ({ texto }) => texto,
    },
  })
  return { handler, pedidos }
}

test('a sessão wpp vai com o modelo do mordomo; as outras, sem modelo', async () => {
  const { handler, pedidos } = montarHandler()
  await handler.handle('/new ~ infra')
  await handler.handle('@infra roda os testes')
  await handler.handle('/wpp olha o grupo')

  const infra = pedidos.find((p) => p.name === 'infra')
  const wpp = pedidos.find((p) => p.name === 'wpp')
  assert.equal(infra.model, null, 'infra fica no default da máquina')
  assert.equal(wpp.model, 'sonnet')
})
