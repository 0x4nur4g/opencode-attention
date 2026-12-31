import { STARTER_PROMPTS, threadFor } from "../chat.js"
import { displayOptionLabel, focusIndex, isRiskyOption, successor } from "../queue.js"
import type { ChatMessage, QueueItem, SessionSnapshot } from "../types.js"
import { activePause, errorMessage, parseChangedEvent, parseSnapshot } from "./parse.js"

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

type ViewMode = "focus" | "inbox"
type FocusTab = "decision" | "discuss"

interface SessState {
  view: ViewMode
  focusID: string
  tab: FocusTab
  confirm: { itemID: string; answer: string; typed: boolean } | null
  detailsOpen: Record<string, boolean>
  busy: Record<string, boolean>
  loading: boolean
  error: string
}

interface RouteInfo {
  sessionID: string
  directory?: string
  server?: string
}

interface RpcOutcome {
  ok: boolean
  result?: any
  error?: string
  server?: string
}

const URGENCY_ORDER = ["blocking", "normal", "low"] as const

function setup(ctx: WindowContext): void {
  const Server = ctx.GetService("Server")
  const Servers = ctx.GetService("Servers")
  const Sessions = ctx.GetService("Sessions")
  const Layout = ctx.GetService("Layout")
  const Tabs = ctx.GetService("Tabs")
  const Composer = ctx.GetService("Composer")
  const Toast = ctx.GetService("Toast")
  const Notifications = ctx.GetService("Notifications")

  const changed = ctx.CreateSignal()
  const customEditor = ctx.CreateEditor("")
  const chatEditor = ctx.CreateEditor("")

  const snapshots = new Map<string, SessionSnapshot>()
  const states = new Map<string, SessState>()
  const routes = new Map<string, RouteInfo>()
  const snapshotServer = new Map<string, string>()
  const refreshVersion = new Map<string, number>()
  const refreshPromise = new Map<string, Promise<void>>()
  const trailing = new Set<string>()
  const pauseExpiryDone = new Set<string>()
  let activeRoute: RouteInfo | undefined
  // Last session the host handed us (panel render / pill show props). Fallback source
  // for commands when Sessions.Routed() yields nothing in this window.
  let lastKnownSession: RouteInfo | undefined
  let disposed = false
  let nowMs = Date.now()
  let tickId: number | undefined
  let pollId: number | undefined
  let lastPausePoll = 0

  const optTrue = (name: string): boolean => {
    const opts: any = ctx.options ?? {}
    return opts[name] !== false
  }
  const pillSessionOnly = (): boolean => {
    const opts: any = ctx.options ?? {}
    return opts.composerPillScope === "session"
  }
  const fire = (): void => {
    if (!disposed) changed.Fire()
  }
  const stateFor = (sid: string): SessState => {
    let st = states.get(sid)
    if (!st) {
      st = {
        view: "focus",
        focusID: "",
        tab: "decision",
        confirm: null,
        detailsOpen: {},
        busy: {},
        loading: false,
        error: "",
      }
      states.set(sid, st)
    }
    return st
  }
  const toast = (
    desc: string,
    variant: "default" | "success" | "error" | "warning" = "default",
    actions?: ToastAction[],
  ): void => {
    try {
      // ToastVariant has no "warning"; normal arrivals use the default tone.
      const spec: ToastSpec = {
        title: "Attention",
        description: desc,
        variant: variant === "warning" ? "default" : variant,
      }
      if (actions && actions.length > 0) spec.actions = actions
      Toast.Show(spec)
    } catch {
      // host toast unavailable
    }
  }

  const readRouted = (): RouteInfo | undefined => {
    try {
      const s = Sessions.Routed()
      if (s) return { sessionID: s.id, directory: s.directory || undefined, server: s.serverId || undefined }
    } catch {
      // fall through
    }
    return undefined
  }
  const activeID = (): string | undefined =>
    activeRoute?.sessionID ?? readRouted()?.sessionID ?? lastKnownSession?.sessionID

  function noteSession(sessionID: string | undefined, directory?: string): void {
    if (!sessionID) return
    let server: string | undefined
    try {
      server = Servers.Current() ?? undefined
    } catch {
      // omit server
    }
    // Only inherit fallback fields from the SAME session (cached route or last known);
    // a new session must never be recorded with the previous session's directory/server,
    // and omitted arguments must not wipe a cached route for this session.
    const prev =
      routes.get(sessionID) ?? (lastKnownSession?.sessionID === sessionID ? lastKnownSession : undefined)
    lastKnownSession = {
      sessionID,
      directory: directory || prev?.directory,
      server: server ?? prev?.server,
    }
    routes.set(sessionID, lastKnownSession)
  }
  const routeFor = (sid: string): RouteInfo | undefined => {
    const known = routes.get(sid)
    if (known) return known
    if (sid === activeID()) {
      const r = activeRoute ?? readRouted()
      if (r) routes.set(sid, r)
      return r
    }
    return undefined
  }

  const serverFor = (sid: string): string | undefined =>
    snapshotServer.get(sid) ?? routeFor(sid)?.server

  async function rpcCall(method: string, input: any, sid: string): Promise<RpcOutcome> {
    const route = routeFor(sid)
    const opts: Record<string, any> = { timeout: 15 }
    if (route?.server) opts.server = route.server
    else {
      try {
        const cur = Servers.Current()
        if (cur) opts.server = cur
      } catch {
        // omit server
      }
    }
    if (route?.directory) opts.directory = route.directory
    let res: any
    try {
      res = await Server.RpcAsync("attention", method, input, opts)
    } catch (e) {
      return { ok: false, error: errorMessage(e) }
    }
    if (!res || res.ok !== true) {
      const err =
        (res && typeof res.error === "string" && res.error) ||
        (res && typeof res.text === "string" && res.text) ||
        "Request failed."
      return { ok: false, error: err }
    }
    const body = res.json
    let result: any = body
    if (body && typeof body === "object") {
      if ("output" in body) result = body.output
      else if (body.data && typeof body.data === "object" && "output" in body.data) result = body.data.output
    }
    return { ok: true, result, server: typeof opts.server === "string" ? opts.server : undefined }
  }

  const resultFailed = (r: RpcOutcome): string | undefined => {
    if (!r.ok) return r.error
    if (r.result && typeof r.result === "object" && r.result.ok === false) {
      return typeof r.result.error === "string" ? r.result.error : "failed"
    }
    return undefined
  }

  function clearDrafts(): void {
    customEditor.SetText("")
    chatEditor.SetText("")
    for (const st of states.values()) st.confirm = null
  }

  function setFocus(sid: string, itemID: string): void {
    const st = stateFor(sid)
    if (st.focusID === itemID) return
    st.focusID = itemID
    st.tab = "decision"
    st.confirm = null
    // Editors are shared UI: only the active session's focus change may wipe its drafts.
    // A background session's succession (applySnapshot refresh) must not touch them.
    if (sid === activeID()) {
      customEditor.SetText("")
      chatEditor.SetText("")
    }
  }

  const isCurrentTarget = (sid: string, itemID: string): boolean =>
    sid === activeID() && stateFor(sid).focusID === itemID

  function maybeAutoClose(reqSid: string, snap: SessionSnapshot): void {
    if (!optTrue("autoCloseWhenEmpty")) return
    const act = activeID()
    if (!act || (reqSid !== act && snap.sessionID !== act)) return
    if (activePause(snap, Date.now())) return
    let ps: string | undefined
    try {
      ps = Layout.PanelState("main", act)
    } catch {
      return
    }
    if (ps === "visible" || ps === "selected") {
      try {
        Layout.HidePanel("main", { sessionId: act })
      } catch {
        // ignore
      }
      try {
        Composer.Focus()
      } catch {
        // ignore
      }
    }
  }

  function applySnapshot(reqSid: string, snap: SessionSnapshot): void {
    const prev = snapshots.get(reqSid)
    snapshots.set(reqSid, snap)
    if (snap.sessionID !== reqSid) snapshots.set(snap.sessionID, snap)
    const st = stateFor(reqSid)
    const prevOpen = prev?.open ?? []
    const fid = st.focusID
    if (fid && prevOpen.some((i) => i.id === fid) && !snap.open.some((i) => i.id === fid)) {
      setFocus(reqSid, successor(prevOpen, fid, snap.open))
    } else if (!snap.open.some((i) => i.id === fid) && !snap.closed.some((i) => i.id === fid)) {
      setFocus(reqSid, snap.open[0]?.id ?? "")
    }
    if (prev && prev.open.length > 0 && snap.open.length === 0) maybeAutoClose(reqSid, snap)
  }

  const isWaiting = (snap: SessionSnapshot | undefined): boolean =>
    !!snap &&
    (snap.pendingClose !== null ||
      snap.chat.some((m) => m.kind === "you" && (m.status === "queued" || m.status === "thinking")))

  function refresh(sid: string): Promise<void> {
    if (!sid || disposed) return Promise.resolve()
    const existing = refreshPromise.get(sid)
    if (existing) {
      trailing.add(sid)
      return existing
    }
    const p = refreshLoop(sid)
    refreshPromise.set(sid, p)
    const done = (): void => {
      if (refreshPromise.get(sid) === p) refreshPromise.delete(sid)
    }
    void p.then(done, done)
    return p
  }

  async function refreshLoop(sid: string): Promise<void> {
    const st = stateFor(sid)
    if (!snapshots.has(sid) && !st.error) st.loading = true
    let again = true
    try {
    while (again && !disposed) {
      again = false
      trailing.delete(sid)
      const ver = (refreshVersion.get(sid) ?? 0) + 1
      refreshVersion.set(sid, ver)
      const r = await rpcCall("snapshot", { sessionID: sid }, sid)
      if (disposed || ver !== refreshVersion.get(sid)) {
        again = trailing.has(sid)
        continue
      }
      if (!r.ok) {
        if (!snapshots.has(sid)) st.error = r.error ?? "Could not load this session."
      } else {
        const snap = parseSnapshot(r.result)
        if (snap) {
          st.error = ""
          if (r.server) {
            snapshotServer.set(sid, r.server)
            snapshotServer.set(snap.sessionID, r.server)
          }
          applySnapshot(sid, snap)
        } else if (!snapshots.has(sid)) {
          st.error = "Could not load this session."
        }
      }
      if (trailing.has(sid)) again = true
    }
    } finally {
      st.loading = false
      syncTimers()
      fire()
    }
  }

  function tickLogic(): void {
    const act = activeID()
    if (!act) return
    const snap = snapshots.get(act)
    if (!snap?.pause) return
    const now = Date.now()
    if (snap.pause.until <= now) {
      const key = `${act}:${snap.pause.until}`
      if (!pauseExpiryDone.has(key)) {
        pauseExpiryDone.add(key)
        void refresh(act)
      }
    } else if (now - lastPausePoll >= 15000) {
      lastPausePoll = now
      void refresh(act)
    }
  }

  function syncTimers(): void {
    if (disposed) return
    const act = activeID()
    const snap = act ? snapshots.get(act) : undefined
    const waiting = isWaiting(snap)
    const paused = snap ? !!activePause(snap, Date.now()) : false
    if ((waiting || paused) && tickId === undefined) {
      tickId = setInterval(() => {
        nowMs = Date.now()
        tickLogic()
        fire()
      }, 1000)
      lastPausePoll = Date.now()
    } else if (!waiting && !paused && tickId !== undefined) {
      clearInterval(tickId)
      tickId = undefined
      lastPausePoll = 0
    }
    if (waiting && pollId === undefined) {
      pollId = setInterval(() => {
        const a = activeID()
        if (a) void refresh(a)
      }, 2500)
    } else if (!waiting && pollId !== undefined) {
      clearInterval(pollId)
      pollId = undefined
    }
  }

  async function runBusy(sid: string, itemID: string, fn: () => Promise<void>): Promise<void> {
    const st = stateFor(sid)
    if (st.busy[itemID]) return
    st.busy[itemID] = true
    fire()
    try {
      await fn()
    } finally {
      delete st.busy[itemID]
      fire()
    }
  }

  async function answerFlow(
    sid: string,
    item: QueueItem,
    answer: string,
    typed: boolean,
    force: boolean,
  ): Promise<void> {
    const st = stateFor(sid)
    const itemID = item.id
    if (
      !force &&
      !typed &&
      (isRiskyOption(answer) || item.reversible === false)
    ) {
      st.confirm = { itemID, answer, typed }
      fire()
      return
    }
    await runBusy(sid, itemID, async () => {
      const r = await rpcCall("answer", { sessionID: sid, itemID, answer, typed }, sid)
      const failed = resultFailed(r)
      if (failed !== undefined) {
        toast(typeof r.result?.error === "string" ? r.result.error : failed === "failed" ? "Answer failed." : failed, "error")
      } else {
        if (st.confirm?.itemID === itemID) st.confirm = null
        if (
          typed &&
          isCurrentTarget(sid, itemID) &&
          customEditor.Text().trim() === answer
        ) {
          customEditor.SetText("")
        }
        if (r.result?.silent === true) toast("Acknowledged silently.", "success")
      }
      void refresh(sid)
    })
  }

  async function simpleAction(
    sid: string,
    busyID: string,
    label: string,
    call: () => Promise<RpcOutcome>,
  ): Promise<boolean> {
    let succeeded = false
    await runBusy(sid, busyID, async () => {
      const r = await call()
      const failed = resultFailed(r)
      if (failed !== undefined) {
        toast(
          typeof r.result?.error === "string" ? r.result.error : failed === "failed" ? `${label} failed.` : failed,
          "error",
        )
      } else {
        succeeded = true
      }
      void refresh(sid)
    })
    return succeeded
  }

  async function sendChatFlow(
    sid: string,
    itemID: string,
    text: string,
    explainSimply: boolean,
  ): Promise<void> {
    const clean = text.trim()
    if (!clean) return
    stateFor(sid).tab = "discuss"
    fire()
    await runBusy(sid, itemID, async () => {
      const input: any = { sessionID: sid, itemID, text: clean }
      if (explainSimply) input.explainSimply = true
      const r = await rpcCall("sendChat", input, sid)
      const failed = resultFailed(r)
      if (failed !== undefined) {
        toast(
          typeof r.result?.error === "string" ? r.result.error : failed === "failed" ? "Send message failed." : failed,
          "error",
        )
      } else if (isCurrentTarget(sid, itemID) && chatEditor.Text().trim() === clean) {
        chatEditor.SetText("")
      }
      void refresh(sid)
    })
  }

  async function pauseFlow(sid: string, action: "pause" | "resume"): Promise<void> {
    await runBusy(sid, "__pause", async () => {
      const failMsg = action === "pause" ? "Pause failed." : "Resume failed."
      const r = await rpcCall("pause", { sessionID: sid, action }, sid)
      if (!r.ok) {
        toast(failMsg, "error")
      } else if (r.result?.ok === false) {
        toast(typeof r.result.message === "string" ? r.result.message : failMsg, "error")
      } else if (typeof r.result?.message === "string") {
        toast(r.result.message, "success")
      } else {
        toast(failMsg, "error")
      }
      void refresh(sid)
    })
  }

  async function batchAckFlow(sid: string): Promise<void> {
    await runBusy(sid, "__batch", async () => {
      const r = await rpcCall("batchAck", { sessionID: sid }, sid)
      if (!r.ok || !r.result || typeof r.result.acked !== "number") {
        toast("Batch acknowledgment failed.", "error")
      } else {
        const errors = Array.isArray(r.result.errors) ? r.result.errors : []
        if (errors.length > 0) toast(`Acknowledged ${r.result.acked}; ${errors.length} item(s) failed.`, "warning")
        else toast(`Acknowledged ${r.result.acked} safe FYI item(s).`, "success")
      }
      void refresh(sid)
    })
  }

  async function clearStaleFlow(sid: string): Promise<void> {
    await runBusy(sid, "__clearStale", async () => {
      const r = await rpcCall("clearStale", { sessionID: sid }, sid)
      if (!r.ok || !r.result || typeof r.result.cleared !== "number") {
        toast("Could not clear stale items.", "error")
      } else if (r.result.cleared > 0) {
        toast(`Cleared ${r.result.cleared} stale item(s).`, "success")
      } else {
        toast("No stale items to clear.", "success")
      }
      void refresh(sid)
    })
  }

  const currentItem = (sid: string, snap: SessionSnapshot | undefined): QueueItem | undefined => {
    if (!snap) return undefined
    const fid = stateFor(sid).focusID
    if (fid) {
      const direct = snap.open.find((i) => i.id === fid) ?? snap.closed.find((i) => i.id === fid)
      if (direct) return direct
    }
    return snap.open[0]
  }

  const submitCustom = (sid: string, item: QueueItem): void => {
    if (!item.allowCustom) return
    const text = customEditor.Text().trim()
    if (text) void answerFlow(sid, item, text, true, false)
  }
  const submitChat = (sid: string, item: QueueItem): void => {
    const text = chatEditor.Text().trim()
    if (text) void sendChatFlow(sid, item.id, text, false)
  }

  customEditor.Changed.Connect(() => fire())
  chatEditor.Changed.Connect(() => fire())
  customEditor.Submitted.Connect((text: string) => {
    const act = activeID()
    if (!act) return
    const item = currentItem(act, snapshots.get(act))
    if (item?.status === "open" && item.allowCustom) {
      const t = (text || customEditor.Text()).trim()
      if (t) void answerFlow(act, item, t, true, false)
    }
  })
  chatEditor.Submitted.Connect((text: string) => {
    const act = activeID()
    if (!act) return
    const item = currentItem(act, snapshots.get(act))
    if (item?.status === "open") {
      const t = (text || chatEditor.Text()).trim()
      if (t) void sendChatFlow(act, item.id, t, false)
    }
  })

  function onAttentionEvent(ev: ServerEvent): void {
    if (disposed) return
    let data = ev?.data
    if (data && typeof data === "object" && data.sessionID == null && data.data) data = data.data
    if (!data || typeof data !== "object") data = ev
    const parsed = parseChangedEvent(data)
    if (!parsed) return
    const act = activeID()
    const actSnap = act ? snapshots.get(act) : undefined
    const isActive = !!act && (parsed.sessionID === act || parsed.sessionID === actSnap?.sessionID)
    if (parsed.reason === "posted" && isActive && act) {
      const msg = parsed.title ?? "A new item needs your attention."
      const server = (typeof ev?.serverId === "string" ? ev.serverId : undefined) ?? serverFor(act)
      const openArrival = (): void => {
        if (disposed) return
        if (activeID() !== act) {
          try {
            Tabs.Open({ sessionId: act, server })
          } catch {
            // ignore
          }
        }
        if (parsed.itemID) setFocus(act, parsed.itemID)
        stateFor(act).view = "focus"
        try {
          Layout.OpenPanel("main", { sessionId: act })
        } catch {
          // ignore
        }
        const snap = snapshots.get(act)
        if (
          !snap ||
          (parsed.itemID &&
            !snap.open.some((i) => i.id === parsed.itemID) &&
            !snap.closed.some((i) => i.id === parsed.itemID))
        ) {
          void refresh(act)
        }
        fire()
      }
      toast(msg, parsed.urgency === "blocking" ? "error" : "warning", [
        { label: "Open", variant: "primary", run: openArrival },
      ])
      if (optTrue("notifyOnArrival")) {
        try {
          Notifications.Notify({
            title: "Attention",
            body: msg,
            sessionId: act,
            server,
            id: parsed.itemID
              ? `attention:${parsed.sessionID}:${parsed.itemID}`
              : `attention:${parsed.sessionID}`,
            onClick: openArrival,
          })
        } catch {
          // ignore
        }
      }
      if (optTrue("autoOpenPanel")) {
        try {
          Layout.OpenPanel("main", { sessionId: act, background: true })
        } catch {
          // ignore
        }
      }
    }
    if (act) void refresh(act)
    if (parsed.sessionID !== act && snapshots.has(parsed.sessionID)) void refresh(parsed.sessionID)
  }

  try {
    Server.OnEvent("rpc.attention.changed").Connect((e: ServerEvent) => onAttentionEvent(e))
  } catch {
    // events unavailable; fallback timers still refresh while waiting
  }
  try {
    Sessions.RoutedChanged.Connect((s: Session | undefined) => {
      if (s) {
        activeRoute = { sessionID: s.id, directory: s.directory || undefined, server: s.serverId || undefined }
        routes.set(s.id, activeRoute)
        void refresh(s.id)
      } else {
        activeRoute = undefined
        lastKnownSession = undefined
      }
      clearDrafts()
      syncTimers()
      fire()
    })
  } catch {
    // ignore
  }
  // Seed the active route once after subscribing to RoutedChanged (Routed() is
  // per-window and may be null at home / on a draft before its first message).
  if (!activeRoute) {
    const initial = readRouted()
    if (initial) {
      activeRoute = initial
      routes.set(initial.sessionID, initial)
      void refresh(initial.sessionID)
    }
  }
  try {
    Server.Connected.Connect(() => {
      const act = activeID()
      if (act) void refresh(act)
    })
  } catch {
    // ignore
  }
  ctx.Disposing.Connect(() => {
    disposed = true
    if (tickId !== undefined) clearInterval(tickId)
    if (pollId !== undefined) clearInterval(pollId)
    tickId = undefined
    pollId = undefined
  })

  // ---- view helpers ----
  const kindLabel = (kind: string): string => kind.toUpperCase()
  const urgencyColor = (u: string): SemanticToken =>
    u === "blocking" ? "status-danger" : u === "normal" ? "status-warning" : "text-muted"
  // Display-only soft break: insert a space every 28 code points inside long unspaced
  // tokens so they can wrap (no break-word prop exists; iterating by code point never
  // splits a surrogate pair). Never applied to strings sent over RPC or markdown.
  const softBreak = (str: string): string =>
    str.replace(/\S{28,}/g, (tok) => {
      let out = ""
      let count = 0
      for (let i = 0; i < tok.length; ) {
        const ch = String.fromCodePoint(tok.codePointAt(i) ?? 0)
        out += ch
        count += 1
        i += ch.length
        if (count % 28 === 0 && i < tok.length) out += " "
      }
      return out
    })
  const text = (s: string, color: SemanticToken = "text-base", weight?: FontWeight, size = 13): UiNode =>
    ui.text(softBreak(s), { size, weight, color, wrap: true, shrink: true, minW: 0 })
  const btn = (label: string, onPress: () => void, opts?: UiButtonProps): UiNode =>
    ui.button({ text: label, size: "small", variant: "neutral", ...opts, onPress })

  // Full-width clickable wrapping row for long labels (ui.button cannot wrap).
  // Optional fixed gutter ("[n] ★" / "[n] !" / "[a]") + growing/shrinking wrapping label.
  const cardRow = (
    key: string,
    gutter: string,
    label: string,
    onPress: () => void,
    opts?: { disabled?: boolean; fill?: SemanticToken; gutterColor?: SemanticToken; labelColor?: SemanticToken; labelWeight?: FontWeight },
  ): UiNode =>
    ui.row(
      {
        key,
        w: "full",
        fill: opts?.fill ?? "surface-1",
        hover: "surface-hover",
        press: "surface-press",
        radius: 8,
        px: 10,
        py: 8,
        gap: 8,
        align: "start",
        disabled: opts?.disabled,
        onPress,
        role: "button",
        focusable: true,
        label,
        cursor: "pointer",
        opacity: opts?.disabled ? 0.55 : undefined,
      },
      [
        ...(gutter
          ? [ui.text(gutter, { size: 13, color: opts?.gutterColor ?? "text-muted", w: 46, minW: 46, shrink: false })]
          : []),
        ui.text(softBreak(label), {
          size: 13,
          weight: opts?.labelWeight,
          color: opts?.labelColor ?? "text-base",
          wrap: true,
          grow: 1,
          minW: 0,
          shrink: true,
        }),
      ],
    )

  function moveFocus(sid: string, dir: -1 | 1): void {
    const snap = snapshots.get(sid)
    if (!snap || snap.open.length === 0) return
    const items = snap.open
    const cur = items.findIndex((i) => i.id === stateFor(sid).focusID)
    const nextIdx = cur < 0 ? 0 : (cur + dir + items.length) % items.length
    const next = items[nextIdx]
    if (next) {
      setFocus(sid, next.id)
      fire()
    }
  }

  function threadBusy(snap: SessionSnapshot, itemID: string): boolean {
    return threadFor(snap.chat, itemID).some(
      (m) => m.kind === "you" && (m.status === "queued" || m.status === "thinking"),
    )
  }

  function youStatus(m: Extract<ChatMessage, { kind: "you" }>, snap: SessionSnapshot): string {
    if (m.status === "queued") return "Queued"
    if (m.status === "thinking") {
      const elapsed = Math.max(0, Math.floor((nowMs - (m.since ?? m.at)) / 1000))
      return `Thinking · ${elapsed}s · ${snap.liveActivity[m.id] ?? "working"}`
    }
    if (m.status === "failed") return `Failed: ${m.reason ?? "Unknown error"}`
    return "Answered"
  }

  function threadNode(sid: string, snap: SessionSnapshot, m: ChatMessage): UiNode {
    const st = stateFor(sid)
    const busyChat = !!st.busy[m.itemID]
    if (m.kind === "you") {
      const nodes: UiNode[] = [
        ui.row({ gap: 8, align: "center", wrap: true }, [
          text("You", "status-success", "bold"),
          text(youStatus(m, snap), m.status === "failed" ? "status-danger" : "text-muted"),
          ...(m.status === "queued" || m.status === "thinking"
            ? [
                btn(
                  "Cancel",
                  () => {
                    const itemID = m.itemID
                    const messageID = m.id
                    void simpleAction(sid, itemID, "Cancel reply", () =>
                      rpcCall("cancelChat", { sessionID: sid, itemID, messageID }, sid),
                    )
                  },
                  { variant: "ghost", disabled: busyChat },
                ),
              ]
            : []),
          ...(m.status === "failed"
            ? [
                btn(
                  "Retry",
                  () => {
                    const itemID = m.itemID
                    const messageID = m.id
                    void simpleAction(sid, itemID, "Retry", () => rpcCall("retryChat", { sessionID: sid, messageID }, sid))
                  },
                  { variant: "ghost", disabled: busyChat },
                ),
                btn(
                  "Delete",
                  () => {
                    const itemID = m.itemID
                    const messageID = m.id
                    void simpleAction(sid, itemID, "Cancel reply", () =>
                      rpcCall("cancelChat", { sessionID: sid, itemID, messageID }, sid),
                    )
                  },
                  { variant: "ghost", disabled: busyChat },
                ),
              ]
            : []),
        ]),
        text(m.text),
      ]
      return ui.col({ key: m.id, w: "full", fill: "surface-1", radius: 8, px: 10, py: 6, gap: 4 }, nodes)
    }
    if (m.kind === "assistant") {
      const head =
        "Discuss" +
        (m.model ? ` · ${m.model}` : "") +
        (typeof m.seconds === "number" ? ` · ${m.seconds.toFixed(1)}s` : "")
      const nodes: UiNode[] = [text(head, "text-interactive", "bold")]
      if (m.checked && m.checked.length > 0) nodes.push(text(`Checked: ${m.checked.join(" · ")}`, "text-muted", undefined, 12))
      nodes.push(ui.markdown({ source: m.text, w: "full", minW: 0, shrink: true }))
      return ui.col({ key: m.id, w: "full", fill: "surface-1", radius: 8, px: 10, py: 6, gap: 4 }, nodes)
    }
    const head = `Sent to session · ${
      m.silent ? "silent acknowledgment" : `${m.count} chat message${m.count === 1 ? "" : "s"}`
    }`
    return ui.col({ key: m.id, w: "full", fill: "surface-1", radius: 8, px: 10, py: 6, gap: 4 }, [
      text(head, "status-success", "bold"),
      text(m.text, "text-muted"),
    ])
  }

  function decisionNodes(sid: string, snap: SessionSnapshot, item: QueueItem): UiNode[] {
    const st = stateFor(sid)
    const isOpen = item.status === "open"
    const busyItem = !!st.busy[item.id]
    const nodes: UiNode[] = []
    if (item.plainSummary.trim() !== "" && item.plainSummary.trim() !== item.title.trim()) {
      nodes.push(text(item.plainSummary, "text-muted"))
    }
    if (item.impact) {
      nodes.push(
        ui.rich(
          [
            { text: "Impact: ", color: "status-warning" },
            { text: softBreak(item.impact), color: "text-muted" },
          ],
          { size: 13, wrap: true },
        ),
      )
    }
    if (item.defaultAction) nodes.push(text(`While waiting: ${item.defaultAction}`, "text-faint"))
    if (item.reversible === false) {
      nodes.push(text("Irreversible · Confirm carefully before choosing.", "status-danger"))
    }
    if (!isOpen) {
      nodes.push(
        text(
          `Closed: ${item.answer ?? item.withdrawnReason ?? "No answer"}${item.silentAck ? " (silent)" : ""}`,
          "status-success",
        ),
      )
    }
    if (isOpen) {
      const confirm = st.confirm?.itemID === item.id ? st.confirm : null
      if (confirm) {
        const cNodes: UiNode[] = [
          text("Confirm action", "status-danger", "bold"),
          text(`Choice: ${confirm.answer}`),
        ]
        if (item.impact) cNodes.push(ui.rich([{ text: "Impact: ", color: "status-warning" }, { text: softBreak(item.impact), color: "text-muted" }], { size: 13, wrap: true }))
        cNodes.push(
          ui.row({ gap: 8, align: "center", wrap: true, w: "full" }, [
            btn(
              "Confirm",
              () => {
                const ans = confirm.answer
                const typedFlag = confirm.typed
                void answerFlow(sid, item, ans, typedFlag, true)
              },
              { variant: "danger", disabled: busyItem },
            ),
            btn(
              "Cancel",
              () => {
                st.confirm = null
                fire()
              },
              { variant: "ghost" },
            ),
          ]),
        )
        nodes.push(ui.col({ key: "confirm", w: "full", fill: "status-danger-bg", radius: 8, px: 10, py: 8, gap: 6 }, cNodes))
      } else {
        if (item.kind === "ack") {
          const ackAnswer = item.options[0] ?? "Acknowledge"
          const ackLabel = displayOptionLabel(ackAnswer, item.recommended === 0)
          nodes.push(
            cardRow("ack", "[a]", `${ackLabel} (silent)`, () => void answerFlow(sid, item, ackAnswer, false, false), {
              disabled: busyItem,
              fill: "accent-subtle",
              gutterColor: "accent",
              labelWeight: "semibold",
            }),
          )
        }
        item.options.forEach((option, idx) => {
          const recommended = item.recommended === idx
          if (
            item.kind === "ack" &&
            idx === 0 &&
            displayOptionLabel(option, recommended).trim().toLowerCase() === "acknowledge"
          ) {
            return
          }
          const risky = isRiskyOption(option)
          nodes.push(
            cardRow(
              `opt-${idx}`,
              `[${idx + 1}]${recommended ? " ★" : risky ? " !" : ""}`,
              displayOptionLabel(option, recommended),
              () => void answerFlow(sid, item, option, false, false),
              {
                disabled: busyItem,
                fill: recommended ? "accent-subtle" : undefined,
                gutterColor: recommended ? "accent" : risky ? "status-warning" : "text-muted",
                labelColor: risky && !recommended ? "status-warning" : "text-base",
                labelWeight: recommended ? "semibold" : undefined,
              },
            ),
          )
        })
        if (item.allowCustom) {
          nodes.push(text(item.kind === "ack" ? "Add comment / override" : "Type another answer", "text-muted", undefined, 12))
          nodes.push(
            ui.row({ key: "custom-row", gap: 8, align: "center", w: "full" }, [
              ui.field({
                key: "custom-field",
                editor: customEditor,
                placeholder: "Type your decision or comment",
                grow: 1,
                minW: 0,
              }),
              btn("Send", () => submitCustom(sid, item), {
                key: "custom-send",
                variant: "submit",
                shrink: false,
                disabled: customEditor.Text().trim() === "" || busyItem,
              }),
            ]),
          )
        }
      }
    }
    if (item.details.trim() !== "") {
      nodes.push(
        ui.collapsible(
          {
            key: "details",
            title: "Details",
            open: !!st.detailsOpen[item.id],
            onToggle: (e: UiEvent) => {
              st.detailsOpen[item.id] = (e as UiEvent & { open?: boolean })?.open === true
              fire()
            },
          },
          [ui.markdown({ source: item.details, w: "full", minW: 0, shrink: true })],
        ),
      )
    }
    return nodes
  }

  function composerNode(sid: string, item: QueueItem): UiNode {
    const st = stateFor(sid)
    return ui.row({ key: "chat-composer", gap: 8, align: "center", w: "full" }, [
      ui.field({
        key: "chat-field",
        editor: chatEditor,
        placeholder: "Ask, refine, or add context…",
        grow: 1,
        minW: 0,
      }),
      btn("Send", () => submitChat(sid, item), {
        key: "chat-send",
        variant: "submit",
        shrink: false,
        disabled: chatEditor.Text().trim() === "" || !!st.busy[item.id],
      }),
    ])
  }

  function discussNodes(sid: string, snap: SessionSnapshot, item: QueueItem): UiNode {
    const st = stateFor(sid)
    const isOpen = item.status === "open"
    const thread = threadFor(snap.chat, item.id)
    const inner: UiNode[] = []
    if (thread.length === 0 && isOpen) {
      inner.push(text("Read-only · separate from main chat", "text-faint", undefined, 12))
      const busyReply = threadBusy(snap, item.id)
      inner.push(
        ui.row({ gap: 6, wrap: true, w: "full" }, [
          ...STARTER_PROMPTS.map((starter, idx) =>
            btn(
              starter,
              () => {
                if (idx === 0) {
                  if (busyReply) return
                  void sendChatFlow(sid, item.id, starter, true)
                } else {
                  void sendChatFlow(sid, item.id, starter, false)
                }
              },
              { key: `starter-${idx}`, variant: idx === 0 ? "primary" : "neutral", disabled: !!st.busy[item.id] },
            ),
          ),
        ]),
      )
    }
    for (const m of thread) inner.push(threadNode(sid, snap, m))
    const scrollCol = ui.col({ key: "discuss-scroll", w: "full", grow: 1, minW: 0, minH: 0, scrollY: true, stickBottom: true, px: 2, py: 4, gap: 8 }, inner)
    if (!isOpen) return scrollCol
    return ui.col({ key: "discuss-wrap", w: "full", grow: 1, minH: 0, gap: 8 }, [scrollCol, composerNode(sid, item)])
  }

  function focusBody(sid: string, snap: SessionSnapshot): UiNode {
    const st = stateFor(sid)
    const item = currentItem(sid, snap)
    if (!item) {
      const nodes: UiNode[] = [text("You're all caught up", "status-success", "bold"), text("No open items waiting on you in this session.", "text-muted")]
      if (snap.closed.length > 0) {
        nodes.push(
          btn(`View ${snap.closed.length} closed item(s)`, () => {
            stateFor(sid).view = "inbox"
            fire()
          }, { variant: "ghost", w: "full" }),
        )
      }
      const others = snap.otherSessions.filter((o) => o.openCount > 0)
      for (const other of others.slice(0, 5)) {
        const osid = other.sessionID
        nodes.push(
          cardRow(
            `empty-other-${osid}`,
            "",
            `→ ${other.title} (${other.openCount} open${other.blockingCount > 0 ? `, ${other.blockingCount} blocking` : ""})`,
            () => {
              try {
                Tabs.Open({ sessionId: osid, server: serverFor(sid) })
              } catch {
                // ignore
              }
            },
          ),
        )
      }
      if (others.length > 5) {
        nodes.push(
          btn(
            `View all ${others.length} in Inbox`,
            () => {
              stateFor(sid).view = "inbox"
              fire()
            },
            { variant: "ghost", w: "full" },
          ),
        )
      }
      const stale = snap.staleOtherCount ?? 0
      if (stale > 0) {
        nodes.push(btn(`Clear ${stale} stale`, () => void clearStaleFlow(sid), { variant: "ghost", w: "full" }))
      }
      return ui.col({ key: "empty", w: "full", grow: 1, minH: 0, px: 4, py: 16, gap: 8 }, nodes)
    }
    const isOpen = item.status === "open"
    const busyItem = !!st.busy[item.id]
    const thread = threadFor(snap.chat, item.id)
    const discussLabel = `Discuss${thread.length > 0 ? ` (${thread.length})` : ""}${threadBusy(snap, item.id) ? " · …" : ""}`
    const tagParts: UiRichSegment[] = [
      { text: item.urgency.toUpperCase(), color: urgencyColor(item.urgency), bold: true },
      { text: ` · ${kindLabel(item.kind)}`, color: "text-muted" },
    ]
    if (item.autoCaptured) tagParts.push({ text: " · auto", color: "text-faint" })
    if (item.originAgent) tagParts.push({ text: ` [subagent: ${softBreak(item.originAgent)}]`, color: "text-muted" })
    if (item.snoozedAt !== undefined && isOpen) tagParts.push({ text: " [snoozed]", color: "text-muted" })

    const actionNodes: UiNode[] = []
    if (isOpen) {
      const itemID = item.id
      const prevOpen = snap.open.slice()
      actionNodes.push(
        btn(
          "Snooze",
          () =>
            void (async () => {
              const ok = await simpleAction(sid, itemID, "Snooze", () => rpcCall("snooze", { sessionID: sid, itemID }, sid))
              if (ok) {
                const nowSnap = snapshots.get(sid)
                if (nowSnap) {
                  const remaining = nowSnap.open.filter((i) => i.id !== itemID)
                  if (remaining.length > 0) setFocus(sid, successor(prevOpen, itemID, remaining))
                }
              }
            })(),
          { variant: "ghost", disabled: busyItem },
        ),
      )
      actionNodes.push(
        btn("Dismiss", () => void simpleAction(sid, itemID, "Dismiss", () => rpcCall("dismiss", { sessionID: sid, itemID }, sid)), {
          variant: "ghost",
          disabled: busyItem,
        }),
      )
    } else {
      actionNodes.push(
        btn(
          "← Back",
          () => {
            setFocus(sid, snap.open[0]?.id ?? "")
            fire()
          },
          { variant: "ghost" },
        ),
      )
    }

    const pending =
      snap.pendingClose && snap.pendingClose.itemID === item.id ? snap.pendingClose : undefined
    const pendingSecs = pending ? Math.max(0, Math.ceil((pending.dueAt - nowMs) / 1000)) : 0

    const tabBody: UiNode =
      st.tab === "discuss"
        ? discussNodes(sid, snap, item)
        : ui.col({ key: "decision-scroll", w: "full", grow: 1, minW: 0, minH: 0, scrollY: true, px: 2, py: 4 }, [
            ui.col({ w: "full", gap: 8 }, decisionNodes(sid, snap, item)),
          ])

    return ui.col({ key: "focus", w: "full", grow: 1, minH: 0, gap: 6 }, [
      ui.rich(tagParts, { size: 12, wrap: true, shrink: true, minW: 0 }),
      text(item.title, "text-base", "bold", 14),
      ui.row({ gap: 8, align: "center", w: "full", wrap: true }, [
        ui.segmented({
          key: "tabs",
          shrink: true,
          minW: 0,
          items: [
            { id: "decision", label: "Decision" },
            { id: "discuss", label: discussLabel },
          ],
          value: st.tab,
          showLabels: true,
          grow: 1,
          onChange: (e: UiEvent) => {
            stateFor(sid).tab = e?.value === "discuss" ? "discuss" : "decision"
            fire()
          },
        }),
        ...actionNodes,
      ]),
      ...(pending
        ? [
            ui.row({ key: "pending-close", gap: 8, align: "center", w: "full", wrap: true }, [
              ui.text(softBreak(`Closing: ${pending.decision} · ${pendingSecs}s`), {
                size: 13,
                color: "status-warning",
                wrap: true,
                grow: 1,
                minW: 0,
                shrink: true,
              }),
              btn("Undo", () => void simpleAction(sid, "__undo", "Undo close", () => rpcCall("undoClose", { sessionID: sid }, sid)), {
                variant: "ghost",
                disabled: !!st.busy["__undo"],
              }),
            ]),
          ]
        : []),
      tabBody,
      // Ask composer pinned at the bottom on both tabs (open items); sending switches to Discuss.
      ...(isOpen && st.tab === "decision" ? [composerNode(sid, item)] : []),
    ])
  }

  function inboxBody(sid: string, snap: SessionSnapshot): UiNode {
    const st = stateFor(sid)
    const nodes: UiNode[] = []
    const safeCount = snap.open.filter((i) => i.kind === "ack" && i.reversible !== false).length
    if (safeCount > 0) {
      nodes.push(
        btn(`Acknowledge all safe (${safeCount})`, () => void batchAckFlow(sid), {
          key: "batch-ack",
          variant: "primary",
          w: "full",
          disabled: !!st.busy["__batch"],
        }),
      )
    }
    if (snap.open.length === 0) {
      nodes.push(text("No open items in this session.", "text-muted"))
    } else {
      for (const urg of URGENCY_ORDER) {
        const group = snap.open.filter((i) => i.urgency === urg)
        if (group.length === 0) continue
        nodes.push(text(urg.toUpperCase(), urgencyColor(urg), "bold", 12))
        for (const item of group) {
          const thread = threadFor(snap.chat, item.id)
          const chatCount = thread.length
          const replying = thread.some((m) => m.kind === "you" && (m.status === "queued" || m.status === "thinking"))
          const label = `${kindLabel(item.kind)} · ${item.title}${item.snoozedAt !== undefined ? " [snoozed]" : ""}${chatCount > 0 ? ` · ${chatCount} chat` : ""}${replying ? " · replying…" : ""}`
          const itemID = item.id
          nodes.push(
            cardRow(
              `inbox-${item.id}`,
              "",
              label,
              () => {
                setFocus(sid, itemID)
                stateFor(sid).view = "focus"
                fire()
              },
            ),
          )
        }
      }
    }
    const others = snap.otherSessions.filter((o) => o.openCount > 0)
    if (others.length > 0) {
      nodes.push(text("Other sessions", "text-muted", "bold", 12))
      for (const other of others) {
        const osid = other.sessionID
        nodes.push(
          cardRow(
            `other-${other.sessionID}`,
            "",
            `${other.title} · ${other.openCount} open${other.blockingCount > 0 ? ` · ${other.blockingCount} blocking` : ""}`,
            () => {
              try {
                Tabs.Open({ sessionId: osid, server: serverFor(sid) })
              } catch {
                // ignore
              }
            },
          ),
        )
      }
    }
    const stale = snap.staleOtherCount ?? 0
    if (stale > 0) {
      nodes.push(btn(`Clear ${stale} stale`, () => void clearStaleFlow(sid), { key: "clear-stale", variant: "ghost", w: "full" }))
    }
    if (snap.closed.length > 0) {
      nodes.push(text("Closed in this session", "text-muted", "bold", 12))
      for (const item of snap.closed) {
        const itemID = item.id
        nodes.push(
          cardRow(
            `closed-${item.id}`,
            "",
            `✓ ${kindLabel(item.kind)} · ${item.title} → ${item.answer ?? item.withdrawnReason ?? "No answer"}`,
            () => {
              setFocus(sid, itemID)
              stateFor(sid).view = "focus"
              fire()
            },
          ),
        )
      }
    }
    return ui.col({ key: "inbox", w: "full", grow: 1, minW: 0, minH: 0, scrollY: true, px: 2, py: 4 }, [
      ui.col({ w: "full", gap: 8 }, nodes),
    ])
  }

  function renderPanel(_view: View, props: PanelProps): UiNode {
    changed.Version()
    const sid = props.sessionId
    noteSession(sid, props.directory)
    if (!sid) {
      return ui.col({ w: "full", px: 12, py: 10 }, [text("Open a session to view its attention queue.", "text-muted")])
    }
    const st = stateFor(sid)
    const snap = snapshots.get(sid)
    if (!snap) {
      if (st.error) {
        return ui.col({ w: "full", px: 12, py: 10, gap: 8 }, [
          text("Could not load this session.", "status-danger"),
          btn(
            "Try again",
            () => {
              st.error = ""
              st.loading = false
              void refresh(sid)
              fire()
            },
            { variant: "primary" },
          ),
        ])
      }
      if (!st.loading) void refresh(sid)
      return ui.col({ w: "full", px: 12, py: 10, gap: 8 }, [
        text("Attention", "text-base", "bold", 14),
        text("Loading Attention…", "text-muted"),
      ])
    }
    const openCount = snap.open.length
    const blockingCount = snap.open.filter((i) => i.urgency === "blocking").length
    const headerParts: UiRichSegment[] = [{ text: "Attention", bold: true, color: "text-strong" }]
    headerParts.push({ text: ` · ${openCount} open`, color: "text-muted" })
    if (blockingCount > 0) headerParts.push({ text: ` · ${blockingCount} blocking`, color: "status-danger" })
    const headerRow: UiNode[] = [ui.rich(headerParts, { size: 13, wrap: true, shrink: true, minW: 0 })]
    if (st.view === "focus" && openCount > 1) {
      const idx = focusIndex(snap.open, st.focusID)
      headerRow.push(ui.spacer({ grow: 1 }))
      headerRow.push(
        btn("◂", () => moveFocus(sid, -1), { key: "pager-prev", variant: "ghost" }),
        text(`${idx + 1}/${openCount}`, "text-muted"),
        btn("▸", () => moveFocus(sid, 1), { key: "pager-next", variant: "ghost" }),
      )
    }
    const pause = activePause(snap, nowMs)
    const body: UiNode[] = [
      ui.row({ key: "header", gap: 8, align: "center", w: "full", wrap: true }, headerRow),
      ui.segmented({
        key: "view-switch",
        shrink: true,
        minW: 0,
        items: [
          { id: "focus", label: "Focus" },
          { id: "inbox", label: "Inbox" },
        ],
        value: st.view,
        showLabels: true,
        w: "full",
        onChange: (e: UiEvent) => {
          stateFor(sid).view = e?.value === "inbox" ? "inbox" : "focus"
          fire()
        },
      }),
    ]
    if (pause) {
      const mins = Math.max(0, Math.ceil((pause.until - nowMs) / 60000))
      const pauseNodes: UiNode[] = [text(`⏸ Paused · ${mins}m left`, "status-warning", "bold")]
      if (pause.reason) pauseNodes.push(text(pause.reason, "text-muted"))
      pauseNodes.push(ui.spacer({ grow: 1 }))
      pauseNodes.push(btn("Resume", () => void pauseFlow(sid, "resume"), { variant: "primary" }))
      body.push(
        ui.row({ key: "pause-banner", w: "full", fill: "status-warning-bg", radius: 8, px: 10, py: 6, gap: 8, align: "center", wrap: true }, pauseNodes),
      )
    }
    body.push(st.view === "inbox" ? inboxBody(sid, snap) : focusBody(sid, snap))
    return ui.col({ key: "panel-root", w: "full", h: "full", px: 12, py: 10, gap: 8 }, body)
  }

  ctx.AddPanel({
    id: "main",
    title: "Attention",
    icon: "notifications",
    width: 440,
    onFocus: (props: PanelProps) => {
      if (props.sessionId) void refresh(props.sessionId)
    },
    render: (view: View, props: PanelProps) => renderPanel(view, props),
  })

  ctx.AddComposerPill({
    id: "attention",
    show: (props: ComposerPillProps) => {
      changed.Version()
      const sid = props.sessionId
      noteSession(sid, props.directory)
      if (!sid) return null
      const snap = snapshots.get(sid)
      if (!snap) return null
      const sessionOnly = pillSessionOnly()
      const others = sessionOnly ? [] : snap.otherSessions.filter((o) => o.openCount > 0)
      const otherOpen = others.reduce((n, o) => n + o.openCount, 0)
      const total = snap.open.length + otherOpen
      const pause = activePause(snap, Date.now())
      if (total === 0 && !(sessionOnly && pause)) return null
      const blocking =
        snap.open.filter((i) => i.urgency === "blocking").length +
        others.reduce((n, o) => n + o.blockingCount, 0)
      const label = pause
        ? `Attention paused (${Math.max(0, Math.ceil((pause.until - Date.now()) / 60000))}m)`
        : total === 1
          ? "1 item needs attention"
          : `${total} items need attention`
      const tone = !pause && blocking > 0 ? "danger" : "warning"
      const rows: ComposerPillRow[] = []
      for (const item of snap.open) {
        const itemID = item.id
        rows.push({
          id: item.id,
          label: item.title,
          detail: `${kindLabel(item.kind)} · ${item.urgency}`,
          tone: item.urgency === "blocking" ? "danger" : item.urgency === "normal" ? "warning" : undefined,
          run: () => {
            setFocus(sid, itemID)
            stateFor(sid).view = "focus"
            try {
              Layout.OpenPanel("main", { sessionId: sid })
            } catch {
              // ignore
            }
            fire()
          },
        })
      }
      for (const other of others) {
        const osid = other.sessionID
        rows.push({
          id: other.sessionID,
          label: other.title,
          detail: `${other.openCount} open`,
          run: () => {
            try {
              Tabs.Open({ sessionId: osid, server: serverFor(sid) })
            } catch {
              // ignore
            }
          },
        })
      }
      const view: ComposerPillView = { label, icon: "notifications", tone }
      if (rows.length > 0) view.rows = rows
      return view
    },
    run: (props: ComposerPillProps) => {
      const sid = props.sessionId
      noteSession(sid, props.directory)
      if (!sid) return
      const snap = snapshots.get(sid)
      const own = snap?.open.length ?? 0
      const otherOpen = pillSessionOnly()
        ? 0
        : snap
          ? snap.otherSessions.reduce((n, o) => n + o.openCount, 0)
          : 0
      stateFor(sid).view = own === 0 && otherOpen > 0 ? "inbox" : "focus"
      try {
        Layout.OpenPanel("main", { sessionId: sid })
      } catch {
        // ignore
      }
      fire()
    },
  })

  const commandSession = (): string | undefined => activeID() ?? readRouted()?.sessionID
  ctx.AddCommand({
    id: "toggle",
    title: "Toggle Attention panel",
    bind: "mod+alt+a",
    slash: { name: "attention" },
    section: "session",
    run: () => {
      // Only the routed/active route may name a session here; the pill/render
      // fallback (lastKnownSession) must never be passed to TogglePanel.
      const sid = activeRoute?.sessionID ?? readRouted()?.sessionID
      let before: string | undefined
      try {
        before = Layout.PanelState("main")
      } catch {
        // unknown state
      }
      try {
        Layout.TogglePanel("main", sid ? { sessionId: sid } : undefined)
      } catch {
        // ignore
      }
      if (!sid && before !== "selected" && before !== "visible") {
        let after: string | undefined
        try {
          after = Layout.PanelState("main")
        } catch {
          // unknown state
        }
        if (after === undefined || after === "closed") {
          toast("Send a first message in this session, then open Attention.", "warning")
        }
      }
    },
  })
  ctx.AddCommand({
    id: "pause",
    title: "Pause Attention (30m)",
    slash: { name: "attention-pause" },
    section: "session",
    run: () => {
      // Pause is global server-side; "global" is safe when no session is known
      // (resolveRootSession falls back to the input id; persisted pause has no sessionID).
      void pauseFlow(commandSession() ?? "global", "pause")
    },
  })
  ctx.AddCommand({
    id: "resume",
    title: "Resume Attention",
    slash: { name: "attention-resume" },
    section: "session",
    run: () => {
      void pauseFlow(commandSession() ?? "global", "resume")
    },
  })
  ctx.AddMenuItem({
    menu: "session.panel",
    id: "open",
    title: "Attention",
    icon: "notifications",
    run: (sid?: string) => {
      try {
        Layout.OpenPanel("main", { sessionId: sid ?? commandSession() })
      } catch {
        // ignore
      }
    },
  })

}

module.exports = plugin.defineWindow(setup)
