import { statSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { Plugin } from "@opencode/plugin"
import type { AttentionOptions, ChatMessage, PauseState, PendingClose, QueueItem, ResolvedOptions, SessionSnapshot } from "./types.js"
import { parseModelSpec } from "./types.js"
import {
  applyItemUpdate,
  deliveryForAnswer,
  isSameProject,
  redactSecrets,
  validateNewItem,
  type ProjectIdentity,
} from "./queue.js"
import {
  buildSessionMessage,
  CHAT_MESSAGE_CHARS,
  chatOf,
  CLOSE_WAIT_MS,
  EXPLAIN_SIMPLY_USER_TEXT,
  isTalk,
  messageId,
  normalizeOptionMatch,
  protocolText,
  verifyOwnerQuote,
} from "./chat.js"
import { checkReadOnlyTool, isToolAllowedInDiscussSchema } from "./guard.js"
import { AttentionRpc } from "./rpc.js"
import { AttentionStore, resolveQueueDir } from "./store.js"
import { DiscussRunner } from "./discuss.js"
import { reconcileOnIdle } from "./catcher.js"

const MAIN_DELEGATION_RE = /\b(main\s+(agent|model|session)|orchestrator)\b/i
export const STALE_OTHER_MS = 48 * 60 * 60 * 1000
const SESSION_META_TTL_MS = 60_000

function isSessionNotFoundError(err: unknown): boolean {
  const details = typeof err === "object" && err !== null ? (err as Record<string, unknown>) : {}
  return (
    details.status === 404 ||
    details.statusCode === 404 ||
    details.code === "NOT_FOUND" ||
    details.code === "ENOENT" ||
    (typeof details.message === "string" &&
      /\b(not\s*found|does\s+not\s+exist|no\s+such\s+session|404|deleted|missing)\b/i.test(details.message))
  )
}

interface SessionMeta {
  fetchedAt: number
  exists: boolean
  archived: boolean
  title?: string
  projectID?: string
  directory?: string
  canonical?: string
}

/** Project identity from a live session info object (projectID + directory/location.directory). */
function identityFromInfo(info: unknown): ProjectIdentity {
  if (!info || typeof info !== "object") return {}
  const obj = info as Record<string, unknown>
  const loc =
    typeof obj.location === "object" && obj.location !== null ? (obj.location as Record<string, unknown>) : {}
  const projectID = typeof obj.projectID === "string" && obj.projectID.trim() ? obj.projectID.trim() : undefined
  const directory =
    typeof loc.directory === "string" && loc.directory.trim()
      ? loc.directory.trim()
      : typeof obj.directory === "string" && obj.directory.trim()
        ? obj.directory.trim()
        : undefined
  return {
    ...(projectID ? { projectID } : {}),
    ...(directory ? { directory } : {}),
  }
}

const realNorm = (path: string): string => {
  let out = path
  try {
    out = realpathSync(path)
  } catch {
    // keep the unresolved path
  }
  return out.replace(/\/+$/, "") || "/"
}

/**
 * Canonical (main worktree) folder for a session directory, derived from the
 * filesystem only: walk up to the first .git; a directory means that folder,
 * a file is followed through gitdir:/commondir — a normal linked worktree maps
 * to the main repo folder, anything else (submodule, bare, separate gitdir)
 * keeps its common dir. No .git found -> the directory itself; errors -> undefined.
 */
function canonicalFromDirectory(directory: string): string | undefined {
  try {
    let dir = directory
    for (;;) {
      const gitPath = join(dir, ".git")
      let isDir = false
      let isFile = false
      try {
        const st = statSync(gitPath)
        isDir = st.isDirectory()
        isFile = st.isFile()
      } catch (err) {
        if ((err as { code?: unknown })?.code !== "ENOENT") return undefined
      }
      if (isDir) return realNorm(dir)
      if (isFile) {
        const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitPath, "utf8"))
        if (!match?.[1]) return undefined
        const gp = match[1].trim()
        const gitdir = gp.startsWith("/") ? gp : resolve(dir, gp)
        let common = gitdir
        try {
          const cd = readFileSync(join(gitdir, "commondir"), "utf8").trim()
          if (cd) common = cd.startsWith("/") ? cd : resolve(gitdir, cd)
        } catch {
          // no commondir file: the gitdir itself is the common dir
        }
        // Only a normal linked worktree (common is a ".git" dir and this gitdir sits
        // under its worktrees/) maps to the main repo folder. Everything else keeps
        // the common dir itself: a submodule and its worktrees share
        // <super>/.git/modules/<sub>, bare/separate gitdirs stay themselves.
        if (basename(common) === ".git" && gitdir.startsWith(`${common}/worktrees/`)) {
          return realNorm(dirname(common))
        }
        return realNorm(common)
      }
      const parent = dirname(dir)
      if (parent === dir) return realNorm(directory)
      dir = parent
    }
  } catch {
    return undefined
  }
}

const withCanonical = (identity: ProjectIdentity): ProjectIdentity => {
  if (identity.canonical || !identity.directory) return identity
  const canonical = canonicalFromDirectory(identity.directory)
  return canonical ? { ...identity, canonical } : identity
}

function formatSubagentForRoot(messageText: string, originAgent?: string): string {
  const tag = `[from subagent: ${originAgent ?? "subagent"}]`
  const nl = messageText.indexOf("\n")
  return nl === -1 ? `${messageText}\n${tag}` : `${messageText.slice(0, nl)}\n${tag}${messageText.slice(nl)}`
}

type ServerContext = Parameters<Plugin.Plugin["setup"]>[0]

export function resolveOptions(raw: Record<string, unknown> | undefined): ResolvedOptions {
  const opts = (raw ?? {}) as AttentionOptions
  return {
    queueDir: resolveQueueDir(opts.queueDir),
    autoOpenPanel: opts.autoOpenPanel !== false,
    autoCloseWhenEmpty: opts.autoCloseWhenEmpty !== false,
    notifyOnArrival: opts.notifyOnArrival !== false,
    composerPillScope: opts.composerPillScope === "session" ? "session" : "repo",
    discuss: {
      model: parseModelSpec(opts.discuss?.model),
      maxTurns: typeof opts.discuss?.maxTurns === "number" && opts.discuss.maxTurns >= 1 ? Math.min(opts.discuss.maxTurns, 30) : 6,
      timeoutMs: typeof opts.discuss?.timeoutMs === "number" && opts.discuss.timeoutMs >= 10_000 ? opts.discuss.timeoutMs : 180_000,
    },
    idleCatcher: {
      enabled: opts.idleCatcher?.enabled !== false,
      model: parseModelSpec(opts.idleCatcher?.model),
      minChars: typeof opts.idleCatcher?.minChars === "number" && opts.idleCatcher.minChars >= 20 ? opts.idleCatcher.minChars : 120,
    },
  }
}

