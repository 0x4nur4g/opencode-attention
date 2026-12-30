/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import type { KeymapCommand, PanelInput } from "@opencode/plugin/tui/context"
import { SyntaxStyle } from "@opentui/core"
import type { BoxRenderable, InputRenderable, MouseEvent, Renderable, RGBA, ScrollBoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { For, Show, createEffect, createSignal, onCleanup, untrack, type Accessor, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { STARTER_PROMPTS, threadFor } from "./chat.js"
import { displayOptionLabel, isRiskyOption, isSameProject, successor } from "./queue.js"
import { AttentionRpc, subscribeChanged } from "./rpc.js"
import type {
  ChatMessage,
  ItemKind,
  ItemUrgency,
  OtherSessionSummary,
  PauseState,
  PendingClose,
  QueueItem,
  SessionSnapshot,
} from "./types.js"

const PANEL_NAME = "attention.panel"
type ViewMode = "focus" | "inbox"

interface UIState {
  snapshots: Record<string, SessionSnapshot>
  focusedItemID: Record<string, string>
  focusTab: Record<string, "decision" | "discuss">
  viewMode: Record<string, ViewMode>
  inboxCursor: Record<string, number>
  expandedDetails: Record<string, boolean>
  expandedMessages: Record<string, boolean>
  chatInput: Record<string, string>
  inputFocused: Record<string, boolean>
  panelFocused: Record<string, boolean>
  /** True ONLY after the user explicitly clicks inside the panel; prevents automatic focus stealing. */
  keyboardArmed: Record<string, boolean>
  now: number
}

interface ChangedEvent {
  sessionID: string
  reason: string
  itemID?: string
  title?: string
  urgency?: string
  kind?: string
}

type InboxEntry =
  | { kind: "open"; item: QueueItem }
  | { kind: "closed"; item: QueueItem }
  | { kind: "other"; other: OtherSessionSummary }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const finiteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value)

const optionalStrings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined

function readItem(value: unknown): QueueItem | undefined {
  if (!isRecord(value)) return undefined
  const { id, sessionID, rootSessionID, title, kind, urgency, status } = value
  if (
    typeof id !== "string" ||
    typeof sessionID !== "string" ||
    typeof rootSessionID !== "string" ||
    typeof title !== "string" ||
    (kind !== "decision" && kind !== "approval" && kind !== "action" && kind !== "ack") ||
    (urgency !== "blocking" && urgency !== "normal" && urgency !== "low") ||
    (status !== "open" && status !== "answered" && status !== "withdrawn") ||
    !Array.isArray(value.options)
  ) {
    return undefined
  }
  return {
    id,
    sessionID,
    rootSessionID,
    ...(typeof value.originAgent === "string" ? { originAgent: value.originAgent } : {}),
    ...(typeof value.projectID === "string" ? { projectID: value.projectID } : {}),
    ...(typeof value.directory === "string" ? { directory: value.directory } : {}),
    ...(typeof value.canonical === "string" ? { canonical: value.canonical } : {}),
    kind,
    urgency,
    title,
    plainSummary: typeof value.plainSummary === "string" ? value.plainSummary : "",
    details: typeof value.details === "string" ? value.details : "",
    ...(typeof value.impact === "string" ? { impact: value.impact } : {}),
    ...(typeof value.reversible === "boolean" ? { reversible: value.reversible } : {}),
    options: value.options.filter((option): option is string => typeof option === "string"),
    ...(finiteNumber(value.recommended) ? { recommended: value.recommended } : {}),
    allowCustom: typeof value.allowCustom === "boolean" ? value.allowCustom : true,
    ...(typeof value.defaultAction === "string" ? { defaultAction: value.defaultAction } : {}),
    ...(value.autoCaptured === true ? { autoCaptured: true } : {}),
    status,
    createdAt: finiteNumber(value.createdAt) ? value.createdAt : 0,
    updatedAt: finiteNumber(value.updatedAt) ? value.updatedAt : 0,
    ...(finiteNumber(value.snoozedAt) ? { snoozedAt: value.snoozedAt } : {}),
    ...(typeof value.answer === "string" ? { answer: value.answer } : {}),
    ...(typeof value.answeredAt === "string" ? { answeredAt: value.answeredAt } : {}),
    ...(value.closedFromChat === true ? { closedFromChat: true } : {}),
    ...(value.silentAck === true ? { silentAck: true } : {}),
    ...(typeof value.withdrawnReason === "string" ? { withdrawnReason: value.withdrawnReason } : {}),
    ...(typeof value.withdrawnAt === "string" ? { withdrawnAt: value.withdrawnAt } : {}),
  }
}

function readChatMessage(value: unknown): ChatMessage | undefined {
  if (!isRecord(value)) return undefined
  const { id, itemID, at, kind } = value
  if (typeof id !== "string" || typeof itemID !== "string" || !finiteNumber(at)) return undefined
  if (kind === "you") {
    const status = value.status
    if (
      typeof value.text !== "string" ||
      (status !== "queued" && status !== "thinking" && status !== "answered" && status !== "failed")
    ) {
      return undefined
    }
    return {
      id,
      kind,
      itemID,
      text: value.text,
      at,
      status,
      ...(finiteNumber(value.since) ? { since: value.since } : {}),
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
      ...(value.resent === true ? { resent: true } : {}),
    }
  }
  if (kind === "assistant") {
    if (typeof value.text !== "string") return undefined
    const checked = optionalStrings(value.checked)
    return {
      id,
      kind,
      itemID,
      text: value.text,
      at,
      ...(typeof value.replyTo === "string" ? { replyTo: value.replyTo } : {}),
      ...(typeof value.model === "string" ? { model: value.model } : {}),
      ...(finiteNumber(value.seconds) ? { seconds: value.seconds } : {}),
      ...(checked ? { checked } : {}),
    }
  }
  if (kind === "sent") {
    if (typeof value.title !== "string" || typeof value.text !== "string" || !finiteNumber(value.count)) {
      return undefined
    }
    return {
      id,
      kind,
      itemID,
      title: value.title,
      text: value.text,
      at,
      count: value.count,
      ...(value.silent === true ? { silent: true } : {}),
      ...(value.closedFromChat === true ? { closedFromChat: true } : {}),
    }
  }
  return undefined
}

function readOtherSession(value: unknown): OtherSessionSummary | undefined {
  if (
    !isRecord(value) ||
    typeof value.sessionID !== "string" ||
    typeof value.title !== "string" ||
    !finiteNumber(value.openCount) ||
    !finiteNumber(value.blockingCount)
  ) {
    return undefined
  }
  return {
    sessionID: value.sessionID,
    title: value.title,
    openCount: value.openCount,
    blockingCount: value.blockingCount,
    ...(finiteNumber(value.lastActivityAt) ? { lastActivityAt: value.lastActivityAt } : {}),
  }
}

function readPendingClose(value: unknown): PendingClose | null | undefined {
  if (value === null) return null
  if (
    !isRecord(value) ||
    typeof value.token !== "string" ||
    typeof value.itemID !== "string" ||
    typeof value.decision !== "string" ||
    typeof value.context !== "string" ||
    !finiteNumber(value.dueAt)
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

function readPause(value: unknown): PauseState | null {
  if (!isRecord(value) || !finiteNumber(value.until) || !finiteNumber(value.pausedAt) || !finiteNumber(value.durationMinutes)) {
    return null
  }
  return {
    until: value.until,
    pausedAt: value.pausedAt,
    durationMinutes: value.durationMinutes,
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
  }
}

const activePauseFor = (snapshot: SessionSnapshot | undefined, now: number): PauseState | undefined =>
  snapshot?.pause && snapshot.pause.until > now ? snapshot.pause : undefined

const pauseMinutesLeft = (pause: PauseState, now: number): number =>
  Math.max(0, Math.ceil((pause.until - now) / 60000))

function readSnapshot(value: unknown, requestedSessionID: string): SessionSnapshot | undefined {
  if (
    !isRecord(value) ||
    !Array.isArray(value.open) ||
    !Array.isArray(value.closed) ||
    !Array.isArray(value.chat) ||
    !Array.isArray(value.otherSessions)
  ) {
    return undefined
  }
  const pendingClose = readPendingClose(value.pendingClose)
  if (pendingClose === undefined) return undefined

  const liveActivity: Record<string, string> = {}
  if (isRecord(value.liveActivity)) {
    for (const [id, activity] of Object.entries(value.liveActivity)) {
      if (typeof activity === "string") liveActivity[id] = activity
    }
  }
  return {
    sessionID: typeof value.sessionID === "string" ? value.sessionID : requestedSessionID,
    open: value.open.map(readItem).filter((item): item is QueueItem => item !== undefined),
    closed: value.closed.map(readItem).filter((item): item is QueueItem => item !== undefined),
    chat: value.chat.map(readChatMessage).filter((message): message is ChatMessage => message !== undefined),
    pendingClose,
    pause: readPause(value.pause),
    liveActivity,
    otherSessions: value.otherSessions
      .map(readOtherSession)
      .filter((session): session is OtherSessionSummary => session !== undefined),
    ...(finiteNumber(value.staleOtherCount) ? { staleOtherCount: value.staleOtherCount } : {}),
    now: finiteNumber(value.now) ? value.now : Date.now(),
  }
}

function readChangedEvent(value: unknown): ChangedEvent | undefined {
  if (!isRecord(value) || typeof value.sessionID !== "string" || typeof value.reason !== "string") {
    return undefined
  }
  return {
    sessionID: value.sessionID,
    reason: value.reason,
    ...(typeof value.itemID === "string" ? { itemID: value.itemID } : {}),
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(typeof value.urgency === "string" ? { urgency: value.urgency } : {}),
    ...(typeof value.kind === "string" ? { kind: value.kind } : {}),
  }
}

const errorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message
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

const trimText = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text

/**
 * Cross-realm check for whether an OpenTUI renderable is any editable text field
 * (main OpenCode composer Textarea, DISCUSS Input, dialog Input, command palette search).
 */
function isEditableRenderable(renderable: unknown): boolean {
  if (!renderable || typeof renderable !== "object") return false
  const r = renderable as Record<string, unknown>
  if (typeof r.insertText === "function" || r.editBuffer !== undefined || r.editorView !== undefined) {
    return true
  }
  const ctorName = (r.constructor as { name?: string } | undefined)?.name ?? ""
  return /input|textarea|edit/i.test(ctorName)
}

export default Plugin.define({
  id: "attention.tui",
  setup(context) {
    const rpc = context.client.rpc(AttentionRpc)
    const theme = context.theme
    const [state, setState] = createStore<UIState>({
      snapshots: {},
      focusedItemID: {},
      focusTab: {},
      viewMode: {},
      inboxCursor: {},
      expandedDetails: {},
      expandedMessages: {},
      chatInput: {},
      inputFocused: {},
      panelFocused: {},
      keyboardArmed: {},
      now: Date.now(),
    })
    const [dialogOpen, setDialogOpen] = createSignal(false)

    const createMarkdownStyle = (
      owner: ReturnType<typeof useRenderer>["nativeScene"] | undefined,
      defaultFg: RGBA,
    ): SyntaxStyle | null => {
      if (!owner) return null
      try {
        return SyntaxStyle.fromStyles(
          {
            default: { fg: defaultFg },
            "markup.heading": { fg: theme.text.base, bold: true },
            "markup.heading.1": { fg: theme.text.base, bold: true },
            "markup.heading.2": { fg: theme.text.base, bold: true },
            "markup.heading.3": { fg: theme.text.base, bold: true },
            "markup.heading.4": { fg: theme.text.base, bold: true },
            "markup.heading.5": { fg: theme.text.base, bold: true },
            "markup.heading.6": { fg: theme.text.base, bold: true },
            "markup.strong": { fg: theme.text.base, bold: true },
            "markup.italic": { fg: theme.text.muted, italic: true },
            "markup.raw": { fg: theme.text.feedback.info.base },
            "markup.raw.inline": { fg: theme.text.feedback.info.base },
            "markup.raw.block": { fg: theme.text.feedback.info.base },
            "markup.code": { fg: theme.text.feedback.info.base },
            "markup.link": { fg: theme.text.feedback.info.base },
            "markup.link.url": { fg: theme.text.feedback.info.base },
            "markup.link.label": { fg: theme.text.feedback.info.base },
            "string.special.url": { fg: theme.text.feedback.info.base },
            "markup.list": { fg: theme.text.muted },
            "markup.list.unchecked": { fg: theme.text.muted },
            "markup.list.checked": { fg: theme.text.muted },
            "punctuation.special": { fg: theme.text.muted },
            "markup.quote": { fg: theme.text.muted, italic: true },
            conceal: { fg: theme.text.faint },
          },
          owner,
        )
      } catch {
        return null
      }
    }

    const getFocusTab = (sessionID: string): "decision" | "discuss" =>
      state.focusTab[sessionID] ?? "decision"
    const setFocusTab = (sessionID: string, tab: "decision" | "discuss"): void =>
      setState("focusTab", sessionID, tab)
    const setFocusedItem = (sessionID: string, itemID: string): void => {
      if ((state.focusedItemID[sessionID] ?? "") !== itemID) setFocusTab(sessionID, "decision")
      setState("focusedItemID", sessionID, itemID)
    }

    // ponytail: Server holds durable queue & chat; this store holds only TUI view state.
    const requestVersions = new Map<string, number>()
    const inFlightSnapshots = new Map<string, Promise<boolean>>()
    const pendingEmptyActions = new Map<string, { closeOnEmpty: boolean; returnFocusOnEmpty: boolean }>()
    const locationsBySession = new Map<string, { directory: string; workspaceID?: string }>()
    const inputRefs = new Map<string, InputRenderable>()
    const pendingInputFocus = new Set<string>()
    const scrollRefs = new Map<string, ScrollBoxRenderable>()
    const panelRootRefs = new Map<string, BoxRenderable>()
    const lastChatFocus = new Map<string, Renderable>()
    const panelInputs = new Map<string, PanelInput>()
    const slotCleanups: Array<() => void> = []
    const restoreTimers = new Set<ReturnType<typeof setTimeout>>()
    const activeRefreshCounts = new Map<string, number>()
    let ticker: ReturnType<typeof setInterval> | undefined
    let pollTimer: ReturnType<typeof setInterval> | undefined
    let disposed = false

    const showToast = (
      message: string,
      variant: "info" | "success" | "warning" | "error" = "info",
      title = "Attention",
    ): void => {
      context.ui.toast.show({ title, message, variant, duration: 3500 })
    }

    const isSnapshotWaiting = (s: SessionSnapshot): boolean =>
      s.pendingClose !== null ||
      s.chat.some((m) => m.kind === "you" && (m.status === "queued" || m.status === "thinking"))

    let lastPausePollAt = 0
    const pauseExpiryRefreshed = new Set<string>()
    const syncTicker = (): void => {
      const waiting = Object.values(state.snapshots).some(isSnapshotWaiting)
      const hasPause = Object.values(state.snapshots).some(
        (s) => s.pause !== null && s.pause !== undefined && s.pause.until > Date.now(),
      )
      const active = waiting || hasPause
      if (active && ticker === undefined) {
        ticker = setInterval(() => {
          const nowMs = Date.now()
          setState("now", nowMs)
          let pausedNow = false
          for (const [sid, snap] of Object.entries(state.snapshots)) {
            if (!snap.pause) continue
            if (snap.pause.until <= nowMs) {
              const key = `${sid}:${snap.pause.until}`
              if (!pauseExpiryRefreshed.has(key) && !activeRefreshCounts.get(sid)) {
                pauseExpiryRefreshed.add(key)
                void refreshSnapshot(sid)
              }
            } else {
              pausedNow = true
            }
          }
          // Events may not cross workspaces, so while paused poll ~every 15s via the ticker.
          if (pausedNow) {
            if (lastPausePollAt === 0) lastPausePollAt = nowMs
            else if (nowMs - lastPausePollAt >= 15000) {
              lastPausePollAt = nowMs
              for (const [sid, snap] of Object.entries(state.snapshots)) {
                if (snap.pause && snap.pause.until > nowMs && !activeRefreshCounts.get(sid)) {
                  void refreshSnapshot(sid)
                }
              }
            }
          } else {
            lastPausePollAt = 0
          }
        }, 1000)
      } else if (!active && ticker !== undefined) {
        clearInterval(ticker)
        ticker = undefined
        lastPausePollAt = 0
      }
      // ponytail: SSE-less fallback poll while a DISCUSS reply is pending; gated by in-flight count.
      if (waiting && pollTimer === undefined) {
        pollTimer = setInterval(() => {
          if (disposed) return
          const panelOpen = context.ui.panel.current()?.name === PANEL_NAME
          const activeVisibleID = panelOpen ? (activePanelSessionID() ?? routedSessionID()) : undefined
          for (const [sid, snap] of Object.entries(state.snapshots)) {
            if (isSnapshotWaiting(snap) && !activeRefreshCounts.get(sid)) {
              void refreshSnapshot(
                sid,
                panelOpen && sid === activeVisibleID && snap.pendingClose !== null
                  ? { closeOnEmpty: true, returnFocusOnEmpty: true }
                  : {},
              )
            }
          }
        }, 2500)
      } else if (!waiting && pollTimer !== undefined) {
        clearInterval(pollTimer)
        pollTimer = undefined
      }
    }

    const rpcOpts = (sessionID: string) => ({
      location:
        context.data.session.get(sessionID)?.location ??
        locationsBySession.get(sessionID) ??
        context.location ??
        context.data.location.default(),
    })

    /** Checks whether `target` is inside our panel OR is a host wrapper ancestor of our panel. */
    const isPanelRenderable = (sessionID: string, target: Renderable | null | undefined): boolean => {
      if (!target) return false
      if (target === inputRefs.get(sessionID)) return true
      const root = panelRootRefs.get(sessionID)
      if (!root) return false
      // Walk up from target to see if target is inside root
      let cur: { parent: unknown } | null = target
      while (cur) {
        if (cur === root) return true
        cur = (cur.parent as { parent: unknown } | null) ?? null
      }
      // Walk up from root to see if target is a host wrapper enclosing root
      let anc: { parent: unknown } | null = (root.parent as { parent: unknown } | null) ?? null
      while (anc) {
        if (anc === target) return true
        anc = (anc.parent as { parent: unknown } | null) ?? null
      }
      return false
    }

    const isNormalChatPrompt = (sessionID: string, target: Renderable | null | undefined): boolean =>
      target != null && !target.isDestroyed && isEditableRenderable(target) && !isPanelRenderable(sessionID, target)

    const rememberChatFocus = (sessionID: string): void => {
      const cur = context.renderer.currentFocusedRenderable
      if (isNormalChatPrompt(sessionID, cur)) {
        lastChatFocus.set(sessionID, cur!)
      }
    }

    const dispatchFocusSessionPane = (): void => {
      if (!context.keymap.commands().some((cmd) => cmd.id === "pane.focus.left")) return
      try {
        context.keymap.dispatch("pane.focus.left")
      } catch {
        // ignore if unavailable in the current layout
      }
    }

    const blurChatInput = (sessionID: string): void => {
      pendingInputFocus.delete(sessionID)
      const input = inputRefs.get(sessionID)
      if (input?.focused) input.blur()
      if (state.inputFocused[sessionID]) setState("inputFocused", sessionID, false)
    }

    const armPanelOnClick = (sessionID: string, keepInput = false): void => {
      rememberChatFocus(sessionID)
      const panel = panelInputs.get(sessionID)
      if (panel && !panel.focused) panel.focus()
      setState("keyboardArmed", sessionID, true)
      if (!keepInput) blurChatInput(sessionID)
    }

    const focusChatInput = (sessionID: string): void => {
      rememberChatFocus(sessionID)
      pendingInputFocus.add(sessionID)
      const panel = panelInputs.get(sessionID)
      if (panel && !panel.focused) panel.focus()
      setState("keyboardArmed", sessionID, true)
      const input = inputRefs.get(sessionID)
      if (input && !input.focused) input.focus()
      setState("inputFocused", sessionID, true)
      // Re-assert input focus once after microtask in case host panel.focus() moves focus to the panel wrapper
      queueMicrotask(() => {
        const stillWanted = pendingInputFocus.delete(sessionID)
        if (disposed || !stillWanted) return
        const latest = inputRefs.get(sessionID)
        if (latest && !latest.focused) latest.focus()
        if (!state.inputFocused[sessionID]) setState("inputFocused", sessionID, true)
      })
    }

    /**
     * Returns focus cleanly from the Attention panel back to the normal chat pane/composer.
     * Uses OpenCode's native `pane.focus.left` first so host pane-focus state stays in sync,
     * then falls back to the last focused non-panel renderable if needed.
     */
    const returnFocusToChat = (sessionID: string): void => {
      setState("keyboardArmed", sessionID, false)
      blurChatInput(sessionID)
      const panel = panelInputs.get(sessionID)
      if (panel?.presentation === "fullscreen") {
        panel.toggleFullscreen()
      }
      const moveFocus = () => {
        if (
          disposed ||
          dialogOpen() ||
          routedSessionID() !== sessionID ||
          state.keyboardArmed[sessionID] === true ||
          pendingInputFocus.has(sessionID)
        ) {
          return
        }
        const curBefore = context.renderer.currentFocusedRenderable
        const needsHostMove =
          panelInputs.get(sessionID)?.focused === true || !isNormalChatPrompt(sessionID, curBefore)
        if (needsHostMove) dispatchFocusSessionPane()

        const curAfter = context.renderer.currentFocusedRenderable
        const saved = lastChatFocus.get(sessionID)
        if (saved && !saved.isDestroyed && !isNormalChatPrompt(sessionID, curAfter)) {
          saved.focus()
        }
      }
      moveFocus()
      queueMicrotask(moveFocus)
      const timer = setTimeout(() => {
        restoreTimers.delete(timer)
        moveFocus()
      }, 30)
      restoreTimers.add(timer)
    }

    const handleQueueEmptied = (
      sessionID: string,
      opts: { closePanel: boolean; returnFocus: boolean },
    ): void => {
      const activePanel = context.ui.panel.current()
      const panelOpenForSession = activePanel?.name === PANEL_NAME && activePanel.sessionID === sessionID
      const shouldClose = opts.closePanel && context.options.autoCloseWhenEmpty !== false && panelOpenForSession
      if (shouldClose) {
        rememberChatFocus(sessionID)
        setState("keyboardArmed", sessionID, false)
        blurChatInput(sessionID)
        const panel = panelInputs.get(sessionID)
        if (panel?.presentation === "fullscreen") panel.toggleFullscreen()
        if (panel) panel.close()
        else context.ui.panel.close()
      }
      if (opts.returnFocus || shouldClose) returnFocusToChat(sessionID)
    }

    /**
     * Opens the Attention panel WITHOUT taking keyboard focus away from the main prompt.
     * Focus enters the panel only when the user explicitly clicks inside it.
     */
    const openPanelWithoutStealingFocus = (sessionID: string): void => {
      if (context.ui.panel.current()?.name === PANEL_NAME) {
        // Re-trigger while already open: refresh the panel's cached snapshot unless one is in flight.
        const targetID = activePanelSessionID() ?? sessionID
        if (!activeRefreshCounts.get(targetID)) void refreshSnapshot(targetID)
        return
      }
      pendingEmptyActions.delete(sessionID)
      rememberChatFocus(sessionID)
      const prev = context.renderer.currentFocusedRenderable
      setState("keyboardArmed", sessionID, false)
      context.ui.panel.open(PANEL_NAME)
      // Always refresh on open (even when cached) unless a refresh is already in flight.
      if (!activeRefreshCounts.get(sessionID)) void refreshSnapshot(sessionID)
      const restore = () => {
        if (
          disposed ||
          dialogOpen() ||
          routedSessionID() !== sessionID ||
          state.keyboardArmed[sessionID] === true ||
          pendingInputFocus.has(sessionID)
        ) {
          return
        }
        if (panelInputs.get(sessionID)?.focused) dispatchFocusSessionPane()
        const cur = context.renderer.currentFocusedRenderable
        const target = prev && !prev.isDestroyed && isNormalChatPrompt(sessionID, prev) ? prev : lastChatFocus.get(sessionID)
        if (target && !target.isDestroyed && !isNormalChatPrompt(sessionID, cur)) {
          target.focus()
        }
      }
      restore()
      queueMicrotask(restore)
      const timer = setTimeout(() => {
        restoreTimers.delete(timer)
        restore()
      }, 30)
      restoreTimers.add(timer)
    }

    const scrollPanelTop = (sessionID: string): void => {
      scrollRefs.get(sessionID)?.scrollTo(0)
    }

    const scrollPanelBottom = (sessionID: string): void => {
      scrollRefs.get(sessionID)?.scrollTo(Infinity)
    }

    const scrollPanelBy = (sessionID: string, delta: number): void => {
      scrollRefs.get(sessionID)?.scrollBy(delta)
    }

    /**
     * Reusable hover-aware, drag-safe clickable control.
     * - Sets `selectable={false}` so clicking NEVER starts OpenTUI text selection.
     * - Requires left-button press AND release on the same control (prevents drag-select
     *   releases and right/middle-clicks from firing actions).
     * - Focuses the owning panel cleanly on left-press so keyboard shortcuts stay in sync.
     */
    function Clickable(props: {
      sessionID?: string
      disabled?: boolean
      bg?: RGBA
      hoverBg?: RGBA
      activeBg?: RGBA
      paddingX?: number
      width?: number | "auto" | `${number}%`
      flexShrink?: number
      border?: ("left" | "right" | "top" | "bottom")[]
      borderColor?: RGBA
      onActivate: () => void
      children: JSX.Element
    }) {
      const [hovered, setHovered] = createSignal(false)
      const [pressed, setPressed] = createSignal(false)

      const bgColor = () => {
        if (props.disabled) return props.bg
        if (pressed()) return props.activeBg ?? props.hoverBg ?? theme.background.raised.max
        if (hovered()) return props.hoverBg ?? theme.background.raised.high
        return props.bg
      }

      return (
        <box
          flexDirection="row"
          alignItems="center"
          width={props.width}
          flexShrink={props.flexShrink ?? (props.width === "100%" ? undefined : 0)}
          paddingX={props.paddingX ?? 1}
          backgroundColor={bgColor()}
          border={props.border}
          borderStyle={props.border ? "single" : undefined}
          borderColor={props.border ? props.borderColor : undefined}
          onMouseOver={() => {
            if (!props.disabled) setHovered(true)
          }}
          onMouseOut={() => {
            setHovered(false)
            setPressed(false)
          }}
          onMouseDown={(event: MouseEvent) => {
            if (props.disabled || event.button !== 0) return
            event.stopPropagation()
            if (props.sessionID) armPanelOnClick(props.sessionID)
            setPressed(true)
          }}
          onMouseUp={(event: MouseEvent) => {
            const wasPressed = pressed()
            setPressed(false)
            if (props.disabled || event.button !== 0 || !wasPressed) return
            event.stopPropagation()
            if (context.renderer.hasSelection) return
            props.onActivate()
          }}
        >
          {props.children}
        </box>
      )
    }

    const chipButton = (
      label: string,
      onActivate: () => void,
      opts: {
        sessionID?: string
        color?: RGBA
        disabled?: boolean
        bold?: boolean
        bg?: RGBA
        paddingX?: number
        flexShrink?: number
      } = {},
    ) => (
      <Clickable
        sessionID={opts.sessionID}
        disabled={opts.disabled}
        bg={opts.bg}
        hoverBg={theme.background.raised.max}
        paddingX={opts.paddingX}
        flexShrink={opts.flexShrink}
        onActivate={onActivate}
      >
        <text selectable={false} fg={opts.disabled ? theme.text.faint : (opts.color ?? theme.text.feedback.info.base)}>
          {opts.bold ? <strong>{label}</strong> : label}
        </text>
      </Clickable>
    )

    function Hairline(props: { width?: number; inset?: number; color?: RGBA }) {
      return (
        <text selectable={false} wrapMode="none" flexShrink={0} fg={props.color ?? theme.border.base}>
          {"─".repeat(Math.max(10, (props.width || 60) - (props.inset ?? 4)))}
        </text>
      )
    }

    const resolveOtherTitle = (other: OtherSessionSummary): string =>
      context.data.session.get(other.sessionID)?.title?.trim() || other.title

    const refreshSnapshot = async (
      sessionID: string,
      opts: { returnFocusOnEmpty?: boolean; closeOnEmpty?: boolean } = {},
    ): Promise<boolean> => {
      const version = (requestVersions.get(sessionID) ?? 0) + 1
      requestVersions.set(sessionID, version)
      const pending = pendingEmptyActions.get(sessionID)
      pendingEmptyActions.set(sessionID, {
        closeOnEmpty: (pending?.closeOnEmpty ?? false) || opts.closeOnEmpty === true,
        returnFocusOnEmpty: (pending?.returnFocusOnEmpty ?? false) || opts.returnFocusOnEmpty === true,
      })
      activeRefreshCounts.set(sessionID, (activeRefreshCounts.get(sessionID) ?? 0) + 1)
      try {
        if (!context.data.session.get(sessionID)?.location && !locationsBySession.has(sessionID)) {
          await context.data.session.sync(sessionID).catch(() => undefined)
        }
        const raw: unknown = await rpc.snapshot({ sessionID }, rpcOpts(sessionID))
        const snapshot = readSnapshot(raw, sessionID)
        if (disposed || version !== requestVersions.get(sessionID)) return false
        const actions = pendingEmptyActions.get(sessionID)
        pendingEmptyActions.delete(sessionID)
        if (!snapshot) {
          if (!state.snapshots[sessionID]) showToast("Could not read the session snapshot.", "error")
          return false
        }
        const prevOpen = state.snapshots[sessionID]?.open ?? []
        const prevChatLen = state.snapshots[sessionID]?.chat.length ?? 0
        const focusedID = state.focusedItemID[sessionID] ?? ""
        setState("snapshots", sessionID, snapshot)
        setState("now", Date.now())
        const wasOpen = focusedID !== "" && prevOpen.some((item) => item.id === focusedID)
        const stillOpen = focusedID !== "" && snapshot.open.some((item) => item.id === focusedID)
        const stillClosed = focusedID !== "" && snapshot.closed.some((item) => item.id === focusedID)
        if (wasOpen && !stillOpen) {
          setFocusedItem(sessionID, successor(prevOpen, focusedID, snapshot.open))
          scrollPanelTop(sessionID)
        } else if (!focusedID || (!stillOpen && !stillClosed)) {
          setFocusedItem(sessionID, snapshot.open[0]?.id ?? "")
        } else if (snapshot.chat.length > prevChatLen && state.viewMode[sessionID] !== "inbox") {
          scrollPanelBottom(sessionID)
        }
        let handledEmpty = false
        if (
          prevOpen.length > 0 &&
          snapshot.open.length === 0 &&
          !activePauseFor(snapshot, Date.now()) &&
          (actions?.closeOnEmpty || actions?.returnFocusOnEmpty)
        ) {
          handleQueueEmptied(sessionID, {
            closePanel: actions.closeOnEmpty === true,
            returnFocus: actions.returnFocusOnEmpty === true,
          })
          handledEmpty = true
        }
        syncTicker()
        return handledEmpty
      } catch (error) {
        if (version === requestVersions.get(sessionID)) pendingEmptyActions.delete(sessionID)
        if (!disposed && !state.snapshots[sessionID]) {
          const msg = errorMessage(error)
          if (msg.includes("rpc.unavailable") || msg.includes("RPC is unavailable")) {
            const retryTimer = setTimeout(() => {
              restoreTimers.delete(retryTimer)
              if (!disposed && !state.snapshots[sessionID]) void refreshSnapshot(sessionID)
            }, 1200)
            restoreTimers.add(retryTimer)
          } else {
            showToast(`Could not load this session: ${msg}`, "error")
          }
        }
        return false
      } finally {
        const remaining = (activeRefreshCounts.get(sessionID) ?? 1) - 1
        if (remaining <= 0) activeRefreshCounts.delete(sessionID)
        else activeRefreshCounts.set(sessionID, remaining)
      }
    }

    const clearStaleSessions = async (sessionID: string): Promise<void> => {
      try {
        const raw: unknown = await rpc.clearStale({ sessionID }, rpcOpts(sessionID))
        if (!isRecord(raw) || !finiteNumber(raw.cleared)) {
          showToast("Could not clear stale items.", "error")
        } else {
          showToast(
            raw.cleared > 0 ? `Cleared ${raw.cleared} stale item(s).` : "No stale items to clear.",
            "success",
          )
        }
      } catch (error) {
        showToast(`Could not clear stale sessions: ${errorMessage(error)}`, "error")
      }
      await refreshSnapshot(sessionID)
    }

    const callPause = async (
      sessionID: string,
      action: "pause" | "resume" | "status",
      minutes?: number,
    ): Promise<void> => {
      try {
        const raw: unknown = await rpc.pause(
          { sessionID, action, ...(minutes !== undefined ? { minutes } : {}) },
          rpcOpts(sessionID),
        )
        if (!isRecord(raw) || raw.ok !== true) {
          const reason =
            isRecord(raw) && typeof raw.message === "string"
              ? raw.message
              : isRecord(raw) && typeof raw.error === "string"
                ? raw.error
                : `${action === "pause" ? "Pause" : "Resume"} failed.`
          showToast(reason, "error")
        } else if (typeof raw.message === "string") {
          showToast(raw.message, "success")
        }
      } catch (error) {
        showToast(`${action === "pause" ? "Pause" : "Resume"} failed: ${errorMessage(error)}`, "error")
      }
      await refreshSnapshot(sessionID)
    }

    const resumePause = (sessionID: string): void => {
      void callPause(sessionID, "resume")
    }

    const ensureSnapshot = (sessionID: string): void => {
      if (state.snapshots[sessionID] || inFlightSnapshots.has(sessionID)) return
      const pending = refreshSnapshot(sessionID)
      inFlightSnapshots.set(sessionID, pending)
      void pending.finally(() => {
        if (inFlightSnapshots.get(sessionID) === pending) inFlightSnapshots.delete(sessionID)
      })
    }

    const routedSessionID = (): string | undefined => {
      const route = context.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    const activePanelSessionID = (): string | undefined => {
      const panel = context.ui.panel.current()
      return panel?.name === PANEL_NAME ? panel.sessionID : undefined
    }

    const visibleSessionID = (): string | undefined => activePanelSessionID() ?? routedSessionID()

    const openPanel = (toggle = false): void => {
      const panel = context.ui.panel.current()
      const sid = routedSessionID()
      if (toggle && panel?.name === PANEL_NAME) {
        pendingEmptyActions.delete(panel.sessionID)
        setState("keyboardArmed", panel.sessionID, false)
        context.ui.panel.close()
        return
      }
      if (sid === undefined) {
        showToast("Open a session to view its attention queue.", "warning")
        return
      }
      openPanelWithoutStealingFocus(sid)
    }

    const focusItem = (sessionID: string, itemID: string): void => {
      setFocusedItem(sessionID, itemID)
      scrollPanelTop(sessionID)
    }

    const selectedItem = (sessionID: string): QueueItem | undefined => {
      const snapshot = state.snapshots[sessionID]
      if (!snapshot) return undefined
      const itemID = state.focusedItemID[sessionID] ?? ""
      if (itemID !== "") {
        const direct =
          snapshot.open.find((item) => item.id === itemID) ??
          snapshot.closed.find((item) => item.id === itemID)
        if (direct) return direct
      }
      return snapshot.open[0]
    }

    const selectedOpenItem = (sessionID: string): QueueItem | undefined => {
      const item = selectedItem(sessionID)
      return item?.status === "open" ? item : undefined
    }

    const inboxEntriesFor = (snapshot: SessionSnapshot | undefined): InboxEntry[] => {
      if (!snapshot) return []
      const entries: InboxEntry[] = []
      for (const urgency of ["blocking", "normal", "low"] as const) {
        for (const item of snapshot.open) {
          if (item.urgency === urgency) entries.push({ kind: "open", item })
        }
      }
      for (const item of snapshot.closed) entries.push({ kind: "closed", item })
      for (const other of snapshot.otherSessions) entries.push({ kind: "other", other })
      return entries
    }

    const requestOk = async (
      sessionID: string,
      action: string,
      request: () => Promise<unknown>,
      refreshOpts?: { returnFocusOnEmpty?: boolean; closeOnEmpty?: boolean },
    ): Promise<Record<string, unknown> | undefined> => {
      try {
        const hadOpen = (state.snapshots[sessionID]?.open.length ?? 0) > 0
        const raw = await request()
        if (!isRecord(raw) || raw.ok !== true) {
          const reason = isRecord(raw) && typeof raw.error === "string" ? raw.error : `${action} failed.`
          showToast(reason, "error")
          await refreshSnapshot(sessionID)
          return undefined
        }
        const handledEmpty = await refreshSnapshot(sessionID, refreshOpts)
        if (
          !handledEmpty &&
          hadOpen &&
          (refreshOpts?.closeOnEmpty || refreshOpts?.returnFocusOnEmpty) &&
          (state.snapshots[sessionID]?.open.length ?? 0) === 0 &&
          !activePauseFor(state.snapshots[sessionID], Date.now())
        ) {
          handleQueueEmptied(sessionID, {
            closePanel: refreshOpts.closeOnEmpty === true,
            returnFocus: refreshOpts.returnFocusOnEmpty === true,
          })
        }
        return raw
      } catch (error) {
        showToast(`${action} failed: ${errorMessage(error)}`, "error")
        await refreshSnapshot(sessionID)
        return undefined
      }
    }

    const answerItem = async (
      sessionID: string,
      item: QueueItem,
      answer: string,
      typed = false,
    ): Promise<void> => {
      // Confirm destructive/irreversible choices so a stray click or keystroke cannot misfire
      if (!typed && (isRiskyOption(answer) || (item.reversible === false && item.kind === "approval"))) {
        setDialogOpen(true)
        try {
          const confirmed = await context.ui.dialog.confirm({
            title: "Confirm action",
            message: `${item.title}\n\nChoice: ${answer}${item.impact ? `\nImpact: ${item.impact}` : ""}`,
            label: { confirm: "Confirm", cancel: "Cancel" },
          })
          if (confirmed !== true) return
        } finally {
          setDialogOpen(false)
        }
      }
      const result = await requestOk(
        sessionID,
        "Answer",
        () => rpc.answer({ sessionID, itemID: item.id, answer, typed }, rpcOpts(sessionID)),
        { closeOnEmpty: true, returnFocusOnEmpty: true },
      )
      if (result?.silent === true) showToast("Acknowledged silently.", "success")
    }

    const answerOption = (sessionID: string, optionIndex: number): void => {
      const item = selectedOpenItem(sessionID)
      const option = item?.options[optionIndex]
      if (item && option !== undefined) void answerItem(sessionID, item, option)
    }

    const acknowledge = (sessionID: string): void => {
      const item = selectedOpenItem(sessionID)
      if (item?.kind === "ack") {
        void answerItem(sessionID, item, item.options[0] ?? "Acknowledge")
      }
    }

    const customAnswer = async (sessionID: string): Promise<void> => {
      const item = selectedOpenItem(sessionID)
      if (!item?.allowCustom) return
      setDialogOpen(true)
      try {
        const answer = await context.ui.dialog.prompt({
          title: item.kind === "ack" ? "Override / Comment (wakes agent)" : "Custom answer",
          description: item.title,
          placeholder: "Type your decision or comment",
        })
        if (answer?.trim()) void answerItem(sessionID, item, answer.trim(), true)
      } finally {
        setDialogOpen(false)
      }
    }

    const snoozeItem = async (sessionID: string, itemID: string): Promise<void> => {
      const prevOpen = state.snapshots[sessionID]?.open ?? []
      const res = await requestOk(sessionID, "Snooze", () => rpc.snooze({ sessionID, itemID }, rpcOpts(sessionID)))
      if (res) {
        const nextOpen = state.snapshots[sessionID]?.open ?? []
        const remaining = nextOpen.filter((item) => item.id !== itemID)
        const nextID = remaining.length > 0 ? successor(prevOpen, itemID, remaining) : itemID
        focusItem(sessionID, nextID)
      }
    }

    const dismissItem = async (sessionID: string, itemID: string): Promise<void> => {
      await requestOk(
        sessionID,
        "Dismiss",
        () => rpc.dismiss({ sessionID, itemID, reason: "Dismissed by user" }, rpcOpts(sessionID)),
        { closeOnEmpty: true, returnFocusOnEmpty: true },
      )
    }

    const sendChat = async (
      sessionID: string,
      itemID: string,
      text: string,
      explainSimply = false,
    ): Promise<void> => {
      const clean = text.trim()
      if (!clean) return
      setFocusTab(sessionID, "discuss")
      queueMicrotask(() => scrollPanelBottom(sessionID))
      const result = await requestOk(sessionID, "Send message", () =>
        rpc.sendChat({ sessionID, itemID, text: clean, ...(explainSimply ? { explainSimply: true } : {}) }, rpcOpts(sessionID)),
      )
      if (result) {
        setState("chatInput", sessionID, "")
        scrollPanelBottom(sessionID)
      }
    }

    const sendExplainSimply = (sessionID: string): void => {
      setFocusTab(sessionID, "discuss")
      queueMicrotask(() => scrollPanelBottom(sessionID))
      const item = selectedOpenItem(sessionID)
      if (!item) return
      const alreadyThinking = state.snapshots[sessionID]?.chat.some(
        (m) => m.kind === "you" && m.itemID === item.id && (m.status === "queued" || m.status === "thinking"),
      )
      if (alreadyThinking) return
      void sendChat(sessionID, item.id, STARTER_PROMPTS[0], true)
    }

    const retryMessage = (sessionID: string, messageID: string): void => {
      void requestOk(sessionID, "Retry", () => rpc.retryChat({ sessionID, messageID }, rpcOpts(sessionID)))
    }

    const cancelMessage = (sessionID: string, itemID: string, messageID: string): void => {
      void requestOk(sessionID, "Cancel reply", () =>
        rpc.cancelChat({ sessionID, itemID, messageID }, rpcOpts(sessionID)),
      )
    }

    const retryLatestFailed = (sessionID: string): void => {
      const item = selectedOpenItem(sessionID)
      const message = item
        ? state.snapshots[sessionID]?.chat
            .filter(
              (entry): entry is Extract<ChatMessage, { kind: "you" }> =>
                entry.kind === "you" && entry.itemID === item.id && entry.status === "failed",
            )
            .at(-1)
        : undefined
      if (message) retryMessage(sessionID, message.id)
    }

    const cancelLatestReply = (sessionID: string): void => {
      const item = selectedOpenItem(sessionID)
      const message = item
        ? state.snapshots[sessionID]?.chat
            .filter(
              (entry): entry is Extract<ChatMessage, { kind: "you" }> =>
                entry.kind === "you" && entry.itemID === item.id && entry.status === "thinking",
            )
            .at(-1)
        : undefined
      if (item && message) cancelMessage(sessionID, item.id, message.id)
    }

    const batchAck = async (sessionID: string): Promise<void> => {
      try {
        const hadOpen = (state.snapshots[sessionID]?.open.length ?? 0) > 0
        const raw: unknown = await rpc.batchAck({ sessionID }, rpcOpts(sessionID))
        if (!isRecord(raw) || !finiteNumber(raw.acked)) {
          showToast("Batch acknowledgment returned an invalid response.", "error")
        } else {
          const errors = optionalStrings(raw.errors) ?? []
          showToast(
            errors.length > 0
              ? `Acknowledged ${raw.acked}; ${errors.length} item(s) failed.`
              : `Acknowledged ${raw.acked} safe FYI item(s).`,
            errors.length > 0 ? "warning" : "success",
          )
        }
        const handledEmpty = await refreshSnapshot(sessionID, { closeOnEmpty: true, returnFocusOnEmpty: true })
        if (
          !handledEmpty &&
          hadOpen &&
          (state.snapshots[sessionID]?.open.length ?? 0) === 0 &&
          !activePauseFor(state.snapshots[sessionID], Date.now())
        ) {
          handleQueueEmptied(sessionID, { closePanel: true, returnFocus: true })
        }
      } catch (error) {
        showToast(`Batch acknowledgment failed: ${errorMessage(error)}`, "error")
        await refreshSnapshot(sessionID)
      }
    }

    const undoClose = (sessionID: string): void => {
      void requestOk(sessionID, "Undo close", () => rpc.undoClose({ sessionID }, rpcOpts(sessionID)))
    }

    const toggleView = (sessionID: string): void => {
      blurChatInput(sessionID)
      const next: ViewMode = state.viewMode[sessionID] === "inbox" ? "focus" : "inbox"
      setState("viewMode", sessionID, next)
      if (next === "inbox") setState("inboxCursor", sessionID, 0)
    }

    const toggleDetails = (sessionID: string, itemID: string): void => {
      const key = `${sessionID}:${itemID}`
      setState("expandedDetails", key, !state.expandedDetails[key])
    }

    const moveFocus = (sessionID: string, direction: -1 | 1): void => {
      const items = state.snapshots[sessionID]?.open ?? []
      if (items.length === 0) return
      const currentID = state.focusedItemID[sessionID]
      const currentIndex = items.findIndex((item) => item.id === currentID)
      const nextIndex = currentIndex < 0 ? 0 : (currentIndex + direction + items.length) % items.length
      const next = items[nextIndex]
      if (next) focusItem(sessionID, next.id)
    }

    function MarkdownBlock(props: {
      content: string
      syntaxStyle: SyntaxStyle | null
      fallbackFg: RGBA
    }) {
      return props.syntaxStyle ? (
        <markdown content={props.content} syntaxStyle={props.syntaxStyle} conceal width="100%" />
      ) : (
        <text fg={props.fallbackFg} wrapMode="word">{props.content}</text>
      )
    }

    const jumpToSession = (sessionID: string): void => {
      context.ui.router.navigate({ type: "session", sessionID })
      openPanelWithoutStealingFocus(sessionID)
    }

    // Global command only: /attention, /attn, command palette, <leader>d
    context.keymap.layer(() => ({
      mode: "global",
      bindings: ["attention.open"],
      commands: [
        {
          id: "attention.open",
          title: "Open Attention",
          description: "Open or close the Attention panel for this session.",
          group: "Attention",
          slash: { name: "attention", aliases: ["attn"] },
          palette: true,
          bind: "<leader>d",
          run: () => openPanel(true),
        },
        {
          id: "attention.pause",
          title: "Pause Attention",
          description: "Pause the Attention queue globally for 30 minutes.",
          group: "Attention",
          slash: { name: "attention-pause" },
          palette: true,
          run: () => {
            const sid = routedSessionID()
            if (sid === undefined) {
              showToast("Open a session to pause Attention.", "warning")
              return
            }
            void callPause(sid, "pause", 30)
          },
        },
        {
          id: "attention.resume",
          title: "Resume Attention",
          description: "Resume the Attention queue immediately.",
          group: "Attention",
          slash: { name: "attention-resume" },
          palette: true,
          run: () => {
            const sid = routedSessionID()
            if (sid === undefined) {
              showToast("Open a session to resume Attention.", "warning")
              return
            }
            void callPause(sid, "resume")
          },
        },
      ],
    }))

    function AttentionPanel(props: { panel: PanelInput }) {
      const sessionID = (): string => props.panel.sessionID
      const snapshot = (): SessionSnapshot | undefined => state.snapshots[sessionID()]
      const isInbox = (): boolean => state.viewMode[sessionID()] === "inbox"
      const isInputFocused = (): boolean => state.inputFocused[sessionID()] === true
      const isArmed = (): boolean => state.keyboardArmed[sessionID()] === true && props.panel.focused
      const renderer = useRenderer()
      const detailsStyle = createMarkdownStyle(renderer.nativeScene, theme.text.muted)
      const discussStyle = createMarkdownStyle(renderer.nativeScene, theme.text.base)

      onCleanup(() => {
        detailsStyle?.destroy()
        discussStyle?.destroy()
      })

      createEffect(() => {
        const sid = sessionID()
        const focused = props.panel.focused
        panelInputs.set(sid, props.panel)
        setState("panelFocused", sid, focused)
        untrack(() => {
          if (!state.snapshots[sid]) ensureSnapshot(sid)
          if (focused && pendingInputFocus.has(sid)) {
            queueMicrotask(() => {
              if (disposed || !pendingInputFocus.delete(sid)) return
              const latest = inputRefs.get(sid)
              if (latest && !latest.focused) latest.focus()
            })
          }
          // Capture normal chat prompt while panel is unfocused (so even keyboard-only entry knows where to return)
          if (!focused) rememberChatFocus(sid)
          // When focus leaves the panel (e.g. user clicked main chat), disarm panel shortcuts & blur DISCUSS input
          if (!focused && !pendingInputFocus.has(sid)) {
            if (state.keyboardArmed[sid]) setState("keyboardArmed", sid, false)
            blurChatInput(sid)
          }
        })
        onCleanup(() => {
          if (panelInputs.get(sid) === props.panel) panelInputs.delete(sid)
          setState("panelFocused", sid, false)
          setState("keyboardArmed", sid, false)
        })
      })

      const moveInboxCursor = (delta: number): void => {
        const entries = inboxEntriesFor(snapshot())
        if (entries.length === 0) return
        const sid = sessionID()
        const cur = state.inboxCursor[sid] ?? 0
        const next = (cur + delta + entries.length) % entries.length
        setState("inboxCursor", sid, next)
      }

      const activateInboxEntry = (entry: InboxEntry | undefined): void => {
        if (!entry) return
        const sid = sessionID()
        if (entry.kind === "other") {
          jumpToSession(entry.other.sessionID)
          return
        }
        focusItem(sid, entry.item.id)
        setState("viewMode", sid, "focus")
      }

      const handleEscape = (): void => {
        const sid = sessionID()
        if (isInputFocused()) {
          blurChatInput(sid)
          return
        }
        if (isInbox()) {
          setState("viewMode", sid, "focus")
          return
        }
        const cur = selectedItem(sid)
        if (cur && cur.status !== "open") {
          const firstOpen = snapshot()?.open[0]
          if (firstOpen) {
            focusItem(sid, firstOpen.id)
          } else {
            setFocusedItem(sid, "")
          }
          return
        }
        setState("keyboardArmed", sid, false)
        props.panel.close()
      }

      // Synchronous runtime guard checked on EVERY keypress inside `run()`:
      // Shortcuts ONLY run after the user explicitly clicked the panel (`isArmed()`),
      // and return `false` whenever ANY text input/textarea anywhere has focus!
      const allowPanelKey = (event?: { ctrl?: boolean; meta?: boolean; option?: boolean }): boolean => {
        if (!isArmed() || isInputFocused() || dialogOpen()) return false
        if (event && (event.ctrl || event.meta || event.option)) return false
        if (isEditableRenderable(context.renderer.currentFocusedRenderable)) return false
        return true
      }

      const guardKey =
        (action: () => void | false): KeymapCommand["run"] =>
        (_input, event) => {
          if (!allowPanelKey(event)) return false
          return action()
        }

      // Panel-scoped keymap: NO `mode: "global"`, so dialogs & command palette never get hijacked!
      const buildCommands = (): KeymapCommand[] => {
        const cmds: KeymapCommand[] = [
          {
            id: "attention.escape",
            title: "Back / Close panel",
            group: "Attention",
            bind: "escape",
            run: guardKey(handleEscape),
          },
          {
            id: "attention.view",
            title: "Toggle Inbox / Focus",
            group: "Attention",
            bind: "i",
            run: guardKey(() => toggleView(sessionID())),
          },
          {
            id: "attention.fullscreen",
            title: "Toggle fullscreen",
            group: "Attention",
            bind: "f",
            run: guardKey(() => props.panel.toggleFullscreen()),
          },
          {
            id: "attention.down",
            title: "Scroll down / Next row",
            group: "Attention",
            bind: "j,down",
            run: guardKey(() => {
              if (isInbox()) moveInboxCursor(1)
              else scrollPanelBy(sessionID(), 3)
            }),
          },
          {
            id: "attention.up",
            title: "Scroll up / Previous row",
            group: "Attention",
            bind: "k,up",
            run: guardKey(() => {
              if (isInbox()) moveInboxCursor(-1)
              else scrollPanelBy(sessionID(), -3)
            }),
          },
          {
            id: "attention.page-down",
            title: "Page down",
            group: "Attention",
            bind: "pagedown",
            run: guardKey(() => scrollPanelBy(sessionID(), 10)),
          },
          {
            id: "attention.page-up",
            title: "Page up",
            group: "Attention",
            bind: "pageup",
            run: guardKey(() => scrollPanelBy(sessionID(), -10)),
          },
          {
            id: "attention.enter",
            title: "Select / Acknowledge",
            group: "Attention",
            bind: "return",
            run: guardKey(() => {
              const sid = sessionID()
              if (isInbox()) {
                const entries = inboxEntriesFor(snapshot())
                activateInboxEntry(entries[state.inboxCursor[sid] ?? 0])
                return
              }
              const item = selectedOpenItem(sid)
              if (item?.kind === "ack") acknowledge(sid)
              else return false
            }),
          },
          {
            id: "attention.previous",
            title: "Previous open item",
            group: "Attention",
            bind: "p,left",
            run: guardKey(() => {
              if (isInbox() || (snapshot()?.open.length ?? 0) === 0) return false
              moveFocus(sessionID(), -1)
            }),
          },
          {
            id: "attention.next",
            title: "Next open item",
            group: "Attention",
            bind: "n,right",
            run: guardKey(() => {
              if (isInbox() || (snapshot()?.open.length ?? 0) === 0) return false
              moveFocus(sessionID(), 1)
            }),
          },
          {
            id: "attention.ack",
            title: "Acknowledge (silent)",
            group: "Attention",
            bind: "a",
            run: guardKey(() => {
              const sid = sessionID()
              if (isInbox() || selectedOpenItem(sid)?.kind !== "ack") return false
              acknowledge(sid)
            }),
          },
          {
            id: "attention.custom",
            title: "Custom / Override",
            group: "Attention",
            bind: "t",
            run: guardKey(() => {
              const sid = sessionID()
              if (isInbox() || !selectedOpenItem(sid)?.allowCustom) return false
              void customAnswer(sid)
            }),
          },
          {
            id: "attention.explain",
            title: "Explain simply",
            group: "Attention",
            bind: "e",
            run: guardKey(() => {
              const sid = sessionID()
              if (isInbox() || !selectedOpenItem(sid)) return false
              sendExplainSimply(sid)
            }),
          },
          {
            id: "attention.snooze",
            title: "Snooze item",
            group: "Attention",
            bind: "s",
            run: guardKey(() => {
              if (isInbox()) return false
              const sid = sessionID()
              const item = selectedOpenItem(sid)
              if (!item) return false
              void snoozeItem(sid, item.id)
            }),
          },
          {
            id: "attention.details",
            title: "Toggle details",
            group: "Attention",
            bind: "d",
            run: guardKey(() => {
              if (isInbox()) return false
              const sid = sessionID()
              const item = selectedItem(sid)
              if (!item) return false
              if (getFocusTab(sid) === "discuss") {
                setFocusTab(sid, "decision")
                setState("expandedDetails", `${sid}:${item.id}`, true)
              } else {
                toggleDetails(sid, item.id)
              }
            }),
          },
          {
            id: "attention.chat",
            title: "Focus DISCUSS input",
            group: "Attention",
            bind: "c",
            run: guardKey(() => {
              const sid = sessionID()
              if (isInbox() || !selectedOpenItem(sid)) return false
              setFocusTab(sid, "discuss")
              focusChatInput(sid)
              queueMicrotask(() => scrollPanelBottom(sid))
            }),
          },
          {
            id: "attention.tab.toggle",
            title: "Switch Decision / Discuss",
            group: "Attention",
            bind: "tab",
            run: guardKey(() => {
              const sid = sessionID()
              if (isInbox() || !selectedItem(sid)) return false
              const nextTab = getFocusTab(sid) === "decision" ? "discuss" : "decision"
              setFocusTab(sid, nextTab)
              if (nextTab === "discuss") queueMicrotask(() => scrollPanelBottom(sid))
            }),
          },
          {
            id: "attention.undo",
            title: "Undo pending close",
            group: "Attention",
            bind: "u",
            run: guardKey(() => {
              if (!snapshot()?.pendingClose) return false
              undoClose(sessionID())
            }),
          },
          {
            id: "attention.batch-ack",
            title: "Batch-ack safe FYIs",
            group: "Attention",
            bind: "shift+a",
            run: guardKey(() => {
              const hasSafeAck = (snapshot()?.open ?? []).some((i) => i.kind === "ack" && i.reversible !== false)
              if (!hasSafeAck) return false
              void batchAck(sessionID())
            }),
          },
          {
            id: "attention.dismiss",
            title: "Dismiss item",
            group: "Attention",
            bind: "shift+d",
            run: guardKey(() => {
              if (isInbox()) return false
              const sid = sessionID()
              const item = selectedOpenItem(sid)
              if (!item) return false
              void dismissItem(sid, item.id)
            }),
          },
          {
            id: "attention.retry-chat",
            title: "Retry failed reply",
            group: "Attention",
            bind: "r",
            run: guardKey(() => retryLatestFailed(sessionID())),
          },
          {
            id: "attention.cancel-chat",
            title: "Cancel running reply",
            group: "Attention",
            bind: "x",
            run: guardKey(() => cancelLatestReply(sessionID())),
          },
        ]
        for (let option = 1; option <= 9; option += 1) {
          const index = option - 1
          cmds.push({
            id: `attention.option.${option}`,
            title: `Choose option ${option}`,
            group: "Attention",
            bind: String(option),
            run: guardKey(() => {
              const sid = sessionID()
              if (isInbox() || !selectedOpenItem(sid)?.options[index]) return false
              answerOption(sid, index)
            }),
          })
        }
        return cmds
      }

      const panelCmds = buildCommands()
      context.keymap.layer(() => ({
        enabled: () => isArmed() && !isInputFocused() && !dialogOpen(),
        bindings: panelCmds.map((c) => c.id).filter((id): id is string => id !== undefined),
        commands: panelCmds,
      }))

      // Dedicated high-priority layer while typing in DISCUSS input so Esc/Tab exit cleanly
      // without leaking Escape to OpenCode's session.interrupt!
      const inputExitCmds: KeymapCommand[] = [
        {
          id: "attention.input.blur",
          title: "Exit DISCUSS input",
          group: "Attention",
          bind: "escape,tab",
          run: () => blurChatInput(sessionID()),
        },
      ]
      context.keymap.layer(() => ({
        priority: 50,
        enabled: () => props.panel.focused && isInputFocused() && !dialogOpen(),
        bindings: ["attention.input.blur"],
        commands: inputExitCmds,
      }))

      const otherCount = (): number =>
        snapshot()?.otherSessions.reduce((total, other) => total + other.openCount, 0) ?? 0
      const openCount = (): number => snapshot()?.open.length ?? 0
      const openIdx = (): number =>
        snapshot()?.open.findIndex((item) => item.id === state.focusedItemID[sessionID()]) ?? -1
      const blockingCount = (): number =>
        snapshot()?.open.filter((item) => item.urgency === "blocking").length ?? 0
      const nativeAttentionCount = (): number => {
        const family = context.data.session.family(sessionID())
        let total = 0
        for (const sid of family) {
          total += context.data.session.permission.list(sid)?.length ?? 0
          total += context.data.session.form.list(sid)?.length ?? 0
        }
        return total
      }

      return (
        <box
          ref={(el) => {
            const sid = sessionID()
            panelRootRefs.set(sid, el)
            onCleanup(() => {
              if (panelRootRefs.get(sid) === el) panelRootRefs.delete(sid)
            })
          }}
          flexDirection="column"
          flexGrow={1}
          minHeight={0}
          width="100%"
          height="100%"
          gap={1}
          paddingX={2}
          paddingY={1}
          backgroundColor={theme.background.raised.base}
          onMouseDown={(event: MouseEvent) => {
            if (event.button === 0) armPanelOnClick(sessionID())
          }}
        >
          {/* Fixed Header Row */}
          <box
            flexDirection="row"
            alignItems="center"
            justifyContent="space-between"
            columnGap={1}
            rowGap={0}
            flexShrink={0}
            flexWrap="wrap"
          >
            <box flexDirection="row" alignItems="center" columnGap={1} rowGap={0} flexWrap="wrap">
              <text selectable={false} fg={theme.text.base}><strong>Attention</strong></text>
              <text selectable={false} fg={theme.text.muted}>· {openCount()} open</text>
              <Show when={isArmed() && !isInputFocused()}>
                <text selectable={false} fg={theme.text.faint}>[KEYS]</text>
              </Show>
              <Show when={blockingCount() > 0}>
                <text selectable={false} fg={theme.text.feedback.error.base}>
                  · {blockingCount()} blocking
                </text>
              </Show>
              <Show when={nativeAttentionCount() > 0}>
                <text selectable={false} fg={theme.text.muted}>· {nativeAttentionCount()} native</text>
              </Show>
            </box>
            <box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
              <Show when={!isInbox() && openIdx() >= 0 && openCount() > 1}>
                <box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
                  {chipButton("◂", () => moveFocus(sessionID(), -1), {
                    sessionID: sessionID(),
                    color: theme.text.muted,
                    paddingX: 0,
                  })}
                  <text selectable={false} fg={theme.text.muted}>
                    {openIdx() + 1}/{openCount()}
                  </text>
                  {chipButton("▸", () => moveFocus(sessionID(), 1), {
                    sessionID: sessionID(),
                    color: theme.text.muted,
                    paddingX: 0,
                  })}
                </box>
              </Show>
              <Clickable
                sessionID={sessionID()}
                paddingX={0}
                onActivate={() => toggleView(sessionID())}
              >
                <text selectable={false} fg={isInbox() ? theme.text.feedback.info.base : theme.text.muted}>
                  {isInbox()
                    ? <strong>{`Inbox${otherCount() > 0 ? ` (${otherCount()})` : ""}`}</strong>
                    : `Inbox${otherCount() > 0 ? ` (${otherCount()})` : ""}`}
                </text>
              </Clickable>
              <Clickable
                sessionID={sessionID()}
                paddingX={0}
                onActivate={props.panel.toggleFullscreen}
              >
                <text selectable={false} fg={theme.text.muted}>
                  {props.panel.presentation === "fullscreen" ? "[dock]" : "[f]"}
                </text>
              </Clickable>
              {chipButton(
                "×",
                () => {
                  setState("keyboardArmed", sessionID(), false)
                  props.panel.close()
                },
                { color: theme.text.muted, paddingX: 0 },
              )}
            </box>
          </box>

          <Show when={activePauseFor(snapshot(), state.now)}>
            {(pause) => (
              <box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
                <text selectable={false} fg={theme.text.muted}>
                  ⏸ Paused · {pauseMinutesLeft(pause(), state.now)}m left
                </text>
                {chipButton("[Resume]", () => resumePause(sessionID()), {
                  sessionID: sessionID(),
                  color: theme.text.feedback.info.base,
                  paddingX: 0,
                })}
              </box>
            )}
          </Show>

          <Show
            when={snapshot()}
            fallback={<text selectable={false} fg={theme.text.muted}>Loading Attention…</text>}
          >
            {(currentSnapshot) => (
              <Show
                when={isInbox()}
                fallback={
                  <FocusView
                    sessionID={sessionID()}
                    snapshot={currentSnapshot}
                    panelWidth={props.panel.width}
                    detailsStyle={detailsStyle}
                    discussStyle={discussStyle}
                  />
                }
              >
                <InboxView
                  sessionID={sessionID()}
                  snapshot={currentSnapshot}
                  onActivate={activateInboxEntry}
                  panelWidth={props.panel.width}
                />
              </Show>
            )}
          </Show>

          <text selectable={false} wrapMode="word" flexShrink={0} fg={theme.text.faint}>
            {!isInbox() && isInputFocused()
              ? "Enter send · Esc exit chat"
              : isArmed() && !isInbox()
                ? `1-9 pick · c chat · e explain · s snooze · D dismiss · Tab ${getFocusTab(sessionID()) === "decision" ? "discuss" : "decision"}`
                : isArmed() && isInbox()
                  ? "↑/↓ select · Enter open · A batch-ack · Esc back"
                  : "Click panel to use shortcuts · i inbox"}
          </text>
        </box>
      )
    }

    function FocusView(props: {
      sessionID: string
      snapshot: Accessor<SessionSnapshot>
      panelWidth: number
      detailsStyle: SyntaxStyle | null
      discussStyle: SyntaxStyle | null
    }) {
      const activeItem = (): QueueItem | undefined => {
        const current = props.snapshot()
        const focusedID = state.focusedItemID[props.sessionID] ?? ""
        if (focusedID !== "") {
          const direct =
            current.open.find((item) => item.id === focusedID) ??
            current.closed.find((item) => item.id === focusedID)
          if (direct) return direct
        }
        return current.open[0]
      }
      const activeOthers = (): OtherSessionSummary[] =>
        props.snapshot().otherSessions.filter((other) => other.openCount > 0)

      return (
        <box flexDirection="column" flexGrow={1} minHeight={0}>
          <Show when={activeItem()}>
            {(item) => (
              <FocusCard
                sessionID={props.sessionID}
                item={item}
                snapshot={props.snapshot}
                panelWidth={props.panelWidth}
                detailsStyle={props.detailsStyle}
                discussStyle={props.discussStyle}
              />
            )}
          </Show>
          <Show when={!activeItem()}>
            <box flexDirection="column" flexGrow={1} minHeight={0} justifyContent="center" alignItems="center" gap={1}>
              <text selectable={false} fg={theme.text.feedback.success.base}>
                <strong>You're all caught up</strong>
              </text>
              <text selectable={false} fg={theme.text.muted}>
                No open items waiting on you in this session.
              </text>
              <Show when={props.snapshot().closed.length > 0}>
                {chipButton(
                  `[i] View ${props.snapshot().closed.length} closed item(s)`,
                  () => setState("viewMode", props.sessionID, "inbox"),
                  { sessionID: props.sessionID, color: theme.text.feedback.info.base },
                )}
              </Show>
              <Show when={activeOthers().length > 0}>
                <box flexDirection="column" alignItems="center" gap={1} marginTop={1}>
                  <text selectable={false} fg={theme.text.feedback.warning.base}>
                    Other sessions waiting:
                  </text>
                  <For each={activeOthers().slice(0, 5)}>
                    {(other) =>
                      chipButton(
                        `→ ${resolveOtherTitle(other)} (${other.openCount} open${other.blockingCount > 0 ? `, ${other.blockingCount} blocking` : ""})`,
                        () => jumpToSession(other.sessionID),
                        { sessionID: props.sessionID, color: theme.text.feedback.info.base },
                      )
                    }
                  </For>
                  <Show when={activeOthers().length > 5}>
                    {chipButton(
                      `[i] View all ${activeOthers().length} in Inbox`,
                      () => setState("viewMode", props.sessionID, "inbox"),
                      { sessionID: props.sessionID, color: theme.text.feedback.info.base },
                    )}
                  </Show>
                </box>
              </Show>
              <Show when={(props.snapshot().staleOtherCount ?? 0) > 0}>
                {chipButton(
                  `[Clear ${props.snapshot().staleOtherCount} stale]`,
                  () => void clearStaleSessions(props.sessionID),
                  { sessionID: props.sessionID, color: theme.text.feedback.warning.base },
                )}
              </Show>
            </box>
          </Show>
        </box>
      )
    }

    function FocusCard(props: {
      sessionID: string
      item: Accessor<QueueItem>
      snapshot: Accessor<SessionSnapshot>
      panelWidth: number
      detailsStyle: SyntaxStyle | null
      discussStyle: SyntaxStyle | null
    }) {
      const isOpen = (): boolean => props.item().status === "open"
      const itemKey = (): string => `${props.sessionID}:${props.item().id}`
      const activeTab = (): "decision" | "discuss" => getFocusTab(props.sessionID)
      const thread = (): ChatMessage[] => threadFor(props.snapshot().chat, props.item().id)
      const pendingClose = (): PendingClose | undefined => {
        const closing = props.snapshot().pendingClose
        return closing?.itemID === props.item().id ? closing : undefined
      }
      const threadBusy = (): boolean =>
        thread().some((message) => message.kind === "you" && (message.status === "thinking" || message.status === "queued"))
      const urgencyAccent = (urgency: ItemUrgency) =>
        urgency === "blocking"
          ? theme.text.feedback.error.base
          : urgency === "normal"
            ? theme.text.feedback.warning.base
            : theme.border.base
      const kindLabel = (kind: ItemKind): string => kind.toUpperCase()

      return (
        <box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0}>
          <box flexDirection="column" flexShrink={0}>
            <box
              flexDirection="column"
              gap={0}
              paddingLeft={1}
              border={["left"]}
              borderStyle="single"
              borderColor={urgencyAccent(props.item().urgency)}
              flexShrink={0}
            >
              <box flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={1} rowGap={0}>
                <text selectable={false} fg={props.item().urgency === "blocking"
                  ? theme.text.feedback.error.base
                  : props.item().urgency === "normal"
                    ? theme.text.feedback.warning.base
                    : theme.text.muted}>
                  <strong>{props.item().urgency.toUpperCase()}</strong>
                </text>
                <text selectable={false} fg={theme.text.muted}>· {kindLabel(props.item().kind)}</text>
                <Show when={props.item().autoCaptured === true}>
                  <text selectable={false} fg={theme.text.faint}>· auto</text>
                </Show>
                <Show when={props.item().originAgent}>
                  <text selectable={false} fg={theme.text.muted}>[subagent: {props.item().originAgent}]</text>
                </Show>
                <Show when={props.item().snoozedAt !== undefined && isOpen()}>
                  <text selectable={false} fg={theme.text.muted}>[snoozed]</text>
                </Show>
              </box>
              <text fg={theme.text.base} selectable wrapMode="word">
                <strong>{props.item().title}</strong>
              </text>
            </box>

            <box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1} flexShrink={0}>
              <box flexDirection="row" alignItems="center" gap={2} flexShrink={0}>
                <Clickable
                  sessionID={props.sessionID}
                  paddingX={0}
                  onActivate={() => setFocusTab(props.sessionID, "decision")}
                >
                  <text selectable={false} fg={activeTab() === "decision" ? theme.text.feedback.info.base : theme.text.muted}>
                    {activeTab() === "decision" ? <strong>▸ Decision</strong> : "Decision"}
                  </text>
                </Clickable>
                <Clickable
                  sessionID={props.sessionID}
                  paddingX={0}
                  onActivate={() => {
                    setFocusTab(props.sessionID, "discuss")
                    queueMicrotask(() => scrollPanelBottom(props.sessionID))
                  }}
                >
                  <text selectable={false} fg={activeTab() === "discuss" ? theme.text.feedback.info.base : theme.text.muted}>
                    {activeTab() === "discuss"
                      ? <strong>{`▸ Discuss${thread().length > 0 ? ` (${thread().length})` : ""}${threadBusy() ? " · …" : ""}`}</strong>
                      : `Discuss${thread().length > 0 ? ` (${thread().length})` : ""}${threadBusy() ? " · …" : ""}`}
                  </text>
                </Clickable>
              </box>
              <box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
                <Show when={isOpen()} fallback={chipButton(
                  "← Back",
                  () => setFocusedItem(props.sessionID, props.snapshot().open[0]?.id ?? ""),
                  { sessionID: props.sessionID, color: theme.text.muted, paddingX: 0 },
                )}>
                  {chipButton("Snooze (s)", () => void snoozeItem(props.sessionID, props.item().id), {
                    sessionID: props.sessionID,
                    color: theme.text.muted,
                    paddingX: 0,
                  })}
                  {chipButton("Dismiss (D)", () => void dismissItem(props.sessionID, props.item().id), {
                    sessionID: props.sessionID,
                    color: theme.text.muted,
                    paddingX: 0,
                  })}
                </Show>
              </box>
            </box>
            <Hairline width={props.panelWidth} inset={6} />
          </box>

          <Show when={pendingClose()}>
            {(closing) => (
              <box
                flexDirection="row"
                flexWrap="wrap"
                alignItems="center"
                justifyContent="space-between"
                columnGap={1}
                rowGap={0}
                paddingLeft={1}
                border={["left"]}
                borderStyle="single"
                borderColor={theme.text.feedback.warning.base}
                flexShrink={0}
              >
                <text selectable={false} fg={theme.text.feedback.warning.base}>
                  Closing: {closing().decision} · {Math.max(0, Math.ceil((closing().dueAt - state.now) / 1000))}s
                </text>
                {chipButton("[u] Undo", () => undoClose(props.sessionID), {
                  sessionID: props.sessionID,
                  color: theme.text.muted,
                  paddingX: 0,
                })}
              </box>
            )}
          </Show>

          <scrollbox
            ref={(el) => {
              scrollRefs.set(props.sessionID, el)
              onCleanup(() => {
                if (scrollRefs.get(props.sessionID) === el) scrollRefs.delete(props.sessionID)
              })
            }}
            flexGrow={1}
            flexShrink={1}
            minHeight={0}
            scrollY
            scrollX={false}
            stickyScroll={false}
            paddingRight={1}
          >
            <Show when={activeTab() === "decision"}>
              <box flexDirection="column" gap={1}>
                <Show
                  when={
                    props.item().plainSummary.trim() !== "" &&
                    props.item().plainSummary.trim() !== props.item().title.trim()
                  }
                >
                  <text fg={theme.text.muted} selectable wrapMode="word">{props.item().plainSummary}</text>
                </Show>
                <Show when={props.item().impact}>
                  <text wrapMode="word">
                    <span style={{ fg: theme.text.feedback.warning.base }}>Impact: </span>
                    <span style={{ fg: theme.text.muted }}>{props.item().impact}</span>
                  </text>
                </Show>
                <Show when={props.item().defaultAction}>
                  <text fg={theme.text.faint} wrapMode="word">
                    While waiting: {props.item().defaultAction}
                  </text>
                </Show>
                <Show when={props.item().reversible === false}>
                  <text fg={theme.text.feedback.error.base}>Irreversible · Confirm carefully before choosing.</text>
                </Show>
                <Show when={!isOpen()}>
                  <text fg={theme.text.feedback.success.base} wrapMode="word">
                    Closed: {props.item().answer ?? props.item().withdrawnReason ?? "No answer"}
                    {props.item().silentAck ? " (silent)" : ""}
                  </text>
                </Show>

                <Show when={isOpen()}>
                  <box flexDirection="column" gap={1}>
                    <Show when={props.item().kind === "ack"}>
                      {(() => {
                        const answer = props.item().options[0] ?? "Acknowledge"
                        const label = displayOptionLabel(answer, props.item().recommended === 0)
                        return (
                          <Clickable
                            sessionID={props.sessionID}
                            width="100%"
                            bg={theme.background.raised.high}
                            hoverBg={theme.background.raised.max}
                            border={["left"]}
                            borderColor={theme.border.base}
                            onActivate={() => void answerItem(props.sessionID, props.item(), answer)}
                          >
                            <box flexDirection="row" alignItems="flex-start" gap={1} width="100%">
                              <text selectable={false} fg={theme.text.feedback.success.base} width={5} flexShrink={0}>
                                <strong>[a]</strong>
                              </text>
                              <text fg={theme.text.base} wrapMode="word" flexGrow={1} flexShrink={1}>
                                {label} (silent)
                              </text>
                            </box>
                          </Clickable>
                        )
                      })()}
                    </Show>
                    <For each={props.item().options}>
                      {(option, index) => {
                        const optionIdx = index()
                        const recommended = props.item().recommended === optionIdx
                        const risky = isRiskyOption(option)
                        const prefix = `[${optionIdx + 1}]${recommended ? " ★" : risky ? " !" : ""}`
                        const duplicateAck =
                          props.item().kind === "ack" &&
                          optionIdx === 0 &&
                          displayOptionLabel(option, recommended).trim().toLowerCase() === "acknowledge"
                        return (
                          <Show when={!duplicateAck}>
                            <Clickable
                              sessionID={props.sessionID}
                              width="100%"
                              bg={theme.background.raised.high}
                              hoverBg={theme.background.raised.max}
                              border={["left"]}
                              borderColor={recommended ? theme.text.feedback.info.base : theme.border.base}
                              onActivate={() => void answerItem(props.sessionID, props.item(), option)}
                            >
                              <box flexDirection="row" alignItems="flex-start" gap={1} width="100%">
                                <text
                                  selectable={false}
                                  fg={risky ? theme.text.feedback.warning.base : recommended ? theme.text.feedback.info.base : theme.text.muted}
                                  width={5}
                                  flexShrink={0}
                                >
                                  {prefix}
                                </text>
                                <text
                                  fg={risky ? theme.text.feedback.warning.base : theme.text.base}
                                  wrapMode="word"
                                  flexGrow={1}
                                  flexShrink={1}
                                >
                                  {displayOptionLabel(option, recommended)}
                                </text>
                              </box>
                            </Clickable>
                          </Show>
                        )
                      }}
                    </For>
                    <Show when={props.item().allowCustom}>
                      <Clickable
                        sessionID={props.sessionID}
                        width="100%"
                        bg={theme.background.raised.high}
                        hoverBg={theme.background.raised.max}
                        border={["left"]}
                        borderColor={theme.border.base}
                        onActivate={() => void customAnswer(props.sessionID)}
                      >
                        <box flexDirection="row" alignItems="flex-start" gap={1} width="100%">
                          <text selectable={false} fg={theme.text.feedback.info.base} width={5} flexShrink={0}>[t]</text>
                          <text fg={theme.text.feedback.info.base} wrapMode="word" flexGrow={1} flexShrink={1}>
                            {props.item().kind === "ack" ? "Add comment / override…" : "Type another answer…"}
                          </text>
                        </box>
                      </Clickable>
                    </Show>
                  </box>
                </Show>

                <Show when={props.item().details.trim() !== ""}>
                  <box flexDirection="column" gap={1}>
                    {chipButton(
                      state.expandedDetails[itemKey()] ? "▾ Details (d)" : "▸ Details (d)",
                      () => toggleDetails(props.sessionID, props.item().id),
                      { sessionID: props.sessionID, color: theme.text.muted, paddingX: 0 },
                    )}
                    <Show when={state.expandedDetails[itemKey()]}>
                      <box border={["left"]} borderStyle="single" borderColor={theme.border.base} paddingLeft={1}>
                        <MarkdownBlock
                          content={props.item().details}
                          syntaxStyle={props.detailsStyle}
                          fallbackFg={theme.text.muted}
                        />
                      </box>
                    </Show>
                  </box>
                </Show>
              </box>
            </Show>

            <Show when={activeTab() === "discuss"}>
              <box flexDirection="column" gap={1}>
                <Show when={thread().length === 0 && isOpen()}>
                  <text fg={theme.text.faint}>Read-only · separate from main chat</text>
                  <box flexDirection="row" flexWrap="wrap" gap={1}>
                    <For each={STARTER_PROMPTS}>
                      {(starter, index) =>
                        chipButton(
                          index() === 0 ? "[e] Explain simply" : starter,
                          () =>
                            void sendChat(
                              props.sessionID,
                              props.item().id,
                              starter,
                              starter === STARTER_PROMPTS[0],
                            ),
                          {
                            sessionID: props.sessionID,
                            color: index() === 0 ? theme.text.feedback.info.base : theme.text.muted,
                            bg: theme.background.raised.high,
                            flexShrink: 0,
                          },
                        )
                      }
                    </For>
                  </box>
                </Show>
                <For each={thread()}>
                  {(message) => (
                    <ThreadEntry
                      sessionID={props.sessionID}
                      message={message}
                      snapshot={props.snapshot}
                      discussStyle={props.discussStyle}
                    />
                  )}
                </For>
              </box>
            </Show>
          </scrollbox>

          <Show when={isOpen()}>
            <box flexDirection="column" gap={0} flexShrink={0} minHeight={1}>
              <Hairline
                width={props.panelWidth}
                inset={4}
                color={state.inputFocused[props.sessionID] ? theme.text.feedback.info.base : theme.border.base}
              />
              <ChatComposer sessionID={props.sessionID} item={props.item} />
            </box>
          </Show>
        </box>
      )
    }

    function ThreadEntry(props: {
      sessionID: string
      message: ChatMessage
      snapshot: Accessor<SessionSnapshot>
      discussStyle: SyntaxStyle | null
    }) {
      if (props.message.kind === "you") {
        const msg = () => props.message as Extract<ChatMessage, { kind: "you" }>
        const status = (): string => {
          const m = msg()
          if (m.status === "queued") return "Queued"
          if (m.status === "thinking") {
            const elapsed = Math.max(0, Math.floor((state.now - (m.since ?? m.at)) / 1000))
            const activity = props.snapshot().liveActivity[m.id] ?? "working"
            return `Thinking · ${elapsed}s · ${activity}`
          }
          if (m.status === "failed") return `Failed: ${m.reason ?? "Unknown error"}`
          return "Answered"
        }
        const statusColor = () => {
          const m = msg()
          if (m.status === "failed") return theme.text.feedback.error.base
          if (m.status === "thinking") return theme.text.feedback.warning.base
          return theme.text.faint
        }
        return (
          <box
            flexDirection="column"
            gap={0}
            paddingX={1}
            paddingY={0}
            border={["left"]}
            borderStyle="single"
            borderColor={theme.text.feedback.success.base}
          >
            <box flexDirection="row" flexWrap="wrap" alignItems="center" gap={1}>
              <text selectable={false} fg={theme.text.feedback.success.base}>
                <strong>You</strong>
              </text>
              <text selectable={false} fg={statusColor()}>{status()}</text>
              <Show when={msg().status === "thinking"}>
                {chipButton("[x] Cancel", () => cancelMessage(props.sessionID, msg().itemID, msg().id), {
                  sessionID: props.sessionID,
                  color: theme.text.feedback.error.base,
                })}
              </Show>
              <Show when={msg().status === "failed"}>
                {chipButton("[r] Retry", () => retryMessage(props.sessionID, msg().id), {
                  sessionID: props.sessionID,
                  color: theme.text.feedback.info.base,
                })}
                {chipButton("[x] Delete", () => cancelMessage(props.sessionID, msg().itemID, msg().id), {
                  sessionID: props.sessionID,
                  color: theme.text.muted,
                })}
              </Show>
            </box>
            <text fg={theme.text.base} selectable>{msg().text}</text>
          </box>
        )
      }

      if (props.message.kind === "assistant") {
        const msg = props.message
        const key = `${props.sessionID}:${msg.id}`
        const isLong = msg.text.length > 1600
        const expanded = (): boolean => state.expandedMessages[key] === true
        const checked = msg.checked?.join(" · ")
        return (
          <box
            flexDirection="column"
            gap={0}
            paddingX={1}
            paddingY={0}
            backgroundColor={theme.background.raised.high}
            border={["left"]}
            borderStyle="single"
            borderColor={theme.text.feedback.info.base}
          >
            <text selectable={false} fg={theme.text.feedback.info.base}>
              <strong>Discuss</strong>
              {msg.model ? ` · ${msg.model}` : ""}
              {finiteNumber(msg.seconds) ? ` · ${msg.seconds.toFixed(1)}s` : ""}
            </text>
            <Show when={checked}>
              <text fg={theme.text.faint}>Checked: {checked}</text>
            </Show>
            <MarkdownBlock
              content={isLong && !expanded() ? `${msg.text.slice(0, 1600)}…` : msg.text}
              syntaxStyle={props.discussStyle}
              fallbackFg={theme.text.base}
            />
            <Show when={isLong}>
              {chipButton(
                expanded() ? "[less ▴]" : "[more ▾]",
                () => setState("expandedMessages", key, !expanded()),
                { sessionID: props.sessionID, color: theme.text.feedback.info.base },
              )}
            </Show>
          </box>
        )
      }

      return (
        <box
          flexDirection="column"
          gap={0}
          paddingX={1}
          paddingY={0}
          backgroundColor={theme.background.raised.high}
          border={["left"]}
          borderStyle="single"
          borderColor={theme.text.feedback.success.base}
        >
          <text selectable={false} fg={theme.text.feedback.success.base}>
            <strong>Sent to session</strong> ·{" "}
            {props.message.silent
              ? "silent acknowledgment"
              : `${props.message.count} chat message${props.message.count === 1 ? "" : "s"}`}
          </text>
          <text fg={theme.text.muted} selectable>{props.message.text}</text>
        </box>
      )
    }

    function ChatComposer(props: {
      sessionID: string
      item: Accessor<QueueItem>
    }) {
      let input: InputRenderable | undefined
      const onFocused = (): void => setState("inputFocused", props.sessionID, true)
      const onBlurred = (): void => setState("inputFocused", props.sessionID, false)

      createEffect(() => {
        if (state.inputFocused[props.sessionID] && input && !input.focused) input.focus()
      })

      onCleanup(() => {
        if (input) {
          input.off("focused", onFocused)
          input.off("blurred", onBlurred)
        }
        if (inputRefs.get(props.sessionID) === input) inputRefs.delete(props.sessionID)
        setState("inputFocused", props.sessionID, false)
      })

      const submit = (raw?: string): void => {
        const text = (raw ?? state.chatInput[props.sessionID] ?? "").trim()
        if (text) void sendChat(props.sessionID, props.item().id, text)
      }

      const focused = (): boolean => state.inputFocused[props.sessionID] === true
      const hasDraft = (): boolean => (state.chatInput[props.sessionID] ?? "").trim().length > 0

      return (
        <box
          flexDirection="row"
          alignItems="center"
          gap={1}
          height={1}
          minHeight={1}
          flexShrink={0}
          paddingX={1}
          backgroundColor={theme.background.raised.high}
          onMouseDown={(event: MouseEvent) => {
            if (event.button !== 0) return
            // Clicking ANYWHERE on the composer focuses both panel and <input> immediately
            event.stopPropagation()
            focusChatInput(props.sessionID)
          }}
        >
          <text selectable={false} fg={focused() ? theme.text.feedback.info.base : theme.text.muted}>
            ›
          </text>
          <input
            ref={(element) => {
              input = element
              inputRefs.set(props.sessionID, element)
              element.on("focused", onFocused)
              element.on("blurred", onBlurred)
            }}
            flexGrow={1}
            value={state.chatInput[props.sessionID] ?? ""}
            placeholder="Ask, refine, or add context…"
            textColor={theme.text.base}
            backgroundColor={theme.background.raised.high}
            placeholderColor={theme.text.faint}
            onInput={(value) => setState("chatInput", props.sessionID, value)}
            onSubmit={submit}
            onMouseDown={(event: MouseEvent) => {
              if (event.button !== 0) return
              event.stopPropagation()
              focusChatInput(props.sessionID)
            }}
            onKeyDown={(event) => {
              const name = event.name.toLowerCase()
              if (name === "esc" || name === "escape" || name === "tab") {
                event.preventDefault()
                blurChatInput(props.sessionID)
              }
            }}
          />
          <Clickable
            sessionID={props.sessionID}
            disabled={!hasDraft()}
            paddingX={0}
            onActivate={() => submit()}
          >
            <text selectable={false} fg={hasDraft() ? theme.text.feedback.info.base : theme.text.faint}>Send</text>
          </Clickable>
        </box>
      )
    }

    function InboxView(props: {
      sessionID: string
      snapshot: Accessor<SessionSnapshot>
      onActivate: (entry: InboxEntry) => void
      panelWidth: number
    }) {
      const groups: ItemUrgency[] = ["blocking", "normal", "low"]
      const entries = (): InboxEntry[] => inboxEntriesFor(props.snapshot())
      const cursor = (): number => Math.min(state.inboxCursor[props.sessionID] ?? 0, Math.max(0, entries().length - 1))
      const safeAckCount = (): number =>
        props.snapshot().open.filter((item) => item.kind === "ack" && item.reversible !== false).length
      const staleOtherCount = (): number => props.snapshot().staleOtherCount ?? 0

      const entryIndexOf = (match: (entry: InboxEntry) => boolean): number => entries().findIndex(match)

      const itemRow = (item: QueueItem, closed: boolean) => {
        const idx = () =>
          entryIndexOf((e) => e.kind === (closed ? "closed" : "open") && e.item.id === item.id)
        const selected = () => idx() === cursor()
        const messages = props.snapshot().chat.filter(
          (message) => message.itemID === item.id && message.kind !== "sent",
        )
        const replying = messages.some((message) => message.kind === "you" && message.status === "thinking")
        return (
          <Clickable
            sessionID={props.sessionID}
            width="100%"
            bg={selected() ? theme.background.raised.high : undefined}
            hoverBg={theme.background.raised.max}
            onActivate={() => {
              const pos = idx()
              if (pos >= 0) setState("inboxCursor", props.sessionID, pos)
              props.onActivate(closed ? { kind: "closed", item } : { kind: "open", item })
            }}
          >
            <text selectable={false} fg={selected() ? theme.text.feedback.info.base : theme.text.base}>
              {selected() ? "▸ " : "  "}
              {closed ? "✓ " : ""}
              {item.kind.toUpperCase()} · {item.title}
              {item.snoozedAt !== undefined && !closed ? " [snoozed]" : ""}
              {closed ? ` → ${trimText(item.answer ?? "answered", 32)}` : ""}
              {messages.length > 0 ? ` · ${messages.length} chat` : ""}
              {replying ? " · replying…" : ""}
            </text>
          </Clickable>
        )
      }

      return (
        <box flexDirection="column" flexGrow={1} gap={1}>
          <Show when={safeAckCount() > 0 || staleOtherCount() > 0}>
            <box flexDirection="row" alignItems="center" flexWrap="wrap" gap={1}>
              <Show when={safeAckCount() > 0}>
                {chipButton(
                  `[A] Batch-Ack ${safeAckCount()} safe FYIs`,
                  () => void batchAck(props.sessionID),
                  { sessionID: props.sessionID, color: theme.text.feedback.success.base, bold: true },
                )}
              </Show>
              <Show when={staleOtherCount() > 0}>
                {chipButton(
                  `[Clear ${staleOtherCount()} stale]`,
                  () => void clearStaleSessions(props.sessionID),
                  { sessionID: props.sessionID, color: theme.text.feedback.warning.base },
                )}
              </Show>
            </box>
          </Show>

          <scrollbox
            ref={(el) => {
              scrollRefs.set(props.sessionID, el)
              onCleanup(() => {
                if (scrollRefs.get(props.sessionID) === el) scrollRefs.delete(props.sessionID)
              })
            }}
            flexGrow={1}
            scrollY
            scrollX={false}
            stickyScroll={false}
            paddingRight={1}
          >
            <box flexDirection="column" gap={1}>
              <For each={groups}>
                {(urgency) => {
                  const items = (): QueueItem[] => props.snapshot().open.filter((item) => item.urgency === urgency)
                  return (
                    <Show when={items().length > 0}>
                      <box flexDirection="column" gap={0}>
                        <text
                          selectable={false}
                          fg={
                            urgency === "blocking"
                              ? theme.text.feedback.error.base
                              : urgency === "normal"
                                ? theme.text.feedback.warning.base
                                : theme.text.muted
                          }
                        >
                          <strong>{urgency.toUpperCase()}</strong>
                        </text>
                        <For each={items()}>{(item) => itemRow(item, false)}</For>
                      </box>
                    </Show>
                  )
                }}
              </For>

              <Show when={props.snapshot().open.length === 0}>
                <text selectable={false} fg={theme.text.feedback.success.base}>
                  No open items in this session.
                </text>
              </Show>

              <Show when={props.snapshot().closed.length > 0}>
                <box flexDirection="column" gap={0}>
                  <text selectable={false} fg={theme.text.feedback.info.base}>
                    <strong>CLOSED IN THIS SESSION</strong>
                  </text>
                  <For each={props.snapshot().closed}>{(item) => itemRow(item, true)}</For>
                </box>
              </Show>

              <Show when={props.snapshot().otherSessions.length > 0}>
                <box flexDirection="column" gap={0}>
                  <text selectable={false} fg={theme.text.feedback.warning.base}>
                    <strong>OTHER SESSIONS</strong>
                  </text>
                  <For each={props.snapshot().otherSessions}>
                    {(other) => {
                      const idx = () => entryIndexOf((e) => e.kind === "other" && e.other.sessionID === other.sessionID)
                      const selected = () => idx() === cursor()
                      const suffix = ` · ${other.openCount} open${other.blockingCount > 0 ? ` · ${other.blockingCount} blocking` : ""}`
                      const maxTitle = Math.max(12, Math.max(10, (props.panelWidth || 60) - 6) - suffix.length - 4)
                      return (
                        <Clickable
                          sessionID={props.sessionID}
                          width="100%"
                          bg={selected() ? theme.background.raised.high : undefined}
                          hoverBg={theme.background.raised.max}
                          onActivate={() => props.onActivate({ kind: "other", other })}
                        >
                          <text selectable={false} fg={selected() ? theme.text.feedback.info.base : theme.text.base}>
                            {selected() ? "▸ " : "  "}
                            {trimText(resolveOtherTitle(other), maxTitle)}
                            {suffix}
                          </text>
                        </Clickable>
                      )
                    }}
                  </For>
                </box>
              </Show>
            </box>
          </scrollbox>
        </box>
      )
    }

    function SessionStatus(props: { sessionID: string; sidebar?: boolean }) {
      createEffect(() => {
        if (!state.snapshots[props.sessionID]) ensureSnapshot(props.sessionID)
      })
      const snapshot = (): SessionSnapshot | undefined => state.snapshots[props.sessionID]
      const localCount = (): number => snapshot()?.open.length ?? 0
      const otherCount = (): number =>
        snapshot()?.otherSessions.reduce((total, session) => total + session.openCount, 0) ?? 0
      const totalCount = (): number => localCount() + otherCount()
      const blockingCount = (): number =>
        (snapshot()?.open.filter((item) => item.urgency === "blocking").length ?? 0) +
        (snapshot()?.otherSessions.reduce((total, session) => total + session.blockingCount, 0) ?? 0)
      const localBlockingCount = (): number =>
        snapshot()?.open.filter((item) => item.urgency === "blocking").length ?? 0

      const pausedNow = (): PauseState | undefined => activePauseFor(snapshot(), state.now)

      return (
        <Show when={props.sidebar ? localCount() > 0 : totalCount() > 0 || pausedNow() !== undefined}>
          <Show when={snapshot()} fallback={null}>
            {(currentSnapshot) => (
              <Clickable
                paddingX={props.sidebar ? 1 : 0}
                hoverBg={theme.background.raised.high}
                onActivate={() => {
                  if (!props.sidebar && localCount() === 0 && otherCount() > 0) {
                    setState("viewMode", props.sessionID, "inbox")
                  }
                  openPanel(false)
                }}
              >
                {props.sidebar ? (
                  <text
                    selectable={false}
                    fg={localBlockingCount() > 0 ? theme.text.feedback.error.base : theme.text.feedback.warning.base}
                  >
                    ● Attention · {localBlockingCount() > 0 ? `${localBlockingCount()} blocking · ` : ""}
                    {trimText(currentSnapshot().open[0]?.title ?? "Open panel", 28)}
                  </text>
                ) : (
                  <text
                    selectable={false}
                    fg={
                      pausedNow() && totalCount() === 0
                        ? theme.text.muted
                        : blockingCount() > 0
                          ? theme.text.feedback.error.base
                          : theme.text.feedback.warning.base
                    }
                  >
                    {pausedNow() && totalCount() === 0
                      ? `⏸ Attention paused (${pauseMinutesLeft(pausedNow()!, state.now)}m)`
                      : `${localCount() === 0
                          ? `● Attention: ${otherCount()} other`
                          : otherCount() > 0
                            ? `● Attention: ${localCount()} (+${otherCount()} other)`
                            : `● Attention: ${localCount()}`}${pausedNow() ? " (paused)" : ""}`}
                  </text>
                )}
              </Clickable>
            )}
          </Show>
        </Show>
      )
    }

    const unsubscribePluginUpdated = context.data.on("plugin.updated", () => {
      const sid = routedSessionID()
      if (sid) void refreshSnapshot(sid)
    })

    const unsubscribeServerConnected = context.data.on("server.connected", () => {
      if (disposed) return
      const sid = visibleSessionID()
      if (sid) void refreshSnapshot(sid)
    })

    const refreshAfterReconnect = (): void => {
      if (disposed) return
      const sid = visibleSessionID() ?? routedSessionID()
      if (sid) void refreshSnapshot(sid)
      for (const [key, snap] of Object.entries(state.snapshots)) {
        if (key !== sid && (isSnapshotWaiting(snap) || activePauseFor(snap, Date.now()))) void refreshSnapshot(key)
      }
    }

    const unsubscribeChanged = subscribeChanged(rpc.events, async (event) => {
      const change = readChangedEvent(event.data)
      if (!change || disposed) return
      if (event.location) locationsBySession.set(change.sessionID, event.location)

      const routeSessionID = routedSessionID()
      const panel = context.ui.panel.current()
      const currentVisibleID = panel?.name === PANEL_NAME ? panel.sessionID : routeSessionID
      const visibleMatchesChange =
        Boolean(currentVisibleID) &&
        (currentVisibleID === change.sessionID ||
          state.snapshots[currentVisibleID as string]?.sessionID === change.sessionID)
      const isTargetEmptying =
        (change.reason === "answered" || change.reason === "withdrawn") && visibleMatchesChange
      const panelShowingTarget = panel?.name === PANEL_NAME && panel.sessionID === currentVisibleID
      const panelFocusID =
        visibleMatchesChange && currentVisibleID ? currentVisibleID : change.sessionID
      const wasInPanel =
        isTargetEmptying &&
        (panelInputs.get(panelFocusID)?.focused === true ||
          state.panelFocused[panelFocusID] === true ||
          state.keyboardArmed[panelFocusID] === true ||
          state.inputFocused[panelFocusID] === true)
      if (currentVisibleID) {
        void refreshSnapshot(currentVisibleID, {
          closeOnEmpty: isTargetEmptying && panelShowingTarget,
          returnFocusOnEmpty: wasInPanel,
        })
      }
      for (const [cachedKey, snap] of Object.entries(state.snapshots)) {
        if (
          cachedKey !== currentVisibleID &&
          (change.reason === "pause" || cachedKey === change.sessionID || snap.sessionID === change.sessionID)
        ) {
          void refreshSnapshot(cachedKey)
        }
      }
      if (change.reason === "pause" && routeSessionID && routeSessionID !== currentVisibleID && !state.snapshots[routeSessionID]) {
        void refreshSnapshot(routeSessionID)
      }

      if (change.reason !== "posted") return
      const routedTargetID =
        routeSessionID &&
        (routeSessionID === change.sessionID ||
          state.snapshots[routeSessionID]?.sessionID === change.sessionID)
          ? routeSessionID
          : undefined
      // Scope arrivals to the project this TUI is showing now (the routed session,
      // else its own location). A brand-new sibling session is discovered by
      // refreshing the routed snapshot: the server only lists same-project
      // sessions in otherSessions. Undeterminable stays silent.
      let knownSession = routedTargetID !== undefined
      if (!knownSession) {
        const targetID = routeSessionID ?? currentVisibleID
        if (targetID) {
          await refreshSnapshot(targetID).catch(() => undefined)
          if (disposed) return
          knownSession =
            state.snapshots[targetID]?.otherSessions.some((o) => o.sessionID === change.sessionID) ?? false
        }
      }
      if (!knownSession && !routeSessionID) {
        try {
          const info = context.data?.session?.get?.(change.sessionID) as
            | { projectID?: unknown; directory?: unknown; location?: { directory?: unknown } }
            | undefined
          const candPID = typeof info?.projectID === "string" ? info.projectID : undefined
          const candDir =
            typeof info?.location?.directory === "string"
              ? info.location.directory
              : typeof info?.directory === "string"
                ? info.directory
                : undefined
          if (candPID || candDir) {
            const proj = candPID
              ? (context.data?.project?.get?.(candPID) as { canonical?: string } | undefined)
              : undefined
            const locDir = (context.location as { directory?: string } | undefined)?.directory
            const ownProj = locDir
              ? (
                  context.data?.project?.list?.() as
                    | Array<{ id?: string; directory?: string; canonical?: string }>
                    | undefined
                )?.find((pr) => pr?.directory === locDir || pr?.canonical === locDir)
              : undefined
            knownSession = isSameProject(
              { projectID: ownProj?.id, directory: locDir, canonical: ownProj?.canonical },
              { projectID: candPID, directory: candDir, canonical: proj?.canonical },
            )
          }
        } catch {
          knownSession = false
        }
      }
      const alreadyFocused =
        panel?.name === PANEL_NAME &&
        panel.sessionID === panelFocusID &&
        state.panelFocused[panelFocusID] === true
      if (!alreadyFocused && knownSession) {
        context.ui.toast.show({
          title: "Attention",
          message: change.title ?? "A new item needs your attention.",
          variant: change.urgency === "blocking" ? "error" : "warning",
          sessionID: change.sessionID,
        })
      }

      if (knownSession && context.options.notifyOnArrival !== false) {
        void context.attention
          .notify({
            title: "Attention",
            message: change.title ?? "A new item needs your attention.",
            notification: { when: "blurred" },
            sound: { name: "question", when: "blurred" },
          })
          .catch(() => undefined)
      }

      if (context.options.autoOpenPanel !== false && routedTargetID) {
        const currentFocused = selectedOpenItem(routedTargetID)
        if (change.itemID && (!currentFocused || (change.urgency === "blocking" && currentFocused.urgency !== "blocking"))) {
          focusItem(routedTargetID, change.itemID)
        }
        // Passive arrival opens the panel WITHOUT stealing focus from the main prompt
        openPanelWithoutStealingFocus(routedTargetID)
      }
    }, refreshAfterReconnect)

    slotCleanups.push(
      context.ui.slot({
        append: "session.panel",
        render: (panel) => (panel.name === PANEL_NAME ? <AttentionPanel panel={panel} /> : null),
      }),
      context.ui.slot({
        append: "prompt.footer.status",
        render: ({ sessionID }) => (sessionID ? <SessionStatus sessionID={sessionID} /> : null),
      }),
      context.ui.slot({
        append: "sidebar.content",
        render: ({ sessionID }) => <SessionStatus sessionID={sessionID} sidebar />,
      }),
    )

    return () => {
      disposed = true
      unsubscribePluginUpdated()
      unsubscribeServerConnected()
      unsubscribeChanged()
      for (const cleanup of slotCleanups) cleanup()
      for (const timer of restoreTimers) clearTimeout(timer)
      restoreTimers.clear()
      if (ticker !== undefined) clearInterval(ticker)
      ticker = undefined
      if (pollTimer !== undefined) clearInterval(pollTimer)
      pollTimer = undefined
      activeRefreshCounts.clear()
      inFlightSnapshots.clear()
      pendingEmptyActions.clear()
      inputRefs.clear()
      pendingInputFocus.clear()
      scrollRefs.clear()
      panelRootRefs.clear()
      lastChatFocus.clear()
      panelInputs.clear()
    }
  },
})
