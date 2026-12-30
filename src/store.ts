import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import type { ChatMessage, OtherSessionSummary, PauseState, QueueItem } from "./types.js"
import { ANSWER_LOG, answerLogLine, byPriority, redactSecrets } from "./queue.js"
import type { AnswerRecord } from "./queue.js"
import { CHAT_KEEP_MESSAGES, CHAT_KEEP_MS } from "./chat.js"

interface StoredChatFile {
  at: number
  messages: ChatMessage[]
}

// ponytail: inode+mtimeNs+ctimeNs+size signature; rename-based writes change inode/ctime so stat-only checks catch same-length rewrites.
function fileSig(filePath: string): string | undefined {
  try {
    const s = statSync(filePath, { bigint: true })
    return `${s.ino}:${s.mtimeNs}:${s.ctimeNs}:${s.size}`
  } catch {
    return undefined
  }
}

export function resolveQueueDir(configured?: string): string {
  const raw = typeof configured === "string" ? configured.trim().replace(/\/+$/, "") : ""
  if (raw !== "") {
    if (raw.startsWith("~/")) return join(homedir(), raw.slice(2))
    return raw
  }
  const xdg = process.env.XDG_DATA_HOME?.trim()
  const base = xdg && xdg !== "" ? xdg : join(homedir(), ".local", "share")
  return join(base, "opencode", "attention")
}

// ponytail: simple synchronous JSON file store per root session + append-only 0600 JSONL audit log.
// No SQLite dependency needed for tens of small JSON items per session.
export class AttentionStore {
  readonly rootDir: string
  private readonly itemsByRoot = new Map<string, Map<string, QueueItem>>()
  private readonly chatByRoot = new Map<string, StoredChatFile>()
  private readonly titlesByRoot = new Map<string, string>()
  private titlesSig: string | undefined
  private readonly chatSigByRoot = new Map<string, string>()
  private readonly itemSigsByRoot = new Map<string, Map<string, { sig: string; itemID: string }>>()
  private pauseCache: PauseState | null = null
  private pauseSig: string | undefined

  constructor(rootDir: string) {
    this.rootDir = rootDir
    mkdirSync(rootDir, { recursive: true, mode: 0o700 })
    this.loadAllFromDisk()
  }

  private sessionDir(rootSessionID: string): string {
    return join(this.rootDir, rootSessionID)
  }

  private itemPath(rootSessionID: string, itemID: string): string {
    return join(this.sessionDir(rootSessionID), `${itemID}.json`)
  }

  private chatPath(rootSessionID: string): string {
    return join(this.sessionDir(rootSessionID), "_chat.json")
  }

  private titlesPath(): string {
    return join(this.rootDir, "_titles.json")
  }

  private pausePath(): string {
    return join(this.rootDir, "_pause.json")
  }

