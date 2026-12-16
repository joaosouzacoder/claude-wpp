import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { loadConfig } from './config.js'
import { createStore } from './store.js'
import { createSessions } from './sessions.js'
import { createHandler } from './handler.js'
import { createWhatsapp, aceitaDoBot } from './whatsapp.js'
import { createApi } from './api.js'
import { runClaude, oneShotClaude, execCli } from './claude.js'
import { classificadorClaude } from './intent.js'
import { transcribe } from './transcribe.js'
import { formatDraft, formatDirect } from './wpp.js'
import { contaPessoalPareada, montarContaPessoal, conectarBot, estadoPessoalDe } from './boot.js'
import { limparMediaAntiga, podarMidia } from './media.js'
import { createOutbox } from './outbox.js'
import { createNotifier } from './notify.js'
import { createContactResolver } from './contacts.js'
import { createRelay, promptFormal, limparFormal } from './relay.js'
import { createTasks } from './tasks.js'
import { createReviewer } from './review.js'
import { openDb } from './db.js'

// Rewriting one short reply formally; past this, the owner is told it was not sent.
const FORMALIZAR_TIMEOUT_MS = 3 * 60 * 1000
// How often the media directories are swept: how late a file can be to age
// out, and how far past its quota the personal archive can run in between.
const VARREDURA_MIDIA_MS = 15 * 60 * 1000

const log = {
  info: (m) => console.log(`[info] ${m}`),
  warn: (m) => console.warn(`[warn] ${m}`),
  error: (m) => console.error(`[erro] ${m}`),
  debug: (m) => { if (process.env.CLAUDE_WPP_DEBUG) console.log(`[debug] ${m}`) },
}

