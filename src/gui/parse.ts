import type {
  ChatMessage,
  ItemKind,
  ItemStatus,
  ItemUrgency,
  OtherSessionSummary,
  PauseState,
  PendingClose,
  QueueItem,
  SessionSnapshot,
} from "../types.js"

export interface ChangedEvent {
  sessionID: string
  reason: string
  itemID?: string
  title?: string
  urgency?: ItemUrgency
  kind?: ItemKind
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && value === value && value !== Infinity && value !== -Infinity

const isKind = (value: unknown): value is ItemKind =>
  value === "decision" || value === "approval" || value === "action" || value === "ack"

const isUrgency = (value: unknown): value is ItemUrgency =>
  value === "blocking" || value === "normal" || value === "low"

const isItemStatus = (value: unknown): value is ItemStatus =>
  value === "open" || value === "answered" || value === "withdrawn"

const isChatStatus = (value: unknown): value is Extract<ChatMessage, { kind: "you" }>["status"] =>
  value === "queued" || value === "thinking" || value === "answered" || value === "failed"

const stringArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const result: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string") return undefined
    result.push(entry)
  }
  return result
}

function parseQueueItem(value: unknown): QueueItem | undefined {
  if (!isRecord(value)) return undefined
  const options = stringArray(value.options)
  if (
    typeof value.id !== "string" ||
    typeof value.sessionID !== "string" ||
    typeof value.rootSessionID !== "string" ||
    !isKind(value.kind) ||
    !isUrgency(value.urgency) ||
    typeof value.title !== "string" ||
    !isItemStatus(value.status) ||
    !isNumber(value.createdAt) ||
    !isNumber(value.updatedAt) ||
    typeof value.allowCustom !== "boolean" ||
    options === undefined
  ) {
    return undefined
  }

  const item: QueueItem = {
    id: value.id,
    sessionID: value.sessionID,
    rootSessionID: value.rootSessionID,
    kind: value.kind,
    urgency: value.urgency,
    title: value.title,
    plainSummary: typeof value.plainSummary === "string" ? value.plainSummary : "",
    details: typeof value.details === "string" ? value.details : "",
    options,
    allowCustom: value.allowCustom,
    status: value.status,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  }
  if (typeof value.originAgent === "string") item.originAgent = value.originAgent
  if (typeof value.projectID === "string") item.projectID = value.projectID
  if (typeof value.directory === "string") item.directory = value.directory
  if (typeof value.canonical === "string") item.canonical = value.canonical
  if (typeof value.impact === "string") item.impact = value.impact
  if (typeof value.reversible === "boolean") item.reversible = value.reversible
  if (
    isNumber(value.recommended) &&
    Math.floor(value.recommended) === value.recommended &&
    value.recommended >= 0 &&
    value.recommended < options.length
  ) {
    item.recommended = value.recommended
  }
  if (typeof value.defaultAction === "string") item.defaultAction = value.defaultAction
  if (typeof value.autoCaptured === "boolean") item.autoCaptured = value.autoCaptured
  if (isNumber(value.snoozedAt)) item.snoozedAt = value.snoozedAt
  if (typeof value.answer === "string") item.answer = value.answer
  if (typeof value.answeredAt === "string") item.answeredAt = value.answeredAt
  if (typeof value.closedFromChat === "boolean") item.closedFromChat = value.closedFromChat
  if (typeof value.silentAck === "boolean") item.silentAck = value.silentAck
  if (typeof value.withdrawnReason === "string") item.withdrawnReason = value.withdrawnReason
  if (typeof value.withdrawnAt === "string") item.withdrawnAt = value.withdrawnAt
  return item
}

function parseChatMessage(value: unknown): ChatMessage | undefined {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.itemID !== "string" ||
    typeof value.text !== "string" ||
    !isNumber(value.at)
  ) {
    return undefined
  }

  if (value.kind === "you" && isChatStatus(value.status)) {
    return {
      id: value.id,
      kind: "you",
      itemID: value.itemID,
      text: value.text,
      at: value.at,
      status: value.status,
      ...(isNumber(value.since) ? { since: value.since } : {}),
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
      ...(typeof value.resent === "boolean" ? { resent: value.resent } : {}),
    }
  }

  if (value.kind === "assistant") {
    const checked = stringArray(value.checked)
    return {
      id: value.id,
      kind: "assistant",
      itemID: value.itemID,
      text: value.text,
      at: value.at,
      ...(typeof value.replyTo === "string" ? { replyTo: value.replyTo } : {}),
      ...(typeof value.model === "string" ? { model: value.model } : {}),
      ...(isNumber(value.seconds) ? { seconds: value.seconds } : {}),
      ...(checked ? { checked } : {}),
    }
  }

  if (
    value.kind === "sent" &&
    typeof value.title === "string" &&
    isNumber(value.count)
  ) {
    return {
      id: value.id,
      kind: "sent",
      itemID: value.itemID,
      title: value.title,
      text: value.text,
      at: value.at,
      count: value.count,
      ...(typeof value.silent === "boolean" ? { silent: value.silent } : {}),
      ...(typeof value.closedFromChat === "boolean" ? { closedFromChat: value.closedFromChat } : {}),
    }
  }

  return undefined
}