  private syncPauseFromDisk(): void {
    const path = this.pausePath()
    const sig = fileSig(path)
    if (sig === undefined) {
      this.pauseCache = null
      this.pauseSig = undefined
      return
    }
    if (sig === this.pauseSig) return
    try {
      const raw: unknown = JSON.parse(readFileSync(path, "utf8"))
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        this.pauseCache = null
        return
      }
      const rec = raw as Record<string, unknown>
      const until = rec.until
      if (typeof until !== "number" || !Number.isFinite(until)) {
        this.pauseCache = null
        return
      }
      const pausedAt = typeof rec.pausedAt === "number" && Number.isFinite(rec.pausedAt) ? rec.pausedAt : 0
      const durationMinutes =
        typeof rec.durationMinutes === "number" && Number.isFinite(rec.durationMinutes)
          ? rec.durationMinutes
          : Math.max(0, Math.ceil((until - pausedAt) / 60000))
      this.pauseCache = {
        until,
        pausedAt,
        durationMinutes,
        ...(typeof rec.reason === "string" && rec.reason ? { reason: rec.reason } : {}),
      }
      this.pauseSig = sig
    } catch {
      // ponytail: malformed _pause.json means not paused; sig left unchanged so next sync retries.
      this.pauseCache = null
    }
  }

  getActivePause(now = Date.now()): PauseState | null {
    this.syncPauseFromDisk()
    if (!this.pauseCache) return null
    if (this.pauseCache.until <= now) {
      try {
        rmSync(this.pausePath(), { force: true })
      } catch {
        // best-effort expiry cleanup
      }
      this.pauseCache = null
      this.pauseSig = undefined
      return null
    }
    return { ...this.pauseCache }
  }

  setPause(pause: PauseState): void {
    const clean: PauseState = {
      until: pause.until,
      pausedAt: pause.pausedAt,
      durationMinutes: pause.durationMinutes,
      ...(typeof pause.reason === "string" && pause.reason ? { reason: pause.reason } : {}),
    }
    this.pauseCache = { ...clean }
    const path = this.pausePath()
    this.writeJson(path, clean)
    const sig = fileSig(path)
    if (sig !== undefined) this.pauseSig = sig
  }

  clearPause(): boolean {
    this.syncPauseFromDisk()
    const wasActive = this.pauseCache !== null && this.pauseCache.until > Date.now()
    try {
      rmSync(this.pausePath(), { force: true })
    } catch {
      // best-effort removal
    }
    this.pauseCache = null
    this.pauseSig = undefined
    return wasActive
  }

  private parseItemFile(full: string, entry: string): QueueItem | undefined {
    try {
      const raw = JSON.parse(readFileSync(full, "utf8")) as Partial<QueueItem>
      if (typeof raw?.id === "string" && typeof raw?.title === "string" && typeof raw?.status === "string") {
        return {
          id: raw.id,
          sessionID: typeof raw.sessionID === "string" ? raw.sessionID : entry,
          rootSessionID: typeof raw.rootSessionID === "string" ? raw.rootSessionID : entry,
          ...(typeof raw.originAgent === "string" ? { originAgent: raw.originAgent } : {}),
          ...(typeof raw.projectID === "string" ? { projectID: raw.projectID } : {}),
          ...(typeof raw.directory === "string" ? { directory: raw.directory } : {}),
          ...(typeof raw.canonical === "string" ? { canonical: raw.canonical } : {}),
          kind: raw.kind ?? "decision",
          urgency: raw.urgency ?? "normal",
          title: raw.title,
          plainSummary: typeof raw.plainSummary === "string" ? raw.plainSummary : "",
          details: typeof raw.details === "string" ? raw.details : "",
          ...(typeof raw.impact === "string" ? { impact: raw.impact } : {}),
          ...(typeof raw.reversible === "boolean" ? { reversible: raw.reversible } : {}),
          options: Array.isArray(raw.options) ? raw.options.filter((x): x is string => typeof x === "string") : [],
          ...(typeof raw.recommended === "number" ? { recommended: raw.recommended } : {}),
          allowCustom: typeof raw.allowCustom === "boolean" ? raw.allowCustom : true,
          ...(typeof raw.defaultAction === "string" ? { defaultAction: raw.defaultAction } : {}),
          ...(raw.autoCaptured === true ? { autoCaptured: true } : {}),
          status: raw.status,
          createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
          updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
          ...(typeof raw.snoozedAt === "number" ? { snoozedAt: raw.snoozedAt } : {}),
          ...(typeof raw.answer === "string" ? { answer: raw.answer } : {}),
          ...(typeof raw.answeredAt === "string" ? { answeredAt: raw.answeredAt } : {}),
          ...(raw.closedFromChat === true ? { closedFromChat: true } : {}),
          ...(raw.silentAck === true ? { silentAck: true } : {}),
          ...(typeof raw.withdrawnReason === "string" ? { withdrawnReason: raw.withdrawnReason } : {}),
          ...(typeof raw.withdrawnAt === "string" ? { withdrawnAt: raw.withdrawnAt } : {}),
        }
      }
    } catch {
      // ignore unreadable item file
    }
    return undefined
  }

  private syncTitlesFromDisk(): void {
    const path = this.titlesPath()
    const sig = fileSig(path)
    if (sig === undefined) {
      this.titlesByRoot.clear()
      this.titlesSig = undefined
      return
    }
    if (sig === this.titlesSig) return
    try {
      const raw: unknown = JSON.parse(readFileSync(path, "utf8"))
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return
      const next = new Map<string, string>()
      for (const [rootID, title] of Object.entries(raw)) {
        if (typeof title === "string" && title.trim()) next.set(rootID, title.trim())
      }
      this.titlesByRoot.clear()
      for (const [k, v] of next) this.titlesByRoot.set(k, v)
      this.titlesSig = sig
    } catch {
      // ponytail: corrupt/partial write keeps cached titles and retries next sync (sig left unchanged).
    }
  }

  private syncChatFromDisk(rootSessionID: string): void {
    const path = this.chatPath(rootSessionID)
    const sig = fileSig(path)
    if (sig === undefined) {
      this.chatByRoot.delete(rootSessionID)
      this.chatSigByRoot.delete(rootSessionID)
      return
    }
    if (sig === this.chatSigByRoot.get(rootSessionID)) return
    const parsed = this.readChatFile(path)
    if (!parsed) return // keep previous cache; sig unchanged so next sync retries
    if (Date.now() - parsed.at > CHAT_KEEP_MS) {
      try {
        rmSync(path, { force: true })
      } catch {
        // ignore prune error
      }
      this.chatByRoot.delete(rootSessionID)
      this.chatSigByRoot.delete(rootSessionID)
      return
    }
    this.chatByRoot.set(rootSessionID, parsed)
    this.chatSigByRoot.set(rootSessionID, sig)
  }

  private syncItemsFromDisk(rootSessionID: string): void {
    const dir = this.sessionDir(rootSessionID)
    let files: string[]
    try {
      files = readdirSync(dir)
    } catch {
      this.itemsByRoot.delete(rootSessionID)
      this.itemSigsByRoot.delete(rootSessionID)
      return
    }
    let map = this.itemsByRoot.get(rootSessionID)
    if (!map) {
      map = new Map()
      this.itemsByRoot.set(rootSessionID, map)
    }
    let sigs = this.itemSigsByRoot.get(rootSessionID)
    if (!sigs) {
      sigs = new Map()
      this.itemSigsByRoot.set(rootSessionID, sigs)
    }
    const seen = new Set<string>()
    for (const file of files) {
      if (!file.endsWith(".json") || file === "_chat.json" || file.startsWith(".")) continue
      const full = join(dir, file)
      const sig = fileSig(full)
      if (sig === undefined) continue
      seen.add(file)
      if (sig === sigs.get(file)?.sig) continue
      const item = this.parseItemFile(full, rootSessionID)
      if (!item) continue // keep previous cache; sig unchanged so next sync retries
      const prev = sigs.get(file)
      if (prev && prev.itemID !== item.id) map.delete(prev.itemID)
      map.set(item.id, item)
      sigs.set(file, { sig, itemID: item.id })
    }
    for (const file of [...sigs.keys()]) {
      if (!seen.has(file)) {
        const entry = sigs.get(file)
        sigs.delete(file)
        if (entry) map.delete(entry.itemID)
      }
    }
    if (map.size === 0) this.itemsByRoot.delete(rootSessionID)
    if (sigs.size === 0) this.itemSigsByRoot.delete(rootSessionID)
  }

  syncSessionFromDisk(rootSessionID: string): void {
    this.syncTitlesFromDisk()
    this.syncChatFromDisk(rootSessionID)
    this.syncItemsFromDisk(rootSessionID)
  }

  private syncAllSessionsFromDisk(): void {
    this.syncTitlesFromDisk()
    let entries: string[]
    try {
      entries = readdirSync(this.rootDir)
    } catch {
      return
    }
    const roots = new Set<string>()
    for (const entry of entries) {
      if (entry === ANSWER_LOG || entry === "_titles.json" || entry === "_pause.json" || entry.startsWith(".")) continue
      roots.add(entry)
      this.syncItemsFromDisk(entry)
    }
    for (const rootID of [...this.itemsByRoot.keys(), ...this.itemSigsByRoot.keys()]) {
      if (!roots.has(rootID)) {
        this.itemsByRoot.delete(rootID)
        this.itemSigsByRoot.delete(rootID)
      }
    }
  }

  private loadAllFromDisk(): void {
    this.syncTitlesFromDisk()
    this.syncPauseFromDisk()
    let entries: string[]
    try {
      entries = readdirSync(this.rootDir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry === ANSWER_LOG || entry === "_titles.json" || entry === "_pause.json" || entry.startsWith(".")) continue
      this.syncChatFromDisk(entry)
      this.syncItemsFromDisk(entry)
    }
  }

  private readChatFile(path: string): StoredChatFile | undefined {
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<StoredChatFile>
      if (!raw || !Array.isArray(raw.messages)) return undefined
      return {
        at: typeof raw.at === "number" ? raw.at : 0,
        messages: raw.messages as ChatMessage[],
      }
    } catch {
      return undefined
    }
  }

  private writeJson(path: string, data: unknown): void {
    const dir = dirname(path)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // ponytail: atomic rename from same-dir dotfile — no half-written JSON across locations, guarantees 0o600, new inode/ctime each write.
    const tmp = join(dir, `.${basename(path)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`)
    try {
      writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, path)
    } catch (err) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // ignore cleanup error
      }
      throw err
    }
  }

  setSessionTitle(rootSessionID: string, title: string): void {
    this.syncTitlesFromDisk()
    const trimmed = title.trim()
    if (!trimmed || this.titlesByRoot.get(rootSessionID) === trimmed) return
    this.titlesByRoot.set(rootSessionID, trimmed)
    const path = this.titlesPath()
    this.writeJson(path, Object.fromEntries(this.titlesByRoot))
    const sig = fileSig(path)
    if (sig !== undefined) this.titlesSig = sig
    // ponytail: writeJson already guarantees 0o600 via rename; keep no extra chmod needed.
  }

  getItem(rootSessionID: string, itemID: string): QueueItem | undefined {
    this.syncItemsFromDisk(rootSessionID)
    return this.itemsByRoot.get(rootSessionID)?.get(itemID)
  }

  listOpen(rootSessionID: string): QueueItem[] {
    this.syncItemsFromDisk(rootSessionID)
    const map = this.itemsByRoot.get(rootSessionID)
    if (!map) return []
    return [...map.values()].filter((i) => i.status === "open").sort(byPriority)
  }

  listClosed(rootSessionID: string): QueueItem[] {
    this.syncItemsFromDisk(rootSessionID)
    const map = this.itemsByRoot.get(rootSessionID)
    if (!map) return []
    return [...map.values()]
      .filter((i) => i.status === "answered")
      .sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt))
  }

  listAll(rootSessionID: string): QueueItem[] {
    this.syncItemsFromDisk(rootSessionID)
    const map = this.itemsByRoot.get(rootSessionID)
    if (!map) return []
    return [...map.values()].sort(byPriority)
  }

  putItem(item: QueueItem): void {
    const safeItem: QueueItem = item.answer !== undefined ? { ...item, answer: redactSecrets(item.answer) } : item
    let map = this.itemsByRoot.get(safeItem.rootSessionID)
    if (!map) {
      map = new Map()
      this.itemsByRoot.set(safeItem.rootSessionID, map)
    }
    map.set(safeItem.id, safeItem)
    const path = this.itemPath(safeItem.rootSessionID, safeItem.id)
    this.writeJson(path, safeItem)
    const sig = fileSig(path)
    if (sig !== undefined) {
      let sigs = this.itemSigsByRoot.get(safeItem.rootSessionID)
      if (!sigs) {
        sigs = new Map()
        this.itemSigsByRoot.set(safeItem.rootSessionID, sigs)
      }
      sigs.set(`${safeItem.id}.json`, { sig, itemID: safeItem.id })
    }
  }

  otherSessionsWithOpen(excludeRootSessionID: string): OtherSessionSummary[] {
    this.syncAllSessionsFromDisk()
    const out: OtherSessionSummary[] = []
    for (const [rootID, map] of this.itemsByRoot) {
      if (rootID === excludeRootSessionID) continue
      let openCount = 0
      let blockingCount = 0
      let lastActivityAt: number | undefined
      for (const item of map.values()) {
        if (item.status === "open") {
          openCount += 1
          if (item.urgency === "blocking") blockingCount += 1
          const activityAt = item.updatedAt || item.createdAt
          if (lastActivityAt === undefined || activityAt > lastActivityAt) lastActivityAt = activityAt
        }
      }
      if (openCount > 0) {
        out.push({
          sessionID: rootID,
          title: this.titlesByRoot.get(rootID) ?? rootID.slice(0, 12),
          openCount,
          blockingCount,
          lastActivityAt,
        })
      }
    }
    return out.sort(
      (a, b) =>
        b.blockingCount - a.blockingCount ||
        b.openCount - a.openCount ||
        (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0),
    )
  }

  getChat(rootSessionID: string): ChatMessage[] {
    this.syncChatFromDisk(rootSessionID)
    return this.chatByRoot.get(rootSessionID)?.messages ?? []
  }

  setChat(rootSessionID: string, messages: ChatMessage[], now = Date.now()): void {
    const sanitized = messages.map((m): ChatMessage => (m.kind === "sent" ? { ...m, text: redactSecrets(m.text) } : m))
    const trimmed = sanitized.slice(-CHAT_KEEP_MESSAGES)
    const entry: StoredChatFile = { at: now, messages: trimmed }
    this.chatByRoot.set(rootSessionID, entry)
    const path = this.chatPath(rootSessionID)
    this.writeJson(path, entry)
    const sig = fileSig(path)
    if (sig !== undefined) this.chatSigByRoot.set(rootSessionID, sig)
  }

  /** Marks any in-flight chat messages from before a reload so they can be retried cleanly. */
  recoverChatOnReload(rootSessionID: string, skipIDs?: ReadonlySet<string>): string[] {
    const messages = this.getChat(rootSessionID)
    if (messages.length === 0) return []
    const toResume: string[] = []
    let changed = false
    const next = messages.map((m): ChatMessage => {
      if (skipIDs?.has(m.id)) return m
      if (m.kind !== "you" || (m.status !== "queued" && m.status !== "thinking")) return m
      changed = true
      if (m.resent) {
        return { ...m, status: "failed", reason: "Server reloaded while waiting. Press Retry." }
      }
      toResume.push(m.id)
      return { ...m, status: "queued", resent: true, since: Date.now() }
    })
    if (changed) this.setChat(rootSessionID, next)
    return toResume
  }

  appendAnswerLog(record: AnswerRecord): void {
    const safeRecord: AnswerRecord = {
      ...record,
      answer: redactSecrets(record.answer),
      ...(record.custom !== undefined ? { custom: redactSecrets(record.custom) } : {}),
    }
    const logPath = join(this.rootDir, ANSWER_LOG)
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 })
    const existed = existsSync(logPath)
    appendFileSync(logPath, answerLogLine(safeRecord), { mode: 0o600 })
    if (!existed) {
      try {
        chmodSync(logPath, 0o600)
      } catch {
        // best-effort permission tightening
      }
    }
  }
}