async function main() {
  const config = loadConfig({ log })

  const sessions = createSessions({ store: createStore(join(config.stateDir, 'state.json')), defaultCwd: config.defaultCwd })
  const run = runClaude

  // The adapter delivers to the handler and the handler replies through the
  // adapter, so one of them has to exist first. The bot connects before the
  // handler is built — a message arriving in that window is dropped with a log
  // line instead of crashing on a binding that is not initialised yet.
  let handler = null

  const whatsapp = createWhatsapp({
    authDir: config.botAuthDir,
    mediaDir: config.mediaDir,
    accept: (key) => aceitaDoBot(key, config.authorizedNumber),
    onMessage: (msg) => {
      if (!handler) return log.warn('mensagem chegou antes do handler subir; ignorada.')
      return handler.handle(msg).catch((e) => {
        log.error(e.stack ?? e.message)
        avisar('Deu um erro inesperado processando sua mensagem. Tenta de novo.').catch(() => {})
      })
    },
    // Replies from people the bot wrote to are relayed to the owner; nothing
    // from anyone else reaches the handler.
    // A pull request link from someone allowed to ask for reviews is the one
    // exception, handled by the reviewer instead.
    onOther: async (m) => {
      try {
        if (await revisor?.onOther(m)) return
      } catch (e) {
        log.error(`[review] ${e.stack ?? e.message}`)
        return
      }
      if (relay) await relay.onOther(m).catch((e) => log.error(`[relay] ${e.stack ?? e.message}`))
    },
    label: 'bot',
    log,
  })

  const relayDb = openDb(config.dbPath)
  const tarefas = createTasks({ db: relayDb, timezone: config.timezone })

  const anexos = createOutbox({ db: relayDb })
  let varrendo = false
  const varrerMidia = async () => {
    if (varrendo) return
    varrendo = true
    try {
      const protegidos = anexos.attachmentsInUse()
      const antigos = limparMediaAntiga({ dir: config.mediaDir, maxAgeMs: config.mediaMaxAgeMs, protegidos })
      if (antigos) log.info(`${antigos} arquivo(s) de mídia do bot com mais de ${Math.round(config.mediaMaxAgeMs / 86400000)} dia(s) removido(s).`)
      const { removidos, bytes } = await podarMidia({ dir: config.personalMediaDir, maxBytes: config.personalMediaQuotaBytes, protegidos })
      if (removidos) log.info(`mídia da conta pessoal passou de ${Math.round(config.personalMediaQuotaBytes / 1024 ** 3)} GB: ${removidos} arquivo(s) mais antigo(s) removido(s), ${Math.round(bytes / 1024 ** 2)} MB liberados.`)
    } catch (err) {
      log.error(`varredura de mídia falhou: ${err.message}`)
    } finally {
      varrendo = false
    }
  }
  varrerMidia()
  const dirFormal = join(config.stateDir, 'formal')
  mkdirSync(dirFormal, { recursive: true })
  let relay = null
  let revisor = null

  // Every send the bot makes goes through here, so whoever it writes to —
  // through the API, a /bot draft, an attachment — is someone whose reply
  // will be relayed.
  const bot = {
    ...whatsapp,
    async sendText(destino, texto, opts) {
      const id = await whatsapp.sendText(destino, texto, opts)
      relay?.noteSent(destino, texto)
      return id
    },
    async sendDocument(destino, doc) {
      const id = await whatsapp.sendDocument(destino, doc)
      relay?.noteSent(destino, [doc?.fileName ? `(arquivo: ${doc.fileName})` : null, doc?.caption].filter(Boolean).join(' '))
      return id
    },
  }

  const avisar = (texto) => bot.sendText(config.authorizedNumber, texto)

  // One rewrite into formal Portuguese, for everything that goes out through
  // the bot: relayed answers and drafts approved with /bot. Runs toolless and
  // ephemeral through the Agent SDK.
  const formalizarComClaude = async (prompt) => {
    const r = await oneShotClaude({
      bin: config.claudeBin,
      cwd: dirFormal,
      prompt,
      model: config.wppModel,
      timeoutMs: FORMALIZAR_TIMEOUT_MS,
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      permissionMode: 'dontAsk',
      maxTurns: 1,
    })
    if (!r.ok) throw new Error(r.error ?? 'o claude falhou sem descrição')
    return r.text
  }

  // Triage and small talk read a stranger's words, so this one runs with no
  // tools at all: it can produce text and nothing else.
  const triagemComClaude = async (prompt) => {
    const r = await oneShotClaude({
      bin: config.claudeBin,
      cwd: dirFormal,
      prompt,
      model: config.triageModel,
      timeoutMs: config.triageTimeoutMs,
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      permissionMode: 'dontAsk',
      maxTurns: 1,
    })
    if (!r.ok) throw new Error(r.timedOut ? 'tempo esgotado' : (String(r.error ?? '').trim().slice(0, 200) || 'falha na triagem'))
    return r.text
  }

  relay = createRelay({
    db: relayDb,
    triage: triagemComClaude,
    ownerNumber: config.authorizedNumber,
    notifyOwner: avisar,
    sendAsBot: (destino, texto) => bot.sendText(destino, texto),
    formalize: formalizarComClaude,
    assistente: config.assistantName,
    log,
  })

  revisor = createReviewer({
    requesters: config.prReviewers,
    owners: config.prReviewOwners,
    exec: execCli,
    askClaude: oneShotClaude,
    claudeBin: config.claudeBin,
    model: config.reviewModel,
    projectsDir: config.reviewProjectsDir,
    memoryWorkspace: config.reviewMemoryWorkspace,
    maxPorPr: config.reviewMaxPerPr,
    mergeBase: config.reviewMergeBase,
    ciWaitMs: config.reviewCiWaitMs,
    worktreesDir: config.reviewWorktreesDir,
    checklistsDir: config.reviewChecklistsDir,
    cwd: dirFormal,
    timeoutMs: config.reviewTimeoutMs,
    assistente: config.assistantName,
    sendAsBot: (destino, texto) => bot.sendText(destino, texto),
    notifyOwner: avisar,
    nomeDe: (numero) => relayDb.prepare('SELECT name FROM chats WHERE jid = ?').get(`${numero}@s.whatsapp.net`)?.name ?? null,
    log,
  })
  if (revisor.ativo) log.info(`revisão de PR liberada para ${config.prReviewers.length} número(s), repos de ${config.prReviewOwners.join(', ')}.`)

  log.info(`${sessions.list().length} sessão(ões) recuperada(s) do estado.`)
  await conectarBot(whatsapp, log)

  let pessoal = contaPessoalPareada(config) ? montarContaPessoal(config, avisar, log, bot) : null
  if (!pessoal && config.personalNumber) {
    log.warn('conta pessoal configurada mas não pareada — rode `npm run pair:me`.')
  }

  if (pessoal) {
    try {
      await pessoal.me.connect()
      pessoal.scheduler.start()
      log.info(`conta pessoal ligada; ${pessoal.outbox.pending().length} rascunho(s) esperando aprovação.`)
    } catch (err) {
      log.error(`conta pessoal não subiu: ${err.message}. Sigo sem ela — rode \`npm run pair:me\`.`)
      pessoal.scheduler.stop()
      pessoal.db.close()
      pessoal = null
    }
  }

  handler = createHandler({
    classify: classificadorClaude({ bin: config.claudeBin, model: config.intentModel, cwd: dirFormal, timeoutMs: config.intentTimeoutMs }),
    log,
    sessions,
    run,
    transcribe,
    reply: avisar,
    replyFile: (documento) => whatsapp.sendDocument(config.authorizedNumber, documento),
    config,
    relay,
    wpp: pessoal && {
      outbox: pessoal.outbox,
      agentCwd: config.agentCwd,
      botContatos: () => relay.contatos(),
      assistente: config.assistantName,
      tick: pessoal.scheduler.tick,
      timezone: config.timezone,
      undo: pessoal.wpp.undo,
      formalizar: async ({ nome, texto, destino }) => limparFormal(await formalizarComClaude(
        promptFormal({ nome, resposta: texto, historico: relay.historico(destino), assistente: config.assistantName }),
      )),
    },
  })

  await handler.recuperar().catch((e) => log.error(e.stack ?? e.message))

  const api = createApi({
    host: config.apiHost,
    port: config.apiPort,
    token: config.apiToken,
    whatsapp: bot,
    sessionCount: () => sessions.list().length,
    outbox: pessoal?.outbox ?? null,
    onDraft: pessoal ? (job) => avisar(formatDraft(job, config.timezone)) : null,
    onDirect: pessoal
      ? async (job) => {
        await pessoal.scheduler.tick()
        await avisar(formatDirect(job, config.timezone))
      }
      : null,
    onWpp: pessoal
      ? (pedido) => { handler.handle(`/wpp ${pedido}`).catch((e) => log.error(e.stack ?? e.message)) }
      : null,
    onDispatch: ({ session, prompt, cwd }) => handler.despacharDeFora({ session, prompt, cwd }),
    onUndo: pessoal ? () => pessoal.wpp.undo() : null,
    tasks: pessoal ? tarefas : null,
    sessionList: () => sessions.list().map((s) => ({ name: s.name, cwd: s.cwd, busy: Boolean(s.busy) })),
    personalState: estadoPessoalDe(config, pessoal),
    notifier: createNotifier({ send: avisar, dedupMs: config.notifyDedupMs }),
    contacts: pessoal ? createContactResolver(pessoal.db) : null,
    mediaDir: config.mediaDir,
  })

  const relogioTarefas = pessoal
    ? setInterval(() => {
      for (const tarefa of tarefas.due()) {
        tarefas.ranOnce(tarefa.id)
        handler.rodarTarefa({ id: tarefa.id, prompt: tarefa.prompt, label: tarefa.label })
          .catch((e) => log.error(`[tarefa ${tarefa.id}] ${e.stack ?? e.message}`))
      }
    }, config.schedulerIntervalMs)
    : null
  relogioTarefas?.unref?.()

  const relogioMidia = setInterval(varrerMidia, VARREDURA_MIDIA_MS)
  relogioMidia.unref?.()

  for (const sinal of ['SIGINT', 'SIGTERM']) {
    process.on(sinal, async () => {
      log.info(`recebi ${sinal}, encerrando`)
      if (relogioTarefas) clearInterval(relogioTarefas)
      clearInterval(relogioMidia)
      pessoal?.scheduler.stop()
      pessoal?.db.close()
      await api.close().catch(() => {})
      process.exit(0)
    })
  }

  const porta = await api.listen()
  log.info(`API ouvindo em http://${config.apiHost}:${porta}`)
}

main().catch((err) => {
  log.error(err.message)
  if (process.env.CLAUDE_WPP_DEBUG) console.error(err.stack)
  process.exit(1)
})