function parsePendingClose(value: unknown): PendingClose | undefined {
  if (
    !isRecord(value) ||
    typeof value.token !== "string" ||
    typeof value.itemID !== "string" ||
    typeof value.decision !== "string" ||
    typeof value.context !== "string" ||
    !isNumber(value.dueAt)
  ) {
    return undefined
  }
  return {
    token: value.token,
    itemID: value.itemID,
    decision: value.decision,
    context: value.context,
    dueAt: value.dueAt,
  }
}

function parseOtherSession(value: unknown): OtherSessionSummary | undefined {
  if (
    !isRecord(value) ||
    typeof value.sessionID !== "string" ||
    typeof value.title !== "string" ||
    !isNumber(value.openCount) ||
    !isNumber(value.blockingCount)
  ) {
    return undefined
  }
  return {
    sessionID: value.sessionID,
    title: value.title,
    openCount: value.openCount,
    blockingCount: value.blockingCount,
    ...(isNumber(value.lastActivityAt) ? { lastActivityAt: value.lastActivityAt } : {}),
  }
}

function parseArray<T>(value: unknown, parse: (entry: unknown) => T | undefined): T[] {
  if (!Array.isArray(value)) return []
  const result: T[] = []
  for (const entry of value) {
    const parsed = parse(entry)
    if (parsed !== undefined) result.push(parsed)
  }
  return result
}

function parsePause(value: unknown): PauseState | null {
  if (
    !isRecord(value) ||
    !isNumber(value.until) ||
    !isNumber(value.pausedAt) ||
    !isNumber(value.durationMinutes)
  ) {
    return null
  }
  return {
    until: value.until,
    pausedAt: value.pausedAt,
    durationMinutes: value.durationMinutes,
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
  }
}

export const activePause = (snapshot: SessionSnapshot | undefined, now: number): PauseState | undefined =>
  snapshot?.pause && snapshot.pause.until > now ? snapshot.pause : undefined

export function parseSnapshot(value: unknown): SessionSnapshot | undefined {
  if (!isRecord(value) || typeof value.sessionID !== "string") return undefined
  const liveActivity: Record<string, string> = {}
  if (isRecord(value.liveActivity)) {
    for (const [id, activity] of Object.entries(value.liveActivity)) {
      if (typeof activity === "string") liveActivity[id] = activity
    }
  }
  const pendingClose =
    value.pendingClose === null ? null : (parsePendingClose(value.pendingClose) ?? null)
  return {
    sessionID: value.sessionID,
    open: parseArray(value.open, parseQueueItem),
    closed: parseArray(value.closed, parseQueueItem),
    chat: parseArray(value.chat, parseChatMessage),
    pendingClose,
    pause: parsePause(value.pause),
    liveActivity,
    otherSessions: parseArray(value.otherSessions, parseOtherSession),
    ...(isNumber(value.staleOtherCount) ? { staleOtherCount: value.staleOtherCount } : {}),
    now: isNumber(value.now) ? value.now : Date.now(),
  }
}

export function parseChangedEvent(value: unknown): ChangedEvent | undefined {
  if (!isRecord(value) || typeof value.sessionID !== "string" || typeof value.reason !== "string") {
    return undefined
  }
  return {
    sessionID: value.sessionID,
    reason: value.reason,
    ...(typeof value.itemID === "string" ? { itemID: value.itemID } : {}),
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(isUrgency(value.urgency) ? { urgency: value.urgency } : {}),
    ...(isKind(value.kind) ? { kind: value.kind } : {}),
  }
}

export const errorMessage = (error: unknown): string => {
  if (isRecord(error)) {
    const msg = typeof error.message === "string" ? error.message : undefined
    const type = typeof error.type === "string" ? error.type : undefined
    if (msg && type && !msg.includes(type)) return `${msg} (${type})`
    if (msg) return msg
    if (type) return type
    try {
      return JSON.stringify(error)
    } catch {
      return "Unknown error"
    }
  }
  return String(error)
}