export async function setupAttention(ctx: ServerContext) {
  const options = resolveOptions(ctx.options as Record<string, unknown>)
  const store = new AttentionStore(options.queueDir)
  const discuss = new DiscussRunner(ctx)

  const pendingCloseByRoot = new Map<string, PendingClose>()
  const closeTimersByRoot = new Map<string, ReturnType<typeof setTimeout>>()
  const liveActivityByRoot = new Map<string, Record<string, string>>()
  const inFlightAnswer = new Set<string>()
  const inFlightChat = new Set<string>()
  const queuedChat = new Set<string>()
  const discussChainByItem = new Map<string, Promise<void>>()
  const recoveredRoots = new Set<string>()
  const postedIdsInTurn = new Map<string, Set<string>>() // sessionID -> item IDs posted via attention_post since last idle
  const caughtMessageIds = new Set<string>() // assistantMessageIDs already evaluated by idle catcher
  const rootCache = new Map<string, string>()
  const sessionMetaCache = new Map<string, SessionMeta>()

  const emitChanged = async (payload: {
    sessionID: string
    reason: string
    itemID?: string
    title?: string
    urgency?: string
    kind?: string
  }) => {
    try {
      await rpcReg.events.emit("changed", payload)
    } catch {
      // ignore if unloading
    }
  }

  const pausedMessage = (pause: PauseState, now = Date.now()): string => {
    const remaining = Math.max(1, Math.ceil((pause.until - now) / 60000))
    return `Attention is PAUSED (~${remaining}m remaining, until ${new Date(pause.until).toISOString()}${pause.reason ? `; reason: ${pause.reason}` : ""}). The user is away or on phone UI and cannot see the Attention panel. Do NOT use attention_post — present this decision, approval, action, or acknowledgment directly in normal chat with clear options so the user can reply there. (If the user asks to stop the pause, call attention_pause with action='resume'.)`
  }

  async function runPauseAction(
    rootID: string,
    raw: { action?: unknown; minutes?: unknown; reason?: unknown },
  ): Promise<{ ok: boolean; pause: PauseState | null; message: string }> {
    const now = Date.now()
    const action = raw.action === undefined ? "pause" : raw.action
    if (action !== "pause" && action !== "resume" && action !== "status") {
      return {
        ok: false,
        pause: store.getActivePause(now),
        message: `Unknown attention_pause action "${String(action)}". Use "pause", "resume", or "status". Nothing changed.`,
      }
    }
    if (action === "status") {
      const pause = store.getActivePause(now)
      if (!pause) return { ok: true, pause: null, message: "Attention is active (not paused)." }
      const remaining = Math.max(1, Math.ceil((pause.until - now) / 60000))
      return {
        ok: true,
        pause,
        message: `Attention is PAUSED (~${remaining}m remaining, until ${new Date(pause.until).toISOString()}${pause.reason ? `; reason: ${pause.reason}` : ""}).`,
      }
    }
    if (action === "resume") {
      const wasPaused = store.clearPause()
      await emitChanged({ sessionID: rootID, reason: "pause" })
      return {
        ok: true,
        pause: null,
        message: wasPaused
          ? "Attention resumed. Decisions, approvals, actions, and acks can use the Attention panel again."
          : "Attention was not paused (already active).",
      }
    }
    const minutes = raw.minutes
    if (minutes !== undefined && (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0)) {
      return {
        ok: false,
        pause: store.getActivePause(now),
        message: `Invalid minutes value "${String(minutes)}": must be a positive number (default 30, minimum 30, max 1440). Nothing changed.`,
      }
    }
    const effective = Math.min(1440, Math.max(30, Math.round(minutes ?? 30)))
    const reason =
      typeof raw.reason === "string" && raw.reason.trim() ? raw.reason.trim().slice(0, 200) : undefined
    const pause: PauseState = {
      until: now + effective * 60000,
      pausedAt: now,
      durationMinutes: effective,
      ...(reason ? { reason } : {}),
    }
    store.setPause(pause)
    await emitChanged({ sessionID: rootID, reason: "pause" })
    const clamped = minutes !== undefined && minutes < 30 ? " Clamped to minimum 30 minutes." : ""
    return {
      ok: true,
      pause,
      message: `Attention paused for ${effective} minutes (until ${new Date(pause.until).toISOString()}).${clamped} All decisions, approvals, actions, and acknowledgments go to normal chat until resumed or expired. Call attention_pause with action='resume' to stop the pause immediately.`,
    }
  }

  /** Resolves the root session ID (for subagent rollup) and caches session titles. */
  async function resolveRootSession(sessionID: string): Promise<{ rootID: string; isChild: boolean; agent?: string }> {
    const cached = rootCache.get(sessionID)
    if (cached) return { rootID: cached, isChild: cached !== sessionID }
    let cur = sessionID
    let firstAgent: string | undefined
    const seen = new Set<string>()
    for (let depth = 0; depth < 8; depth += 1) {
      if (seen.has(cur)) break
      seen.add(cur)
      try {
        const info = await ctx.session.get({ sessionID: cur })
        if (depth === 0 && info.agent) firstAgent = info.agent
        if (info.title) store.setSessionTitle(cur, info.title)
        const parent = (info as { parentID?: string | null }).parentID
        if (!parent) {
          rootCache.set(sessionID, cur)
          return { rootID: cur, isChild: cur !== sessionID, agent: firstAgent }
        }
        cur = parent
      } catch {
        break
      }
    }
    rootCache.set(sessionID, sessionID)
    return { rootID: sessionID, isChild: false, agent: firstAgent }
  }

  async function inspectOtherSession(sessionID: string, now: number, bypassCache = false): Promise<SessionMeta> {
    const cached = sessionMetaCache.get(sessionID)
    if (!bypassCache && cached && now - cached.fetchedAt < SESSION_META_TTL_MS) return cached
    try {
      const info = await ctx.session.get({ sessionID })
      const infoObj =
        typeof info === "object" && info !== null ? (info as Record<string, unknown>) : {}
      const timeObj =
        typeof infoObj.time === "object" && infoObj.time !== null
          ? (infoObj.time as Record<string, unknown>)
          : undefined
      const archived =
        infoObj.archived === true ||
        (timeObj?.archived !== undefined && timeObj.archived !== null)
      const title = typeof infoObj.title === "string" ? infoObj.title.trim() : ""
      const identity = identityFromInfo(info)
      const canonical = identity.directory ? canonicalFromDirectory(identity.directory) : undefined
      const meta: SessionMeta = {
        fetchedAt: now,
        exists: true,
        archived,
        ...(title ? { title } : {}),
        ...(identity.projectID ? { projectID: identity.projectID } : {}),
        ...(identity.directory ? { directory: identity.directory } : {}),
        ...(identity.directory && canonical ? { canonical } : {}),
      }
      sessionMetaCache.set(sessionID, meta)
      if (title) store.setSessionTitle(sessionID, title)
      return meta
    } catch (err) {
      const meta: SessionMeta = { fetchedAt: now, exists: !isSessionNotFoundError(err), archived: false }
      if (!meta.exists) sessionMetaCache.set(sessionID, meta)
      return meta
    }
  }

  /** Identity of a session: live root session info first; ctx.location only when it gives nothing. */
  async function currentIdentity(sessionID: string): Promise<ProjectIdentity> {
    try {
      const identity = withCanonical(identityFromInfo(await ctx.session.get({ sessionID })))
      if (identity.projectID || identity.directory) return identity
    } catch {
      // fall back to ctx.location below
    }
    const loc = (
      ctx as { location?: { directory?: unknown; project?: { id?: unknown; canonical?: unknown } } }
    ).location
    const projectID = typeof loc?.project?.id === "string" && loc.project.id.trim() ? loc.project.id.trim() : undefined
    const directory = typeof loc?.directory === "string" && loc.directory.trim() ? loc.directory.trim() : undefined
    const canonical =
      typeof loc?.project?.canonical === "string" && loc.project.canonical.trim()
        ? loc.project.canonical.trim()
        : undefined
    return {
      ...(projectID ? { projectID } : {}),
      ...(directory ? { directory } : {}),
      ...(canonical ? { canonical } : {}),
    }
  }

  async function classifyOtherSessions(
    rootID: string,
    maxAgeMs: number,
    now: number,
    bypassCache = false,
  ): Promise<{
    activeSessions: ReturnType<AttentionStore["otherSessionsWithOpen"]>
    staleOtherCount: number
    staleSessions: ReturnType<AttentionStore["otherSessionsWithOpen"]>
  }> {
    const candidates = store.otherSessionsWithOpen(rootID)
    const inspected = await Promise.all(
      candidates.map(async (candidate) => ({
        candidate,
        meta: await inspectOtherSession(candidate.sessionID, now, bypassCache),
      })),
    )
    const current = await currentIdentity(rootID)
    const activeSessions: ReturnType<AttentionStore["otherSessionsWithOpen"]> = []
    const staleSessions: ReturnType<AttentionStore["otherSessionsWithOpen"]> = []
    let staleOtherCount = 0
    for (const { candidate, meta } of inspected) {
      // Scope to the current project: live identity first, then identity stored on
      // the candidate's queue items. Foreign or undeterminable sessions are excluded
      // from both the active list and the stale set (so clearStale never touches them).
      const storedItem = store.listOpen(candidate.sessionID).find(
        (i) => i.projectID || i.directory || i.canonical,
      )
      const liveIdentity: ProjectIdentity = {
        projectID: meta.projectID,
        directory: meta.directory,
        canonical: meta.canonical,
      }
      const candidateIdentity: ProjectIdentity =
        liveIdentity.projectID || liveIdentity.directory
          ? liveIdentity
          : {
              projectID: storedItem?.projectID,
              directory: storedItem?.directory,
              canonical:
                storedItem?.canonical ??
                (storedItem?.directory ? canonicalFromDirectory(storedItem.directory) : undefined),
            }
      if (!isSameProject(current, candidateIdentity)) continue
      if (!meta.exists || meta.archived || now - (candidate.lastActivityAt ?? 0) > maxAgeMs) {
        staleOtherCount += candidate.openCount
        staleSessions.push(candidate)
      } else {
        activeSessions.push({ ...candidate, title: meta.title ?? candidate.title })
      }
    }
    return { activeSessions, staleOtherCount, staleSessions }
  }

  function clearPendingClose(rootID: string, onlyItemID?: string): boolean {
    const cur = pendingCloseByRoot.get(rootID)
    if (!cur) return false
    if (onlyItemID && cur.itemID !== onlyItemID) return false
    pendingCloseByRoot.delete(rootID)
    const timer = closeTimersByRoot.get(rootID)
    if (timer) clearTimeout(timer)
    closeTimersByRoot.delete(rootID)
    return true
  }

  function setLiveActivity(rootID: string, ownerMessageID: string, line?: string): void {
    const map = { ...(liveActivityByRoot.get(rootID) ?? {}) }
    if (line === undefined) delete map[ownerMessageID]
    else map[ownerMessageID] = line
    liveActivityByRoot.set(rootID, map)
    void emitChanged({ sessionID: rootID, reason: "activity" })
  }

  function updateChatList(rootID: string, fn: (list: ChatMessage[]) => ChatMessage[]): void {
    const next = fn(store.getChat(rootID))
    store.setChat(rootID, next)
    void emitChanged({ sessionID: rootID, reason: "chat" })
  }

  function setOwnMessage(
    rootID: string,
    ownerMessageID: string,
    patch: Partial<Extract<ChatMessage, { kind: "you" }>>,
  ): void {
    updateChatList(rootID, (list) =>
      list.map((m) => {
        if (m.id !== ownerMessageID || m.kind !== "you") return m
        const next: Record<string, unknown> = { ...m }
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined) delete next[k]
          else next[k] = v
        }
        return next as Extract<ChatMessage, { kind: "you" }>
      }),
    )
  }

  async function deliverAnswer(input: {
    rootID: string
    itemID: string
    answerText: string
    typed: boolean
    fromChat: boolean
    context?: string
  }): Promise<{ ok: boolean; silent?: boolean; error?: string }> {
    const lockKey = `${input.rootID}:${input.itemID}`
    if (inFlightAnswer.has(lockKey)) return { ok: false, error: "Answer already being sent." }
    inFlightAnswer.add(lockKey)

    try {
      const item = store.getItem(input.rootID, input.itemID)
      if (!item) return { ok: false, error: "Item not found." }
      if (item.status !== "open") return { ok: false, error: `Item is already ${item.status}.` }

      clearPendingClose(input.rootID, item.id)
      discuss.stopForItem(item.id)

      const thread = chatOf(store.getChat(input.rootID), item.id)
      const talkCount = thread.filter(isTalk).length
      const hasCustomUserChat = thread.some((m) => m.kind === "you" && m.text.trim() !== EXPLAIN_SIMPLY_USER_TEXT)
      const policy = deliveryForAnswer(item, input.answerText, input.typed, hasCustomUserChat)
      const redactedAnswer = redactSecrets(input.answerText)
      const now = Date.now()
      const answeredAt = new Date(now).toISOString()

      const original = { ...item }
      const updated: QueueItem = {
        ...item,
        status: "answered",
        answer: redactedAnswer,
        answeredAt,
        updatedAt: now,
        ...(input.fromChat ? { closedFromChat: true } : {}),
        ...(policy.silentAck ? { silentAck: true } : {}),
      }
      store.putItem(updated)

      let deliveredSessionID = item.sessionID

      // Plain acks stay completely out of the session inbox (so OpenCode never drains them into a spurious turn);
      // instead they are surfaced in the context hook on the session's next real turn.
      if (!policy.silentAck) {
        const messageText = buildSessionMessage(item, input.answerText, thread, input.context ?? "")
        const isSubagentItem = item.sessionID !== item.rootSessionID
        const latestOwnerText = [...thread].reverse().find((m) => m.kind === "you")?.text ?? ""
        const delegateToMain =
          isSubagentItem && (MAIN_DELEGATION_RE.test(input.answerText) || MAIN_DELEGATION_RE.test(latestOwnerText))

        const sendPrompt = (sessionID: string, text: string) =>
          ctx.session.prompt({
            sessionID,
            text,
            delivery: policy.delivery,
            resume: policy.resume,
            metadata: {
              attentionItemID: item.id,
              attentionSilentAck: false,
              attentionClosedFromChat: input.fromChat,
            },
          })

        try {
          if (delegateToMain) {
            await sendPrompt(item.rootSessionID, formatSubagentForRoot(messageText, item.originAgent))
            deliveredSessionID = item.rootSessionID
          } else {
            try {
              await sendPrompt(item.sessionID, messageText)
            } catch (childErr) {
              if (!isSubagentItem) throw childErr
              await sendPrompt(item.rootSessionID, formatSubagentForRoot(messageText, item.originAgent))
              deliveredSessionID = item.rootSessionID
            }
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          // Roll back item to open so the user never loses their pending decision,
          // unless another location updated/withdrew it while the prompt was in flight.
          store.syncSessionFromDisk(input.rootID)
          const latest = store.getItem(input.rootID, item.id)
          if (!latest || latest.updatedAt === updated.updatedAt) store.putItem(original)
          store.appendAnswerLog({
            ts: answeredAt,
            sessionID: item.sessionID,
            rootSessionID: item.rootSessionID,
            cwd: ctx.location.directory,
            id: item.id,
            kind: item.kind,
            urgency: item.urgency,
            title: item.title,
            plainSummary: item.plainSummary,
            options: item.options,
            answer: redactedAnswer,
            ...(input.typed ? { custom: redactedAnswer } : {}),
            sent: false,
            rolledBack: true,
            reason,
            ...(input.fromChat ? { closedFromChat: true } : {}),
            ...(item.autoCaptured ? { autoCaptured: true } : {}),
          })
          await emitChanged({ sessionID: input.rootID, reason: "answered", itemID: item.id })
          return { ok: false, error: `Failed to deliver to session (${reason}). Item restored.` }
        }
      }

      store.appendAnswerLog({
        ts: answeredAt,
        sessionID: deliveredSessionID,
        rootSessionID: item.rootSessionID,
        cwd: ctx.location.directory,
        id: item.id,
        kind: item.kind,
        urgency: item.urgency,
        title: item.title,
        plainSummary: item.plainSummary,
        options: item.options,
        answer: redactedAnswer,
        ...(input.typed ? { custom: redactedAnswer } : {}),
        sent: true,
        ...(policy.silentAck ? { silentAck: true } : {}),
        ...(input.fromChat ? { closedFromChat: true } : {}),
        ...(item.autoCaptured ? { autoCaptured: true } : {}),
      })

      // ponytail: Skip "changed(chat)" so a fast chat snapshot can't clear prevOpen before "changed(answered)" arrives.
      store.setChat(input.rootID, [
        ...store.getChat(input.rootID),
        {
          id: messageId(now),
          kind: "sent",
          itemID: item.id,
          title: item.title,
          text: redactedAnswer,
          at: now,
          count: talkCount,
          ...(policy.silentAck ? { silent: true } : {}),
          ...(input.fromChat ? { closedFromChat: true } : {}),
        },
      ])

      await emitChanged({ sessionID: input.rootID, reason: "answered", itemID: item.id })
      return { ok: true, silent: policy.silentAck }
    } finally {
      inFlightAnswer.delete(lockKey)
    }
  }

  function scheduleCloseFromChat(rootID: string, item: QueueItem, decision: string, context: string): void {
    clearPendingClose(rootID)
    const now = Date.now()
    const token = messageId(now)
    const normalized = normalizeOptionMatch(item.options, decision)
    pendingCloseByRoot.set(rootID, {
      token,
      itemID: item.id,
      decision: normalized.answer,
      context,
      dueAt: now + CLOSE_WAIT_MS,
    })
    void emitChanged({ sessionID: rootID, reason: "closing", itemID: item.id })

    const timer = setTimeout(() => {
      const cur = pendingCloseByRoot.get(rootID)
      if (!cur || cur.token !== token) return
      clearPendingClose(rootID)
      const latest = store.getItem(rootID, item.id)
      if (!latest || latest.status !== "open") return
      const matched = normalizeOptionMatch(latest.options, cur.decision)
      void deliverAnswer({
        rootID,
        itemID: latest.id,
        answerText: matched.answer,
        typed: matched.matchedOption === undefined,
        fromChat: true,
        context,
      })
    }, CLOSE_WAIT_MS)
    closeTimersByRoot.set(rootID, timer)
  }

  function enqueueDiscuss(rootID: string, itemID: string, ownerMessageID: string): Promise<void> {
    const key = `${rootID}:${itemID}`
    queuedChat.add(ownerMessageID)
    const prev = discussChainByItem.get(key) ?? Promise.resolve()
    const next = prev
      .catch(() => undefined)
      .then(() => runDiscussForOwner(rootID, ownerMessageID))
      .finally(() => {
        queuedChat.delete(ownerMessageID)
        if (discussChainByItem.get(key) === next) discussChainByItem.delete(key)
      })
    discussChainByItem.set(key, next)
    return next
  }

  async function runDiscussForOwner(rootID: string, ownerMessageID: string): Promise<void> {
    if (inFlightChat.has(ownerMessageID)) return
    inFlightChat.add(ownerMessageID)

    try {
      const all = store.getChat(rootID)
      const idx = all.findIndex((m) => m.id === ownerMessageID)
      const owner = all[idx]
      if (!owner || owner.kind !== "you") return
      if (all.some((m) => m.kind === "assistant" && m.replyTo === ownerMessageID)) {
        setOwnMessage(rootID, ownerMessageID, { status: "answered" })
        return
      }
      const item = store.getItem(rootID, owner.itemID)
      if (!item || item.status !== "open") {
        setOwnMessage(rootID, ownerMessageID, { status: "failed", reason: "This item is no longer open." })
        return
      }

      const earlierThread = all.filter(
        (m, i) => m.itemID === item.id && m.id !== ownerMessageID && (m.kind !== "you" || i < idx || m.status === "answered"),
      )
      const siblingTitles = store
        .listOpen(rootID)
        .filter((other) => other.id !== item.id)
        .slice(0, 8)
        .map((other) => `[${other.urgency}/${other.kind}] ${other.id}: ${other.title}`)

      setOwnMessage(rootID, ownerMessageID, { status: "thinking", since: Date.now(), reason: undefined })

      const result = await discuss.run({
        item,
        ownerMessageID,
        earlierThread,
        siblingTitles,
        message: owner.text,
        modelSpec: options.discuss.model,
        maxTurns: options.discuss.maxTurns,
        timeoutMs: options.discuss.timeoutMs,
        onActivity: (line) => setLiveActivity(rootID, ownerMessageID, line),
      })

      setLiveActivity(rootID, ownerMessageID, undefined)

      // Cancelled-and-deleted while running: never append an orphaned assistant reply.
      if (!store.getChat(rootID).some((m) => m.id === ownerMessageID && m.kind === "you")) return

      if (!result.ok) {
        const stillOpen = store.getItem(rootID, item.id)?.status === "open"
        setOwnMessage(rootID, ownerMessageID, {
          status: "failed",
          reason: stillOpen ? result.reason : "The item closed before a reply arrived.",
        })
        return
      }

      const freshItem = store.getItem(rootID, item.id)
      if (!freshItem || freshItem.status !== "open") {
        setOwnMessage(rootID, ownerMessageID, {
          status: "failed",
          reason: "The item closed before a reply arrived.",
        })
        return
      }

      const replyMsg: ChatMessage = {
        id: messageId(Date.now()),
        kind: "assistant",
        itemID: item.id,
        text: result.replyText,
        at: Date.now(),
        replyTo: ownerMessageID,
        model: result.model,
        seconds: result.seconds,
        ...(result.checked.length > 0 ? { checked: result.checked } : {}),
      }
      updateChatList(rootID, (list) => [
        ...list.map((m) => (m.id === ownerMessageID && m.kind === "you" ? { ...m, status: "answered" as const } : m)),
        replyMsg,
      ])

      if (result.closing && result.closing.decision !== "") {
        const threadNow = chatOf(store.getChat(rootID), item.id)
        if (verifyOwnerQuote(threadNow, result.closing.quote)) {
          scheduleCloseFromChat(rootID, freshItem, result.closing.decision, result.closing.context)
        } else {
          // Append a quiet note on why it did not auto-close
          updateChatList(rootID, (list) => [
            ...list,
            {
              id: messageId(Date.now()),
              kind: "assistant",
              itemID: item.id,
              text: "Not closed automatically: the closing quote was not verbatim in your messages. Click an option or state your decision directly to close.",
              at: Date.now(),
            },
          ])
        }
      }
    } catch (error) {
      setLiveActivity(rootID, ownerMessageID, undefined)
      const ownerNow = store
        .getChat(rootID)
        .find((m): m is Extract<ChatMessage, { kind: "you" }> => m.id === ownerMessageID && m.kind === "you")
      if (ownerNow && (ownerNow.status === "queued" || ownerNow.status === "thinking")) {
        const msg = error instanceof Error ? error.message : String(error)
        setOwnMessage(rootID, ownerMessageID, {
          status: "failed",
          since: undefined,
          reason: `DISCUSS failed: ${msg.slice(0, 140)}. Press Retry.`,
        })
      }
    } finally {
      inFlightChat.delete(ownerMessageID)
    }
  }

  // ── 1. RPC registration (server <-> TUI & Desktop GUI) ─────────────────────
  const rpcReg = await ctx.rpc.register(AttentionRpc, {
    snapshot: async (rawInput) => {
      const { sessionID } = rawInput as { sessionID: string }
      const { rootID } = await resolveRootSession(sessionID)
      store.syncSessionFromDisk(rootID)
      if (!recoveredRoots.has(rootID)) {
        recoveredRoots.add(rootID)
        const waitingIDs = store.recoverChatOnReload(rootID, new Set([...inFlightChat, ...queuedChat]))
        const chat = store.getChat(rootID)
        for (const waitingID of waitingIDs) {
          const msg = chat.find((m) => m.id === waitingID)
          if (msg) void enqueueDiscuss(rootID, msg.itemID, waitingID).catch(() => undefined)
        }
      }
      const now = Date.now()
      // ponytail: sweep stale thinking/queued rows every snapshot; in-flight/queued runs are never orphans.
      const STALE_CHAT_GRACE_MS = 5_000
      const hardDeadlineMs = options.discuss.timeoutMs + 15_000
      let sweepChanged = false
      const sweptChat = store.getChat(rootID).map((m) => {
        if (m.kind !== "you" || (m.status !== "thinking" && m.status !== "queued")) return m
        const age = now - (m.since ?? m.at)
        const active = inFlightChat.has(m.id) || queuedChat.has(m.id)
        const pastHardCap = m.status === "thinking" && age > hardDeadlineMs
        const orphaned = !active && age > STALE_CHAT_GRACE_MS
        if (!orphaned && !pastHardCap) return m
        sweepChanged = true
        if (pastHardCap) {
          discuss.stopForOwner(m.itemID, m.id)
          setLiveActivity(rootID, m.id, undefined)
        }
        return {
          ...m,
          status: "failed" as const,
          since: undefined,
          reason: pastHardCap
            ? `DISCUSS timed out after ${Math.round(options.discuss.timeoutMs / 1000)}s. Press Retry.`
            : "DISCUSS stopped before replying. Press Retry.",
        }
      })
      if (sweepChanged) updateChatList(rootID, () => sweptChat)
      const { activeSessions, staleOtherCount } = await classifyOtherSessions(rootID, STALE_OTHER_MS, now)
      const snap: SessionSnapshot = {
        sessionID: rootID,
        open: store.listOpen(rootID),
        closed: store.listClosed(rootID).slice(0, 20),
        chat: store.getChat(rootID),
        pendingClose: pendingCloseByRoot.get(rootID) ?? null,
        liveActivity: liveActivityByRoot.get(rootID) ?? {},
        otherSessions: activeSessions,
        staleOtherCount,
        pause: store.getActivePause(now),
        now,
      }
      // Guarantee strict JSON-only output (no own keys with `undefined` values) for OpenCode's RPC validator
      return JSON.parse(JSON.stringify(snap)) as Record<string, unknown>
    },

    clearStale: async (rawInput) => {
      const input = rawInput as { sessionID: string; maxAgeMs?: number }
      const { rootID } = await resolveRootSession(input.sessionID)
      const maxAgeMs =
        typeof input.maxAgeMs === "number" && Number.isFinite(input.maxAgeMs) && input.maxAgeMs >= 0
          ? input.maxAgeMs
          : STALE_OTHER_MS
      const now = Date.now()
      const { staleSessions } = await classifyOtherSessions(rootID, maxAgeMs, now, true)
      let cleared = 0
      for (const other of staleSessions) {
        for (const item of store.listOpen(other.sessionID)) {
          clearPendingClose(other.sessionID, item.id)
          discuss.stopForItem(item.id)
          store.putItem({
            ...item,
            status: "withdrawn",
            withdrawnReason: "Cleared stale attention item",
            withdrawnAt: new Date(now).toISOString(),
            updatedAt: now,
          })
          cleared += 1
        }
      }
      if (cleared > 0) await emitChanged({ sessionID: rootID, reason: "withdrawn" })
      return { cleared }
    },

    answer: async (rawInput) => {
      const input = rawInput as { sessionID: string; itemID: string; answer: string; typed?: boolean }
      const { rootID } = await resolveRootSession(input.sessionID)
      const text = input.answer.trim()
      if (!text) return { ok: false, error: "Answer cannot be empty." }
      return deliverAnswer({
        rootID,
        itemID: input.itemID,
        answerText: text,
        typed: input.typed === true,
        fromChat: false,
      })
    },

    batchAck: async (rawInput) => {
      const { sessionID } = rawInput as { sessionID: string }
      const { rootID } = await resolveRootSession(sessionID)
      const ackItems = store.listOpen(rootID).filter((i) => i.kind === "ack" && i.reversible !== false)
      let acked = 0
      const errors: string[] = []
      for (const item of ackItems) {
        const res = await deliverAnswer({
          rootID,
          itemID: item.id,
          answerText: item.options[0] ?? "Acknowledge",
          typed: false,
          fromChat: false,
        })
        if (res.ok) acked += 1
        else if (res.error) errors.push(`${item.id}: ${res.error}`)
      }
      return { acked, errors }
    },

    snooze: async (rawInput) => {
      const { sessionID, itemID } = rawInput as { sessionID: string; itemID: string }
      const { rootID } = await resolveRootSession(sessionID)
      const item = store.getItem(rootID, itemID)
      if (!item || item.status !== "open") return { ok: false }
      store.putItem({ ...item, snoozedAt: Date.now(), updatedAt: Date.now() })
      await emitChanged({ sessionID: rootID, reason: "snoozed", itemID })
      return { ok: true }
    },

    dismiss: async (rawInput) => {
      const { sessionID, itemID, reason } = rawInput as { sessionID: string; itemID: string; reason?: string }
      const { rootID } = await resolveRootSession(sessionID)
      const item = store.getItem(rootID, itemID)
      if (!item || item.status !== "open") return { ok: false }
      clearPendingClose(rootID, itemID)
      discuss.stopForItem(itemID)
      const now = Date.now()
      store.putItem({
        ...item,
        status: "withdrawn",
        withdrawnReason: reason?.trim() || "Dismissed by user",
        withdrawnAt: new Date(now).toISOString(),
        updatedAt: now,
      })
      await emitChanged({ sessionID: rootID, reason: "withdrawn", itemID })
      return { ok: true }
    },

    sendChat: async (rawInput) => {
      const input = rawInput as { sessionID: string; itemID: string; text: string; explainSimply?: boolean }
      const { rootID } = await resolveRootSession(input.sessionID)
      const text = (input.explainSimply ? EXPLAIN_SIMPLY_USER_TEXT : input.text).trim()
      if (!text) return { ok: false, error: "Message is empty." }
      if (text.length > CHAT_MESSAGE_CHARS) {
        return { ok: false, error: `Chat message exceeds ${CHAT_MESSAGE_CHARS} characters.` }
      }
      const item = store.getItem(rootID, input.itemID)
      if (!item || item.status !== "open") return { ok: false, error: "Item is not open." }

      const now = Date.now()
      const lastYou = [...chatOf(store.getChat(rootID), item.id)].reverse().find((m) => m.kind === "you")
      if (lastYou && lastYou.status !== "failed" && lastYou.text === text && now - lastYou.at < 1500) {
        return { ok: true, messageID: lastYou.id }
      }
      if (clearPendingClose(rootID, item.id)) {
        void emitChanged({ sessionID: rootID, reason: "closing", itemID: item.id })
      }
      const msg: ChatMessage = {
        id: messageId(now),
        kind: "you",
        itemID: item.id,
        text,
        at: now,
        status: "queued",
      }
      updateChatList(rootID, (list) => [...list, msg])
      void enqueueDiscuss(rootID, item.id, msg.id).catch(() => undefined)
      return { ok: true, messageID: msg.id }
    },

    retryChat: async (rawInput) => {
      const { sessionID, messageID } = rawInput as { sessionID: string; messageID: string }
      const { rootID } = await resolveRootSession(sessionID)
      const owner = store
        .getChat(rootID)
        .find((m): m is Extract<ChatMessage, { kind: "you" }> => m.id === messageID && m.kind === "you")
      if (!owner) return { ok: false }
      setOwnMessage(rootID, messageID, { status: "queued", since: Date.now(), reason: undefined })
      void enqueueDiscuss(rootID, owner.itemID, messageID).catch(() => undefined)
      return { ok: true }
    },

    cancelChat: async (rawInput) => {
      const { sessionID, itemID, messageID } = rawInput as { sessionID: string; itemID: string; messageID?: string }
      const { rootID } = await resolveRootSession(sessionID)
      store.syncSessionFromDisk(rootID)
      if (messageID) {
        const target = store
          .getChat(rootID)
          .find((m): m is Extract<ChatMessage, { kind: "you" }> => m.id === messageID && m.kind === "you")
        if (target?.status === "answered") {
          void emitChanged({ sessionID: rootID, reason: "chat", itemID })
          return { ok: true }
        }
        if (!target) return { ok: true }
        if (target.status === "thinking") discuss.stopForOwner(itemID, messageID)
        if (target.status === "thinking" || target.status === "queued" || target.status === "failed") {
          setLiveActivity(rootID, messageID, undefined)
          updateChatList(rootID, (list) => list.filter((m) => m.id !== messageID))
        }
        return { ok: true }
      }
      discuss.stopForItem(itemID)
      return { ok: true }
    },

    pause: async (rawInput) => {
      const input = rawInput as { sessionID: string; action?: unknown; minutes?: unknown; reason?: unknown }
      const { rootID } = await resolveRootSession(input.sessionID)
      const result = await runPauseAction(rootID, {
        action: input.action,
        minutes: input.minutes,
        reason: input.reason,
      })
      return { ok: result.ok, pause: result.pause, message: result.message }
    },

    undoClose: async (rawInput) => {
      const { sessionID } = rawInput as { sessionID: string }
      const { rootID } = await resolveRootSession(sessionID)
      const undone = clearPendingClose(rootID)
      if (undone) await emitChanged({ sessionID: rootID, reason: "closing" })
      return { ok: undone }
    },
  })

  // ── 2. Native Agent Tools (attention_post / update / withdraw / list) ──────
  const toolReg = await ctx.tool.transform((editor) => {
    editor.namespace({
      name: "attention",
      description: "Non-blocking human attention queue (decisions, approvals, human actions, important acknowledgments).",
    })

    editor.add({
      name: "post",
      description:
        "Post an item to the Attention side panel when something genuinely requires the user's decision, approval, human-only action, or explicit acknowledgment. Keep working on independent tasks afterward.",
      options: { namespace: "attention", codemode: false },
      input: {
        type: "object",
        properties: {
          id: { type: "string", description: "Unique lowercase kebab-case slug (e.g. deploy-staging, choose-auth)." },
          kind: {
            type: "string",
            enum: ["decision", "approval", "action", "ack"],
            description: "decision=tradeoff choice; approval=risky/irreversible/external gate; action=only the human can do it; ack=important FYI/caveat that must be acknowledged.",
          },
          urgency: {
            type: "string",
            enum: ["blocking", "normal", "low"],
            description: "blocking=work cannot continue without this; normal=standard priority; low=can wait.",
          },
          title: { type: "string", description: "Crisp one-line headline/question (max 160 chars)." },
          plainSummary: {
            type: "string",
            description: "1-2 plain, jargon-free sentences explaining what is needed and why it matters.",
          },
          details: { type: "string", description: "Optional deeper technical context (collapsed by default in UI)." },
          impact: { type: "string", description: "Short line describing concrete consequences or blast radius." },
          reversible: { type: "boolean", description: "Set false for irreversible/destructive/external actions." },
          options: {
            type: "array",
            items: { type: "string" },
            description: "Up to 9 concise answer choices. For kind='ack', defaults to ['Acknowledge']. Empty [] for free-text.",
          },
          recommended: { type: "number", description: "0-based index of your recommended option." },
          allowCustom: { type: "boolean", description: "Allow typed custom answer/override (default true)." },
          defaultAction: { type: "string", description: "What happens while waiting or if deferred." },
        },
        required: ["id", "title", "plainSummary"],
        additionalProperties: false,
      },
      execute: async (raw, toolCtx) => {
        const activePause = store.getActivePause(Date.now())
        if (activePause) return { content: pausedMessage(activePause) }
        const input = raw as Record<string, unknown>
        const { rootID, isChild, agent } = await resolveRootSession(toolCtx.sessionID)
        const existing = store.getItem(rootID, String(input.id ?? "").trim())
        if (existing) {
          return {
            content: `Item "${existing.id}" already exists (status: ${existing.status}). Use attention_update to edit an open item or pick a new unique id.`,
          }
        }
        const postIdentity = await currentIdentity(toolCtx.sessionID)
        const validated = validateNewItem(
          {
            id: String(input.id ?? ""),
            sessionID: toolCtx.sessionID,
            rootSessionID: rootID,
            originAgent: isChild ? (toolCtx.agent || agent || "subagent") : undefined,
            projectID: postIdentity.projectID,
            directory: postIdentity.directory,
            canonical: postIdentity.canonical,
            kind: typeof input.kind === "string" ? input.kind : undefined,
            urgency: typeof input.urgency === "string" ? input.urgency : undefined,
            title: String(input.title ?? ""),
            plainSummary: typeof input.plainSummary === "string" ? input.plainSummary : undefined,
            details: typeof input.details === "string" ? input.details : undefined,
            impact: typeof input.impact === "string" ? input.impact : undefined,
            reversible: typeof input.reversible === "boolean" ? input.reversible : undefined,
            options: input.options,
            recommended: typeof input.recommended === "number" ? input.recommended : undefined,
            allowCustom: typeof input.allowCustom === "boolean" ? input.allowCustom : undefined,
            defaultAction: typeof input.defaultAction === "string" ? input.defaultAction : undefined,
          },
          Date.now(),
        )
        if (!validated.ok) return { content: `Invalid attention item: ${validated.error}` }
        store.putItem(validated.item)
        let posted = postedIdsInTurn.get(toolCtx.sessionID)
        if (!posted) {
          posted = new Set<string>()
          postedIdsInTurn.set(toolCtx.sessionID, posted)
        }
        posted.add(validated.item.id)
        await emitChanged({
          sessionID: rootID,
          reason: "posted",
          itemID: validated.item.id,
          title: validated.item.title,
          urgency: validated.item.urgency,
          kind: validated.item.kind,
        })
        return {
          content: `Posted to Attention panel: [${validated.item.urgency}/${validated.item.kind}] ${validated.item.id} — "${validated.item.title}". Continue with any work that does not depend on this answer.`,
        }
      },
    })

    editor.add({
      name: "pause",
      description:
        "Pause or resume the Attention queue globally across sessions (e.g. when the user is away from desktop or on phone UI where the Attention panel is not visible). Pausing routes all questions, decisions, approvals, actions, and acknowledgments to normal chat for at least 30 minutes (default 30), and can be stopped immediately at any time with action='resume'.",
      options: { namespace: "attention", codemode: false },
      input: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["pause", "resume", "status"], description: "pause (default), resume, or status." },
          minutes: { type: "number", description: "Duration in minutes (default 30, minimum 30, max 1440). Only used when action='pause'." },
          reason: { type: "string", description: "Optional short reason for pausing." },
        },
        additionalProperties: false,
      },
      execute: async (raw, toolCtx) => {
        const input = (raw ?? {}) as { action?: unknown; minutes?: unknown; reason?: unknown }
        const { rootID } = await resolveRootSession(toolCtx.sessionID)
        const result = await runPauseAction(rootID, input)
        return { content: result.message }
      },
    })

    editor.add({
      name: "update",
      description: "Clarify or append newly discovered facts to an already open Attention item instead of posting a duplicate.",
      options: { namespace: "attention", codemode: false },
      input: {
        type: "object",
        properties: {
          id: { type: "string", description: "Existing open item id." },
          title: { type: "string" },
          plainSummary: { type: "string" },
          details: { type: "string", description: "Replace details text." },
          appendDetails: { type: "string", description: "Append new information to existing details." },
          impact: { type: "string" },
          urgency: { type: "string", enum: ["blocking", "normal", "low"] },
          options: { type: "array", items: { type: "string" } },
          recommended: { type: "number" },
          defaultAction: { type: "string" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      execute: async (raw, toolCtx) => {
        const input = raw as Record<string, unknown>
        const { rootID } = await resolveRootSession(toolCtx.sessionID)
        const id = String(input.id ?? "").trim()
        const existing = store.getItem(rootID, id)
        if (!existing) return { content: `No item "${id}" found in this session.` }
        if (existing.status !== "open") return { content: `Item "${id}" is already ${existing.status} and cannot be updated.` }
        const updated = applyItemUpdate(existing, input, Date.now())
        store.putItem(updated)
        await emitChanged({ sessionID: rootID, reason: "updated", itemID: updated.id, title: updated.title })
        return { content: `Updated open Attention item "${updated.id}".` }
      },
    })

    editor.add({
      name: "withdraw",
      description: "Withdraw an open Attention item that became unnecessary or moot. Withdrawn items leave the panel immediately and send nothing.",
      options: { namespace: "attention", codemode: false },
      input: {
        type: "object",
        properties: {
          id: { type: "string", description: "Open item id to withdraw." },
          reason: { type: "string", description: "One-line explanation of why it is no longer needed." },
        },
        required: ["id", "reason"],
        additionalProperties: false,
      },
      execute: async (raw, toolCtx) => {
        const input = raw as { id: string; reason: string }
        const { rootID } = await resolveRootSession(toolCtx.sessionID)
        const id = String(input.id ?? "").trim()
        const existing = store.getItem(rootID, id)
        if (!existing) return { content: `No item "${id}" found.` }
        if (existing.status !== "open") return { content: `Item "${id}" is already ${existing.status}.` }
        clearPendingClose(rootID, id)
        discuss.stopForItem(id)
        const now = Date.now()
        store.putItem({
          ...existing,
          status: "withdrawn",
          withdrawnReason: String(input.reason ?? "").trim() || "No longer needed",
          withdrawnAt: new Date(now).toISOString(),
          updatedAt: now,
        })
        await emitChanged({ sessionID: rootID, reason: "withdrawn", itemID: id })
        return { content: `Withdrew Attention item "${id}".` }
      },
    })

    editor.add({
      name: "list",
      description: "List Attention items in the current session (open, answered, or all).",
      options: { namespace: "attention", codemode: false },
      input: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["open", "answered", "all"] },
        },
        additionalProperties: false,
      },
      execute: async (raw, toolCtx) => {
        const status = (raw as { status?: string })?.status ?? "open"
        const { rootID } = await resolveRootSession(toolCtx.sessionID)
        const items =
          status === "open"
            ? store.listOpen(rootID)
            : status === "answered"
              ? store.listClosed(rootID)
              : store.listAll(rootID)
        if (items.length === 0) {
          return { content: status === "all" ? "No Attention items in this session." : `No ${status} Attention items in this session.` }
        }
        const lines = items.map(
          (i) =>
            `- [${i.status} · ${i.urgency}/${i.kind}] ${i.id}: ${i.title}${i.answer ? ` → ${i.answer}` : ""}`,
        )
        return { content: lines.join("\n") }
      },
    })
  })

  // ── 3. Context Hook (main protocol + DISCUSS sandbox prompt & tool pruning) ─
  const contextHookReg = await ctx.session.hook("context", async (event) => {
    const discussMeta = discuss.activeSessions.get(event.sessionID)
    if (discussMeta) {
      discussMeta.turnsUsed += 1
      // Replace system instructions with strict DISCUSS reasoning-partner prompt
      event.system.length = 0
      event.system.push({ type: "text", text: discussMeta.systemPrompt })
      // Prune all non-read-only tools from the model's visible schema
      for (const toolName of Object.keys(event.tools)) {
        if (!isToolAllowedInDiscussSchema(toolName)) delete event.tools[toolName]
      }
      // Enforce turn budget by stripping tools on the final allowed turn so model must reply with text
      if (discussMeta.turnsUsed >= discussMeta.maxTurns) {
        for (const toolName of Object.keys(event.tools)) delete event.tools[toolName]
        event.system.push({
          type: "text",
          text: "You have reached your step limit for this reply. Write your concise final answer now with what you already verified.",
        })
      }
      return
    }

    const { rootID } = await resolveRootSession(event.sessionID)
    const open = store.listOpen(rootID)
    const silentAcks = store
      .listClosed(rootID)
      .filter((i) => i.silentAck === true)
      .slice(0, 10)
    event.system.push({ type: "text", text: protocolText(open, silentAcks, store.getActivePause(Date.now())) })
  })

  // ── 4. Read-Only Enforcement Hooks for DISCUSS Scratch Sessions ────────────
  const permHookReg = await ctx.permission.hook("evaluate", async (event) => {
    if (!discuss.activeSessions.has(event.sessionID)) return
    const action = event.action
    if (action === "edit" || action === "write" || action === "subagent") {
      event.effect = "deny"
      event.message = `Read-only DISCUSS chat refuses "${action}".`
      return
    }
    if (action === "read" || action === "grep" || action === "glob") {
      const worktrees = await discuss.getAllowedWorktrees()
      for (const resource of event.resources) {
        const res = checkReadOnlyTool(action, { path: resource }, worktrees)
        if (!res.allow) {
          event.effect = "deny"
          event.message = res.reason
          return
        }
      }
      event.effect = "allow"
      return
    }
    if (action === "shell") {
      const worktrees = await discuss.getAllowedWorktrees()
      for (const resource of event.resources) {
        const res = checkReadOnlyTool("shell", { command: resource }, worktrees)
        if (!res.allow) {
          event.effect = "deny"
          event.message = res.reason
          return
        }
      }
      event.effect = "allow"
      return
    }
    if (action === "websearch" || action === "webfetch") {
      event.effect = "allow"
      return
    }
    // Never prompt the user from a DISCUSS scratch session
    if (event.effect === "ask") {
      event.effect = "deny"
      event.message = `Read-only DISCUSS chat cannot prompt for "${action}".`
    }
  })

  const toolBeforeReg = await ctx.tool.hook("execute.before", async (event) => {
    if (!discuss.activeSessions.has(event.sessionID)) return
    const worktrees = await discuss.getAllowedWorktrees()
    const check = checkReadOnlyTool(event.tool, event.input, worktrees)
    if (!check.allow) {
      throw new Error(check.reason)
    }
    discuss.observeToolCall(event.sessionID, event.tool, event.input)
  })

  // ── 5. Idle Attention Catcher (surfaces buried questions/caveats on idle) ──
  const idleHookReg = await ctx.session.hook("experimental.idle", async (event) => {
    if (!options.idleCatcher.enabled) return
    if (discuss.activeSessions.has(event.sessionID)) return
    // Don't interrupt while background work (subagents/shells) is still running
    if (event.background.length > 0) return

    const newlyPostedIds = postedIdsInTurn.get(event.sessionID)
    postedIdsInTurn.delete(event.sessionID)

    // Skip subagent child sessions for idle-catching (they report to their parent, not the user)
    const { rootID, isChild } = await resolveRootSession(event.sessionID)
    if (isChild) return

    const pause = store.getActivePause(Date.now())
    const allowNewCapture = (!newlyPostedIds || newlyPostedIds.size === 0) && !pause
    const openItems = store.listOpen(rootID).filter((i) => !newlyPostedIds?.has(i.id))
    if (pause && openItems.length === 0) return
    if (!allowNewCapture && openItems.length === 0) return

    try {
      const messages = await ctx.session.context({ sessionID: event.sessionID })
      const lastAssistant = [...messages].reverse().find((m) => m.type === "assistant")
      if (!lastAssistant || lastAssistant.type !== "assistant") return
      if (caughtMessageIds.has(lastAssistant.id)) return
      caughtMessageIds.add(lastAssistant.id)

      const assistantText = lastAssistant.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text.trim())
        .filter(Boolean)
        .join("\n\n")

      const lastUser = [...messages].reverse().find((m) => m.type === "user") as
        | { type: "user"; text?: string; content?: unknown }
        | undefined
      let userText = ""
      if (lastUser) {
        if (typeof lastUser.text === "string") {
          userText = lastUser.text.trim()
        } else if (Array.isArray(lastUser.content)) {
          userText = lastUser.content
            .filter(
              (p): p is { type: "text"; text: string } =>
                typeof p === "object" &&
                p !== null &&
                (p as { type?: unknown }).type === "text" &&
                typeof (p as { text?: unknown }).text === "string",
            )
            .map((p) => p.text.trim())
            .filter(Boolean)
            .join("\n\n")
        }
      }

      const reconciled = await reconcileOnIdle({
        ctx,
        sessionID: event.sessionID,
        userText,
        assistantText,
        openItems,
        allowNewCapture,
        modelSpec: options.idleCatcher.model,
        minChars: options.idleCatcher.minChars,
      })

      for (const w of reconciled.withdraw) {
        const existing = store.getItem(rootID, w.id)
        if (!existing || existing.status !== "open" || newlyPostedIds?.has(w.id)) continue
        clearPendingClose(rootID, w.id)
        discuss.stopForItem(w.id)
        const now = Date.now()
        store.putItem({
          ...existing,
          status: "withdrawn",
          withdrawnReason: w.reason,
          withdrawnAt: new Date(now).toISOString(),
          updatedAt: now,
        })
        await emitChanged({ sessionID: rootID, reason: "withdrawn", itemID: w.id })
      }

      if (!allowNewCapture || !reconciled.capture) return
      const caught = reconciled.capture

      // Ensure unique ID within the session
      let finalId = caught.id
      let suffix = 2
      while (store.getItem(rootID, finalId)) {
        finalId = `${caught.id.slice(0, 58)}-${suffix}`
        suffix += 1
      }

      const catchIdentity = await currentIdentity(event.sessionID)
      const validated = validateNewItem(
        {
          id: finalId,
          sessionID: event.sessionID,
          rootSessionID: rootID,
          projectID: catchIdentity.projectID,
          directory: catchIdentity.directory,
          canonical: catchIdentity.canonical,
          kind: caught.kind,
          urgency: caught.urgency,
          title: caught.title,
          plainSummary: caught.plainSummary,
          details: assistantText.slice(0, 1500),
          impact: caught.impact,
          reversible: caught.reversible,
          options: caught.options,
          recommended: caught.recommended,
          allowCustom: true,
          autoCaptured: true,
        },
        Date.now(),
      )
      if (!validated.ok) return

      store.putItem(validated.item)
      await emitChanged({
        sessionID: rootID,
        reason: "posted",
        itemID: validated.item.id,
        title: validated.item.title,
        urgency: validated.item.urgency,
        kind: validated.item.kind,
      })
    } catch {
      // Idle catcher is strictly best-effort and must never disrupt the session
    }
  })

  // ── 6. Background Event Listener (track session titles & DISCUSS tools) ────
  const eventAbort = new AbortController()
  void (async () => {
    try {
      for await (const ev of ctx.event.subscribe({
        types: ["session.renamed", "session.created", "session.deleted"],
        signal: eventAbort.signal,
      })) {
        if (ev.type === "session.renamed" || ev.type === "session.created") {
          const d = ev.data as { sessionID?: string; id?: string; title?: string; session?: { id?: string; title?: string } }
          const sid = d.sessionID ?? d.session?.id ?? d.id
          const title = d.title ?? d.session?.title
          if (sid) sessionMetaCache.delete(sid)
          if (sid && title) store.setSessionTitle(sid, title)
        } else if (ev.type === "session.deleted") {
          const d = ev.data as { sessionID?: string; id?: string; session?: { id?: string } }
          const sid = d.sessionID ?? d.session?.id ?? d.id
          if (sid) {
            sessionMetaCache.delete(sid)
            clearPendingClose(sid)
            rootCache.delete(sid)
          }
        }
      }
    } catch {
      // stream aborted on cleanup
    }
  })()

  return async () => {
    eventAbort.abort()
    discuss.stopAll()
    for (const timer of closeTimersByRoot.values()) clearTimeout(timer)
    closeTimersByRoot.clear()
    await Promise.allSettled([
      rpcReg.dispose(),
      toolReg.dispose(),
      contextHookReg.dispose(),
      permHookReg.dispose(),
      toolBeforeReg.dispose(),
      idleHookReg.dispose(),
    ])
  }
}

export default Plugin.define({
  id: "attention",
  setup: setupAttention,
})
