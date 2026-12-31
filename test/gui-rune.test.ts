// Harness for the Rune GUI bundle (gui/init.js). Loads and EXECUTES the real
// built bundle against a faithful mock host; never imports src/gui.
// Mock shapes follow tmp/rune-api.md (contract 1.23) + tmp/repo-map.md §2/§4.
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")
const GUI_DIR = join(ROOT, "gui")
const INIT_JS = join(GUI_DIR, "init.js")
const SESS = "sess-1"
const OTHER = "sess-2"

// ---------- generic mock primitives ----------

class Sig {
  handlers = new Set<(a: any) => any>()
  private ver = 0
  Connect(fn: (a: any) => any) {
    this.handlers.add(fn)
    const self = this
    return {
      get Connected() { return self.handlers.has(fn) },
      Disconnect() { self.handlers.delete(fn) },
    }
  }
  Fire(...args: any[]) {
    this.ver++
    for (const fn of [...this.handlers]) fn(args.length > 1 ? args : args[0])
  }
  Version() { return this.ver }
  Wait() { return Promise.resolve() as any }
}

class Editor {
  text: string
  ver = 0
  Changed = new Sig()
  Submitted = new Sig()
  FocusChanged = new Sig()
  KeyPressed = new Sig()
  focused = false
  constructor(initial = "") { this.text = String(initial ?? "") }
  Text() { return this.text }
  SetText(t: string) { this.text = String(t ?? ""); this.ver++; this.Changed.Fire(this.text) }
  Version() { return this.ver }
  Focus() { this.focused = true; this.FocusChanged.Fire(true) }
  Blur() { this.focused = false; this.FocusChanged.Fire(false) }
  Focused() { return this.focused }
  SelectAll() {}
  Insert(t: string) { this.SetText(this.text + String(t)) }
  Undo() {}
  Redo() {}
  Selection() { return { start: 0, stop: 0 } }
  SetSelection() {}
  SelectionUtf16() { return { start: 0, stop: 0 } }
  SetSelectionUtf16() { return true }
}

class FakeTimers {
  nowMs = 0
  nextId = 1
  timers = new Map<number, { cb: () => void; due: number; every: number; args: any[] }>()
  setTimeout = (cb: any, ms = 0, ...args: any[]) => this.add(cb, ms, 0, args)
  setInterval = (cb: any, ms = 0, ...args: any[]) => this.add(cb, Math.max(1, ms), Math.max(1, ms), args)
  clearTimeout = (id: any) => { this.timers.delete(id) }
  clearInterval = (id: any) => { this.timers.delete(id) }
  add(cb: any, ms: number, every: number, args: any[]) {
    const id = this.nextId++
    this.timers.set(id, { cb: () => cb(...args), due: this.nowMs + Math.max(0, ms), every, args })
    return id
  }
  get pendingCount() { return this.timers.size }
  async advance(ms: number) {
    const end = this.nowMs + ms
    for (;;) {
      let bestId = -1
      let bestDue = Infinity
      for (const [id, t] of this.timers) if (t.due <= end && t.due < bestDue) { bestDue = t.due; bestId = id }
      if (bestId < 0) break
      const t = this.timers.get(bestId)!
      this.nowMs = t.due
      if (t.every > 0) t.due += t.every
      else this.timers.delete(bestId)
      try { t.cb() } catch { /* host logs handler errors; keep driving */ }
      await flushMicro()
    }
    this.nowMs = end
    await flushMicro()
  }
}

async function flushMicro() {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

// ---------- ui.* node factory ----------

type Node = { __node: true; type: string; props: any; children: any[]; content?: any }

function flattenInto(out: any[], items: any[]) {
  for (const it of items) {
    if (Array.isArray(it)) flattenInto(out, it)
    else if (it === null || it === undefined || it === false) continue
    else out.push(it)
  }
}

function makeNode(type: string, args: any[]): any {
  const rec = (v: any) => v && typeof v === "object" && !Array.isArray(v) && !v.__node
  if (type === "each") {
    const [items, , , build] = args
    const kids: any[] = []
    if (Array.isArray(items) && typeof build === "function")
      items.forEach((it: any, i: number) => { const n = build(it, i); if (Array.isArray(n)) flattenInto(kids, n); else if (n != null) kids.push(n) })
    return { __node: true, type, props: {}, children: kids }
  }
  if (type === "virtualList") {
    const props = rec(args[0]) ? args[0] : {}
    const kids: any[] = []
    const count = typeof props.count === "number" ? props.count : 0
    if (typeof props.renderRow === "function")
      for (let i = 0; i < count; i++) { const n = props.renderRow(i); if (n != null) kids.push(n) }
    return { __node: true, type, props, children: kids }
  }
  if (type === "text" || type === "shimmer") {
    let content = args[0]
    const props = rec(args[1]) ? args[1] : {}
    if (typeof content === "string" && args.length > 2)
      content = content.replace(/\{(\d+)\}/g, (_m: string, d: string) => String(args[1 + Number(d)] ?? ""))
    return { __node: true, type, props, children: [], content }
  }
  if (type === "h") {
    const props = rec(args[1]) ? args[1] : {}
    const kids: any[] = []; flattenInto(kids, args.slice(2))
    return { __node: true, type: typeof args[0] === "string" ? args[0] : (args[0]?.__type ?? "h"), props, children: kids }
  }
  const props = rec(args[0]) ? args[0] : {}
  const kids: any[] = []
  flattenInto(kids, args.slice(type === "settingsRow" || type === "tooltip" ? 1 : 1))
  const node: Node = { __node: true, type, props, children: kids }
  if (type === "rich") node.content = args[0]
  return node
}

const uiCache = new Map<string, any>()
const ui: any = new Proxy({}, {
  get(_t, k) {
    if (typeof k !== "string") return undefined
    if (k === "Fragment") return "__fragment__"
    if (!uiCache.has(k)) uiCache.set(k, (...args: any[]) => makeNode(k, args))
    return uiCache.get(k)
  },
})

function collectTexts(node: any, out: string[] = []): string[] {
  if (node === null || node === undefined || typeof node === "boolean") return out
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const c of node) collectTexts(c, out); return out }
  if (!node.__node) return out
  const p = node.props ?? {}
  switch (node.type) {
    case "text": case "shimmer": if (node.content != null) out.push(String(node.content)); break
    case "rich": {
      const items = Array.isArray(node.content) ? node.content : [node.content]
      for (const seg of items) {
        if (typeof seg === "string" || typeof seg === "number") out.push(String(seg))
        else if (seg && typeof seg === "object" && seg.text != null) out.push(String(seg.text))
      }
      break
    }
    case "markdown": if (typeof p.source === "string") out.push(p.source); break
    case "code": if (typeof p.content === "string") out.push(p.content); break
    case "field": if (typeof p.placeholder === "string") out.push(p.placeholder); break
    case "segmented":
      for (const it of p.items ?? []) if (it && typeof it.label === "string") out.push(it.label)
      break
    case "tabs":
      for (const it of p.items ?? []) if (it && typeof it.label === "string") out.push(it.label)
      break
    case "select":
      if (typeof p.placeholder === "string") out.push(p.placeholder)
      for (const o of p.options ?? []) if (o && typeof o.label === "string") out.push(o.label)
      break
    case "collapsible": if (typeof p.title === "string") out.push(p.title); break
    case "iconButton": break
    case "icon": break
    default:
      if (typeof p.text === "string") out.push(p.text)
      else if (typeof p.label === "string") out.push(p.label)
      else if (typeof p.title === "string") out.push(p.title)
      if (typeof p.description === "string" && node.type === "settingsRow") out.push(p.description)
      break
  }
  for (const c of node.children ?? []) collectTexts(c, out)
  return out
}

function allNodes(node: any, out: Node[] = []): Node[] {
  if (Array.isArray(node)) { for (const c of node) allNodes(c, out); return out }
  if (!node || typeof node !== "object" || !node.__node) return out
  out.push(node)
  for (const c of node.children ?? []) allNodes(c, out)
  return out
}

function hasHandler(n: Node) {
  const p = n.props ?? {}
  return typeof p.onPress === "function" || typeof p.onClick === "function" ||
    typeof p.onToggle === "function" || typeof p.onChange === "function"
}

// Find the smallest clickable subtree whose visible text contains `needle`.
function clickByText(tree: any, needle: string): boolean {
  const cands = allNodes(tree).filter((n) => {
    if (!hasHandler(n)) return false
    const joined = collectTexts(n).join("\n")
    return joined.includes(needle)
  })
  if (!cands.length) return false
  cands.sort((a, b) => collectTexts(a).join("\n").length - collectTexts(b).join("\n").length)
  const n = cands[0]!
  const p = n.props
  if (typeof p.onPress === "function") { p.onPress({ kind: "press" }); return true }
  if (typeof p.onClick === "function") { p.onClick({ kind: "press" }); return true }
  if (typeof p.onToggle === "function") { p.onToggle({ open: !p.open }); return true }
  if (typeof p.onChange === "function") return clickSegmented(tree, needle)
  return false
}

function clickSegmented(tree: any, label: string): boolean {
  for (const n of allNodes(tree)) {
    if (n.type !== "segmented") continue
    const item = (n.props.items ?? []).find((it: any) => it && String(it.label).includes(label))
    if (item && typeof n.props.onChange === "function") {
      n.props.onChange({ kind: "change", value: item.id })
      return true
    }
  }
  return false
}

function findField(tree: any, placeholder: string): Node | undefined {
  return allNodes(tree).find((n) => n.type === "field" && n.props?.placeholder === placeholder)
}

// ---------- fixtures ----------

function makeItem(over: any = {}): any {
  return {
    id: "i1", sessionID: SESS, rootSessionID: SESS, kind: "decision", urgency: "normal",
    title: "Pick a database", plainSummary: "Choose the primary store for the queue.",
    details: "Deep technical details here", impact: "Migration takes a day",
    defaultAction: "Keep SQLite", options: ["Postgres (Recommended)", "SQLite"],
    recommended: 0, allowCustom: true, reversible: true, status: "open",
    createdAt: 1000, updatedAt: 1000, ...over,
  }
}

function makeSnapshot(over: any = {}): any {
  return {
    sessionID: SESS, open: [], closed: [], chat: [], pendingClose: null,
    liveActivity: {}, otherSessions: [], staleOtherCount: 0, pause: null,
    now: Date.now(), ...over,
  }
}

const clone = (v: any) => JSON.parse(JSON.stringify(v))

// ---------- fake attention server ----------

class FakeServer {
  snapshots = new Map<string, any>()
  calls: { rpcId: string; method: string; input: any; options: any }[] = []
  held = new Map<string, { promise: Promise<any>; release: (v: any) => void }>()
  handler: ((method: string, input: any) => any) | null = null

  snapshotFor(sessionID: string) {
    if (!this.snapshots.has(sessionID)) this.snapshots.set(sessionID, makeSnapshot({ sessionID }))
    return this.snapshots.get(sessionID)
  }
  hold(method: string) {
    let release!: (v: any) => void
    const promise = new Promise<any>((r) => { release = r })
    this.held.set(method, { promise, release })
    return release
  }
  release(method: string, value: any) {
    const h = this.held.get(method)
    if (h) { this.held.delete(method); h.release(value) }
  }
  callsFor(method: string) { return this.calls.filter((c) => c.method === method) }

  private apply(method: string, input: any): any {
    const snap = this.snapshotFor(input?.sessionID ?? SESS)
    const item = () => snap.open.find((i: any) => i.id === input?.itemID)
    switch (method) {
      case "snapshot": return clone(snap)
      case "answer": {
        const it = item()
        if (it) {
          snap.open = snap.open.filter((i: any) => i.id !== it.id)
          snap.closed = [{ ...it, status: "answered", answer: input.answer }, ...snap.closed]
        }
        return { ok: true, silent: !!it && it.kind === "ack" && input?.typed === false }
      }
      case "snooze": { const it = item(); if (it) it.snoozedAt = Date.now(); return { ok: true } }
      case "dismiss": {
        const it = item()
        if (it) {
          snap.open = snap.open.filter((i: any) => i.id !== it.id)
          snap.closed = [{ ...it, status: "withdrawn" }, ...snap.closed]
        }
        return { ok: true }
      }
      case "batchAck": {
        const safe = snap.open.filter((i: any) => i.kind === "ack" && i.reversible !== false)
        const ids = new Set(safe.map((i: any) => i.id))
        snap.open = snap.open.filter((i: any) => !ids.has(i.id))
        snap.closed = [...safe.map((i: any) => ({ ...i, status: "answered", answer: i.options?.[0] ?? "Acknowledge" })), ...snap.closed]
        return { acked: safe.length, errors: [] }
      }
      case "clearStale": { const cleared = snap.staleOtherCount ?? 0; snap.staleOtherCount = 0; return { cleared } }
      case "sendChat": {
        const id = `m${snap.chat.length + 1}-${Math.floor(Math.random() * 1e6)}`
        snap.chat = [...snap.chat, { id, kind: "you", itemID: input.itemID, text: input.text, at: Date.now(), status: "queued" }]
        return { ok: true, messageID: id }
      }
      case "retryChat": {
        const m = snap.chat.find((c: any) => c.id === input?.messageID)
        if (m) { m.status = "queued"; delete m.reason }
        return { ok: true }
      }
      case "cancelChat": {
        snap.chat = snap.chat.filter((c: any) => !(c.id === input?.messageID && c.kind === "you"))
        return { ok: true }
      }
      case "undoClose": { const had = !!snap.pendingClose; snap.pendingClose = null; return { ok: had } }
      case "pause": {
        if (input?.action === "resume") snap.pause = null
        else snap.pause = { until: Date.now() + 30 * 60000, pausedAt: Date.now(), durationMinutes: input?.minutes ?? 30 }
        return { ok: true, pause: snap.pause ?? null, message: input?.action === "resume" ? "Resumed" : "Paused" }
      }
      default: return { ok: true }
    }
  }

  async rpc(rpcId: string, method: string, input: any, options: any) {
    this.calls.push({ rpcId, method, input: clone(input ?? {}), options })
    // RpcAsync contract (rune-api §4, verified): res.json is exactly the raw
    // body {output: <handler result>} — the mock returns exactly that shape.
    const wrap = (out: any) => ({
      ok: true, status: 200,
      json: { output: clone(out) },
      text: JSON.stringify({ output: out ?? {} }),
    })
    if (rpcId !== "attention") return { ok: false, status: 404, json: undefined, text: "", error: `unknown rpc ${rpcId}` }
    const held = this.held.get(method)
    if (held) { const out = await held.promise; return wrap(out) }
    if (this.handler) {
      const out = this.handler(method, input)
      if (out !== undefined) return wrap(out)
    }
    return wrap(this.apply(method, input))
  }
}

// ---------- harness ----------

interface HarnessOpts {
  options?: Record<string, any>
  snapshot?: any
  session?: any
}

function loadLocaleMap(): Record<string, string> {
  const p = join(GUI_DIR, "locales", "en.json")
  try { return JSON.parse(readFileSync(p, "utf8")) } catch { return {} }
}

function loadBundle(opts: HarnessOpts = {}) {
  if (!existsSync(INIT_JS)) throw new Error(`gui/init.js missing (waiting for bundle) at ${INIT_JS}`)
  const code = readFileSync(INIT_JS, "utf8")
  const server = new FakeServer()
  let session: any = opts.session === null ? null : (opts.session ?? { id: SESS, serverId: "local", directory: "/proj", title: "Session 1", busy: false, version: 1 })
  if (opts.snapshot) server.snapshots.set(opts.snapshot.sessionID ?? SESS, opts.snapshot)
  const timers = new FakeTimers()
  const baseRealNow = Date.now()
  class FakeDate extends Date {
    static now() { return baseRealNow + timers.nowMs }
    constructor(...a: any[]) {
      // @ts-expect-error Date constructor overloads reject a spread tuple
      super(...(a.length ? a : [baseRealNow + timers.nowMs]))
    }
  }
  const logs: any[] = []
  const calls = {
    openPanel: [] as any[], hidePanel: [] as any[], togglePanel: [] as any[], closePanel: [] as any[],
    panelState: new Map<string, string>(),
    tabsOpen: [] as any[], tabsFocus: [] as any[],
    composerFocus: 0,
    toasts: [] as any[], notifies: [] as any[], dialogs: [] as any[],
  }
  const panels = new Map<string, any>()
  const pills = new Map<string, any>()
  const commands = new Map<string, any>()
  const menuItems: any[] = []
  const eventSubs = new Map<string, Set<(e: any) => any>>()
  const stores = new Map<string, any>()
  const locale = loadLocaleMap()

  const i18nT = (key: string, args?: any) => {
    let s: string | undefined
    if (args && typeof args.count === "number") s = locale[`${key}.other`] ?? locale[key]
    if (s === undefined) s = locale[key] ?? key
    if (args) for (const [k, v] of Object.entries(args)) s = s.replaceAll(`{{${k}}}`, String(v)).replaceAll(`{${k}}`, String(v))
    return s
  }

  const ServerSvc: any = {
    RpcAsync: (rpcId: string, method: string, input?: any, options?: any) => server.rpc(rpcId, method, input, options),
    RequestAsync: async (httpMethod: string, path: string, body?: any, options?: any) => {
      const m = /\/api\/rpc\/([^/]+)\/([^/?]+)/.exec(path)
      if (m) return server.rpc(decodeURIComponent(m[1]!), decodeURIComponent(m[2]!), body?.input ?? body, options)
      return { ok: false, status: 404, text: "", error: `unmocked ${httpMethod} ${path}` }
    },
    OnEvent: (prefix: string) => {
      const sig = new Sig()
      const wrapped = (e: any) => sig.Fire(e)
      if (!eventSubs.has(prefix)) eventSubs.set(prefix, new Set())
      eventSubs.get(prefix)!.add(wrapped)
      const realConnect = sig.Connect.bind(sig)
      sig.Connect = ((fn: any) => { const c = realConnect(fn); const orig = c.Disconnect.bind(c); c.Disconnect = () => { orig() } ; return c }) as any
      return sig
    },
    Resource: (_p: string, _v: any) => ({ data: undefined, error: undefined, loading: false }),
    Invalidate: (_p: string) => {},
    EncodeUri: (t: string) => encodeURIComponent(t),
    Version: () => 1,
    IsLocal: () => true,
    IsLive: () => true,
    CanWrite: () => true,
    Connected: new Sig(),
  }
  const routedSig = new Sig()
  const sessionsSig = new Sig()
  const SessionsSvc: any = {
    Routed: () => session,
    Current: () => session,
    RoutedChanged: routedSig,
    Changed: sessionsSig,
    Get: (id: string) => (id === session?.id ? session : null),
    List: () => [session],
  }
  const serversSig = new Sig()
  const ServersSvc: any = {
    Current: () => "local",
    List: () => [{ key: "local", name: "Local" }],
    Health: () => ({ ok: true }),
    Endpoint: () => "http://127.0.0.1:1",
    Changed: serversSig,
  }
  const LayoutSvc: any = {
    OpenPanel: (id: string, o?: any) => { calls.openPanel.push({ id, options: o }); calls.panelState.set(id, "visible") },
    HidePanel: (id: string, o?: any) => { calls.hidePanel.push({ id, options: o }); calls.panelState.set(id, "listed") },
    TogglePanel: (id: string, o?: any) => { calls.togglePanel.push({ id, options: o }) },
    ClosePanel: (id: string, o?: any) => { calls.closePanel.push({ id, options: o }); calls.panelState.set(id, "closed") },
    PanelState: (id: string) => calls.panelState.get(id) ?? "closed",
    SideWidth: () => 440,
    ResizeSide: (_w: number) => {},
    StoredPanels: () => [],
    ScrollGet: () => null,
    ScrollSet: (_k: string, _v: number) => {},
    Narrow: () => false,
    Focus: (_k: string) => {},
    OpenSettings: (_p?: string) => {},
  }
  const tabsSig = new Sig()
  const TabsSvc: any = {
    Open: (spec?: any) => { calls.tabsOpen.push(spec); return "tab-new" },
    Focus: (id: string) => { calls.tabsFocus.push(id) },
    Close: (_id: string) => {},
    Move: (_id: string, _i: number) => {},
    List: () => [{ id: "tab-1", kind: "session", title: session?.title ?? "", server: "local", directory: session?.directory ?? "", sessionId: session?.id ?? "", active: true }],
    Changed: tabsSig,
  }
  const ComposerSvc: any = {
    Focus: () => { calls.composerFocus++ },
    Active: () => null, Directory: () => session?.directory ?? "", Text: () => "", SetText: (_t: string) => {},
    InsertText: (_t: string) => {}, IsEmpty: () => true, Focused: () => false, Delivery: () => null,
    TextChanged: new Sig(), FocusChanged: new Sig(), Submitted: new Sig(), PickerChanged: new Sig(),
  }
  const toastHandle = () => ({ Dismiss: () => {}, Update: (_s: any) => {} })
  const ToastSvc: any = {
    Show: (spec: any) => { calls.toasts.push(spec); return toastHandle() },
    Info: (t: string, d?: string) => { calls.toasts.push({ title: t, description: d, variant: "info" }); return toastHandle() },
    Success: (t: string, d?: string) => { calls.toasts.push({ title: t, description: d, variant: "success" }); return toastHandle() },
    Error: (t: string, d?: string) => { calls.toasts.push({ title: t, description: d, variant: "error" }); return toastHandle() },
  }
  const NotificationsSvc: any = { Notify: (spec: any) => { calls.notifies.push(spec) } }
  const DialogSvc: any = {
    Confirm: async (spec: any) => { calls.dialogs.push(spec); return true },
    Alert: async (spec: any) => { calls.dialogs.push(spec) },
    Prompt: async (spec: any) => { calls.dialogs.push(spec); return null },
  }
  const StoreSvc: any = {
    Value: (name: string, def: any) => getStore(`g:${name}`, def),
    SessionValue: (name: string, def: any) => getStore(`s:${name}`, def),
    Memory: (name: string, def: any) => getStore(`m:${name}`, def),
  }
  function getStore(key: string, def: any) {
    if (!stores.has(key)) stores.set(key, { v: clone(def ?? null), changed: new Sig() })
    const s = stores.get(key)
    return {
      Get: () => s.v,
      Set: (v: any) => { s.v = v; s.changed.Fire(v) },
      Version: () => 1,
      Changed: s.changed,
    }
  }
  const I18nSvc: any = {
    T: i18nT,
    Has: (k: string) => k in locale,
    Locale: () => ({ id: "en", tag: "en", name: "English", direction: "ltr" }),
    Direction: () => "ltr",
    Plural: (n: number) => (n === 1 ? "one" : "other"),
    Number: (v: number) => String(v),
    Date: (ms: number) => new Date(ms).toISOString(),
    RelativeTime: (v: number) => `${v}`,
    RelativeDay: () => null,
    List: (items: string[]) => items.join(", "),
    Changed: new Sig(),
  }
  const AppSvc: any = { PluginOptions: () => opts.options ?? {} }
  const services: Record<string, any> = {
    Server: ServerSvc, Servers: ServersSvc, Sessions: SessionsSvc, Layout: LayoutSvc,
    Tabs: TabsSvc, Composer: ComposerSvc, Toast: ToastSvc, Notifications: NotificationsSvc,
    Dialog: DialogSvc, Store: StoreSvc, I18n: I18nSvc, App: AppSvc,
  }
  // Any other GetService(name) gets a permissive stub (recorded nowhere).
  const getService = (name: string) => {
    if (!services[name]) {
      services[name] = new Proxy({}, {
        get(_t, k) {
          if (typeof k !== "string") return undefined
          if (k === "Changed" || k.endsWith("Changed")) return new Sig()
          return () => undefined
        },
      })
    }
    return services[name]
  }

  const contribution = () => ({ Withdraw: () => {}, Refresh: () => {} })
  const ctx: any = {
    id: "attention",
    half: "window",
    contract: "1.23",
    options: opts.options ?? {},
    services,
    GetService: getService,
    CreateSignal: () => new Sig(),
    CreateEditor: (initial?: string) => new Editor(initial ?? ""),
    BindHotState: () => new Sig(),
    Disposing: new Sig(),
    FocusChanged: new Sig(),
    AddPanel: (spec: any) => { panels.set(spec.id, spec); return contribution() },
    AddComposerPill: (spec: any) => { pills.set(spec.id, spec); return contribution() },
    AddCommand: (spec: any) => { commands.set(spec.id, spec); return contribution() },
    AddMenuItem: (spec: any) => { menuItems.push(spec); return contribution() },
    AddSettingsPage: (_spec: any) => contribution(),
    AddSetting: (_spec: any) => contribution(),
    AddWindow: (_spec: any) => contribution(),
    AddServerSource: (_spec: any) => contribution(),
  }
  for (const [name, svc] of Object.entries(services)) ctx[name] = svc

  const taskMock: any = {
    signal: new AbortController().signal,
    spawn: (cb: any, ...args: any[]) => {
      let cancelled = false
      try { const r = cb(...args); if (r && typeof r.catch === "function") r.catch((e: any) => logs.push(String(e))) }
      catch (e: any) { logs.push(String(e)) }
      return { cancel() { cancelled = true }, get cancelled() { return cancelled } }
    },
    defer: (cb: any, ...args: any[]) => { queueMicrotask(() => { try { cb(...args) } catch (e: any) { logs.push(String(e)) } }); return { cancel() {} } },
    delay: (seconds: number, cb: any, ...args: any[]) => {
      const id = timers.setTimeout(() => cb(...args), seconds * 1000)
      return { cancel: () => timers.clearTimeout(id) }
    },
    wait: (seconds = 0) => new Promise<number>((res) => { timers.setTimeout(() => res(seconds), seconds * 1000) }),
    cancel: (h: any) => { try { h?.cancel?.() } catch {} },
  }

  const pluginMock: any = {
    defineWindow: (setup: any) => ({ __runeSetup: setup }),
    defineApp: (setup: any) => ({ __runeSetup: setup }),
  }
  const signalMock: any = {
    createSignal: () => new Sig(),
    Signal: Sig,
    signal: () => new Sig(),
  }
  const moduleCache = new Map<string, any>()
  function mockRequire(spec: string, fromDir: string = GUI_DIR): any {
    if (spec === "@opencode/plugin") return pluginMock
    if (spec === "@opencode/ui" || spec === "@rune/ui") return ui
    if (spec === "@rune/signal") return signalMock
    if (spec.startsWith("@opencode/") || spec.startsWith("@rune/")) return new Proxy({}, { get: (_t, k) => (typeof k === "string" ? (() => undefined) : undefined) })
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const base = join(fromDir, spec)
      for (const cand of [base, `${base}.js`, join(base, "init.js")]) {
        if (existsSync(cand) && statSync(cand).isFile()) {
          if (moduleCache.has(cand)) return moduleCache.get(cand)
          const m = { exports: {} as any }
          moduleCache.set(cand, m.exports)
          runModule(readFileSync(cand, "utf8"), m, join(cand, ".."))
          moduleCache.set(cand, m.exports)
          return m.exports
        }
      }
      throw new Error(`mock require: cannot resolve ${spec} from ${fromDir}`)
    }
    throw new Error(`mock require: unexpected specifier ${spec}`)
  }
  function runModule(src: string, mod: { exports: any }, dir: string) {
    const fn = new Function(
      "require", "module", "exports", "task", "print",
      "setTimeout", "clearTimeout", "setInterval", "clearInterval",
      "queueMicrotask", "requestAnimationFrame", "cancelAnimationFrame",
      "structuredClone", "Date",
      `${src}\n//# sourceURL=gui-bundle`,
    )
    fn(
      (s: string) => mockRequire(s, dir), mod, mod.exports, taskMock,
      (...a: any[]) => logs.push(a.join(" ")),
      timers.setTimeout, timers.clearTimeout, timers.setInterval, timers.clearInterval,
      (cb: any) => queueMicrotask(cb),
      (cb: any) => timers.setTimeout(cb, 16),
      (id: any) => timers.clearTimeout(id),
      globalThis.structuredClone ? globalThis.structuredClone.bind(globalThis) : (v: any) => clone(v),
      FakeDate,
    )
  }

  const mod = { exports: {} as any }
  runModule(code, mod, GUI_DIR)
  const exported = mod.exports
  const setup = exported?.__runeSetup ?? (typeof exported === "function" ? exported : exported?.setup)
  if (typeof setup !== "function") throw new Error("gui/init.js does not export plugin.defineWindow(setup)")
  const maybePromise = setup(ctx)
  return (async () => {
    if (maybePromise && typeof maybePromise.then === "function") await maybePromise
    await flushMicro()
    const panelProps = (over: any = {}) => ({
      sessionId: session?.id ?? "", directory: session?.directory ?? "", active: true,
      placement: "side", width: 440, height: 800, ...over,
    })
    const viewFor = (props: any) => ({
      Memo: (_k: any, _v: any, build: any) => build(),
      sessionId: props.sessionId, directory: props.directory, props,
    })
    const h: any = {
      ctx, server, timers, calls, panels, pills, commands, menuItems, services, logs,
      session,
      setSession(s: any) { if (s === null) { session = null; routedSig.Fire(undefined); return } if (session === null) session = { ...s }; else Object.assign(session, s); routedSig.Fire(session) },
      setSnapshot(snap: any) { server.snapshots.set(snap.sessionID ?? SESS, snap) },
      snapshot() { return server.snapshotFor(session.id) },
      render(over: any = {}) {
        const spec = panels.get("main")
        if (!spec) throw new Error("no panel 'main' registered")
        const props = panelProps(over)
        return spec.render(viewFor(props), props)
      },
      texts(over?: any) { return collectTexts(h.render(over)) },
      pill(over: any = {}) {
        const spec = [...pills.values()][0]
        if (!spec) return { view: null, spec: null, menuTexts: [] as string[] }
        const props = { sessionId: session?.id ?? "", directory: session?.directory ?? "", ...over }
        const view = typeof spec.show === "function" ? spec.show(props) : null
        let menuTexts: string[] = []
        if (view && typeof spec.renderMenu === "function") {
          try { menuTexts = collectTexts(spec.renderMenu(viewFor(props), props)) } catch { menuTexts = [] }
        }
        return { view: view ?? null, spec, menuTexts }
      },
      emit(type: string, data: any, extra: any = {}) {
        const event = { type, data, serverId: "local", server: "local", directory: session?.directory ?? "", ...extra }
        for (const [prefix, fns] of eventSubs) if (type.startsWith(prefix)) for (const fn of [...fns]) fn(event)
      },
      makeItem, makeSnapshot,
      async flush() { await flushMicro() },
      async click(label: string): Promise<boolean> {
        const ok = clickByText(h.render(), label)
        await flushMicro()
        return ok
      },
      clickSegmentedLabel(label: string) { return clickSegmented(h.render(), label) },
      async submitField(placeholder: string, text: string, sendLabel = "Send") {
        const field = findField(h.render(), placeholder)
        if (!field) throw new Error(`field not found: ${placeholder}; texts=${JSON.stringify(h.texts())}`)
        const editor = field.props.editor
        editor.SetText(text)
        const before = server.calls.length
        if (editor.Submitted) editor.Submitted.Fire(text)
        await flushMicro()
        if (server.calls.length === before) {
          if (field.props.onSubmit) field.props.onSubmit({ kind: "submit", text })
          await flushMicro()
        }
        if (server.calls.length === before) await h.click(sendLabel)
        return server.calls.slice(before)
      },
    }
    return h
  })()
}

function load(opts?: HarnessOpts) { return loadBundle(opts) }

// ---------- tests ----------

const bundleExists = () => existsSync(INIT_JS)

describe("registration", () => {
  test("panel/commands/menu/pill registered per contract", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem()] }) })
    const panel = h.panels.get("main")
    expect(panel).toBeTruthy()
    expect(panel.title).toBe("Attention")
    expect(panel.width).toBe(440)
    const toggle = h.commands.get("toggle")
    expect(toggle).toBeTruthy()
    expect(toggle.bind).toBe("mod+alt+a")
    const slashName = (c: any) => (typeof c?.slash === "string" ? c.slash : c?.slash?.name)
    expect(slashName(toggle)).toBe("attention")
    expect(slashName(h.commands.get("pause"))).toBe("attention-pause")
    expect(slashName(h.commands.get("resume"))).toBe("attention-resume")
    expect(h.menuItems.some((m: any) => m.menu === "session.panel")).toBe(true)
    expect(h.pills.size).toBe(1)
  })
})

describe("decision view", () => {
  const snap = () => makeSnapshot({ open: [makeItem()] })

  test("header: segmented Focus/Inbox and pager", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({ open: [makeItem({ id: "a", title: "First item" }), makeItem({ id: "b", title: "Second item" })] }),
    })
    let texts = h.texts()
    expect(texts).toContain("Focus")
    expect(texts).toContain("Inbox")
    expect(texts.join(" ")).toContain("1/2")
    expect(await h.click("▸")).toBe(true)
    texts = h.texts()
    expect(texts.join(" ")).toContain("2/2")
    expect(texts.join("\n")).toContain("Second item")
    expect(await h.click("◂")).toBe(true)
    expect(h.texts().join("\n")).toContain("First item")
  })

  test("decision order: summary, Impact, While waiting, options, …, Details below options", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({ open: [makeItem({ reversible: false, kind: "approval" })] }),
    })
    const texts = h.texts()
    const joined = texts.join("\n")
    const idx = (s: string) => texts.findIndex((t: string) => t.includes(s))
    expect(joined).toContain("Choose the primary store for the queue.")
    // "Impact:" label and value may be separate text nodes; compare whitespace-normalized.
    expect(joined.replace(/\s+/g, " ")).toContain("Impact: Migration takes a day")
    expect(joined).toContain("While waiting: Keep SQLite")
    expect(joined).toContain("Irreversible · Confirm carefully before choosing.")
    expect(idx("Choose the primary store")).toBeLessThan(idx("Impact:"))
    expect(idx("Impact:")).toBeLessThan(idx("While waiting:"))
    expect(idx("While waiting:")).toBeLessThan(idx("Postgres"))
    expect(idx("Postgres")).toBeLessThan(idx("Details"))
  })

  test("recommended: ★ label, (Recommended) stripped from display, original string sent", async () => {
    const h = await loadBundle({ snapshot: snap() })
    const texts = h.texts()
    expect(texts.join("\n")).toContain("★")
    expect(texts.join("\n")).toContain("Postgres")
    expect(texts.join("\n")).not.toContain("(Recommended)")
    expect(await h.click("Postgres")).toBe(true)
    const answers = h.server.callsFor("answer")
    expect(answers.length).toBe(1)
    expect(answers[0].input).toMatchObject({ sessionID: SESS, itemID: "i1", answer: "Postgres (Recommended)", typed: false })
  })

  test("risky option: first click no RPC, inline confirm, Confirm sends typed:false", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({ open: [makeItem({ options: ["Delete old data", "Keep both"], recommended: undefined })] }),
    })
    let texts = h.texts()
    expect(texts.join("\n")).toContain("[1] !")
    expect(texts.join("\n")).toContain("Delete old data")
    expect(await h.click("Delete old data")).toBe(true)
    expect(h.server.callsFor("answer").length).toBe(0)
    texts = h.texts()
    const joined = texts.join("\n")
    expect(joined).toContain("Confirm action")
    expect(joined).toContain("Choice: Delete old data")
    expect(texts).toContain("Confirm")
    expect(texts).toContain("Cancel")
    // Cancel path first
    expect(await h.click("Cancel")).toBe(true)
    expect(h.server.callsFor("answer").length).toBe(0)
    // Again, then Confirm
    expect(await h.click("Delete old data")).toBe(true)
    expect(await h.click("Confirm")).toBe(true)
    const answers = h.server.callsFor("answer")
    expect(answers.length).toBe(1)
    expect(answers[0].input).toMatchObject({ answer: "Delete old data", typed: false })
  })

  test("irreversible approval option also requires confirm", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({ open: [makeItem({ kind: "approval", reversible: false, options: ["Deploy it", "Hold off"], recommended: undefined })] }),
    })
    expect(await h.click("Deploy it")).toBe(true)
    expect(h.server.callsFor("answer").length).toBe(0)
    expect(h.texts().join("\n")).toContain("Confirm action")
    expect(await h.click("Confirm")).toBe(true)
    expect(h.server.callsFor("answer")[0].input).toMatchObject({ answer: "Deploy it", typed: false })
  })

  test("custom answer: placeholder field + Send, typed:true, no confirm", async () => {
    const h = await loadBundle({ snapshot: snap() })
    await h.submitField("Type your decision or comment", "My custom take")
    const answers = h.server.callsFor("answer")
    expect(answers.length).toBe(1)
    expect(answers[0].input).toMatchObject({ answer: "My custom take", typed: true })
  })

  test("ack item: '(silent)' button sends options[0] typed:false", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({ open: [makeItem({ kind: "ack", options: ["Acknowledge"], recommended: undefined })] }),
    })
    expect(h.texts().join("\n")).toContain("Acknowledge (silent)")
    expect(await h.click("Acknowledge (silent)")).toBe(true)
    expect(h.server.callsFor("answer")[0].input).toMatchObject({ answer: "Acknowledge", typed: false })
  })

  test("ack item without options falls back to 'Acknowledge (silent)'", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({ open: [makeItem({ kind: "ack", options: [], recommended: undefined })] }),
    })
    expect(h.texts().join("\n")).toContain("Acknowledge (silent)")
    expect(await h.click("Acknowledge (silent)")).toBe(true)
    expect(h.server.callsFor("answer")[0].input).toMatchObject({ answer: "Acknowledge", typed: false })
  })

  test("item actions: Snooze and Dismiss send RPCs", async () => {
    const h = await loadBundle({ snapshot: snap() })
    expect(h.texts()).toContain("Snooze")
    expect(h.texts()).toContain("Dismiss")
    expect(await h.click("Snooze")).toBe(true)
    expect(h.server.callsFor("snooze")[0].input).toMatchObject({ sessionID: SESS, itemID: "i1" })
  })

  test("dismiss sends dismiss RPC", async () => {
    const h = await loadBundle({ snapshot: snap() })
    expect(await h.click("Dismiss")).toBe(true)
    expect(h.server.callsFor("dismiss")[0].input).toMatchObject({ sessionID: SESS, itemID: "i1" })
  })

  test("duplicate clicks while answer in flight send one RPC", async () => {
    const h = await loadBundle({ snapshot: snap() })
    h.server.hold("answer")
    expect(await h.click("SQLite")).toBe(true)
    expect(await h.click("SQLite")).toBe(true)
    expect(h.server.callsFor("answer").length).toBe(1)
    h.server.release("answer", { ok: true, silent: false })
    await h.flush()
  })
})

describe("pause + pending close", () => {
  test("pause banner format and Resume RPC", async () => {
    const now = Date.now()
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem()],
        pause: { until: now + 25 * 60000, pausedAt: now, durationMinutes: 30 },
        now,
      }),
    })
    const joined = h.texts().join("\n")
    expect(joined).toMatch(/⏸ Paused · \d+m left/)
    expect(h.texts()).toContain("Resume")
    expect(await h.click("Resume")).toBe(true)
    expect(h.server.callsFor("pause")[0].input).toMatchObject({ sessionID: SESS, action: "resume" })
  })

  test("pending close banner + Undo RPC", async () => {
    const now = Date.now()
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem()],
        pendingClose: { token: "t1", itemID: "i1", decision: "Postgres", context: "", dueAt: now + 4000 },
        now,
      }),
    })
    expect(h.texts().join("\n")).toMatch(/Closing: Postgres · \d+s/)
    expect(await h.click("Undo")).toBe(true)
    expect(h.server.callsFor("undoClose")[0].input).toMatchObject({ sessionID: SESS })
  })
})

describe("discuss", () => {
  test("tabs: Decision / Discuss (N)", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem()],
        chat: [
          { id: "a1", kind: "assistant", itemID: "i1", text: "Because reasons.", at: 1 },
          { id: "y1", kind: "you", itemID: "i1", text: "Why?", at: 2, status: "answered" },
        ],
      }),
    })
    const texts = h.texts()
    expect(texts).toContain("Decision")
    expect(texts.join("\n")).toMatch(/Discuss \(2\)/)
  })

  test("empty thread chips send sendChat (Explain simply sets explainSimply)", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem()] }) })
    // Reaching Discuss: composer/chips may be on Discuss tab or directly visible.
    if (!h.texts().join("\n").includes("Explain simply")) expect(await h.click("Discuss")).toBe(true)
    const joined = h.texts().join("\n")
    expect(joined).toContain("Explain simply")
    expect(joined).toContain("What happens if I pick 1?")
    expect(joined).toContain("Is this reversible?")
    expect(joined).toContain("Check the code for this")
    expect(await h.click("Explain simply")).toBe(true)
    let chats = h.server.callsFor("sendChat")
    expect(chats.length).toBe(1)
    expect(chats[0].input.explainSimply).toBe(true)
    expect(chats[0].input).toMatchObject({ sessionID: SESS, itemID: "i1" })
  })

  test("starter chip sends its text", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem()] }) })
    if (!h.texts().join("\n").includes("Is this reversible?")) await h.click("Discuss")
    expect(await h.click("What happens if I pick 1?")).toBe(true)
    const chats = h.server.callsFor("sendChat")
    expect(chats[0].input.text).toContain("What happens if I pick 1?")
  })

  test("you queued: You + Queued + Cancel -> cancelChat", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem()],
        chat: [{ id: "y1", kind: "you", itemID: "i1", text: "Explain?", at: 1, status: "queued" }],
      }),
    })
    if (!h.texts().includes("Queued")) await h.click("Discuss")
    const joined = h.texts().join("\n")
    expect(joined).toContain("You")
    expect(joined).toContain("Queued")
    expect(await h.click("Cancel")).toBe(true)
    expect(h.server.callsFor("cancelChat")[0].input).toMatchObject({ sessionID: SESS, itemID: "i1", messageID: "y1" })
  })

  test("you thinking: Thinking… + Cancel", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem()],
        chat: [{ id: "y1", kind: "you", itemID: "i1", text: "Explain?", at: 1, status: "thinking", since: Date.now() }],
        liveActivity: { y1: "reading files" },
      }),
    })
    if (!/Thinking/.test(h.texts().join("\n"))) await h.click("Discuss")
    expect(h.texts().join("\n")).toMatch(/Thinking/)
    expect(h.texts()).toContain("Cancel")
  })

  test("you failed: Failed: … + Retry -> retryChat", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem()],
        chat: [{ id: "y1", kind: "you", itemID: "i1", text: "Explain?", at: 1, status: "failed", reason: "boom" }],
      }),
    })
    if (!h.texts().join("\n").includes("Failed: boom")) await h.click("Discuss")
    expect(h.texts().join("\n")).toContain("Failed: boom")
    expect(await h.click("Retry")).toBe(true)
    expect(h.server.callsFor("retryChat")[0].input).toMatchObject({ sessionID: SESS, messageID: "y1" })
  })

  test("assistant message shows Discuss header + body", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem()],
        chat: [{ id: "a1", kind: "assistant", itemID: "i1", text: "Because SQLite is enough here.", at: 1, replyTo: "y0" }],
      }),
    })
    if (!h.texts().join("\n").includes("Because SQLite")) await h.click("Discuss")
    const joined = h.texts().join("\n")
    expect(joined).toContain("Discuss")
    expect(joined).toContain("Because SQLite is enough here.")
  })

  test("composer: placeholder, submit sends sendChat and switches to Discuss", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem()] }) })
    await h.submitField("Ask, refine, or add context…", "What is the risk?")
    const chats = h.server.callsFor("sendChat")
    expect(chats.length).toBe(1)
    expect(chats[0].input).toMatchObject({ sessionID: SESS, itemID: "i1", text: "What is the risk?" })
    const joined = h.texts().join("\n")
    // After sending we land on Discuss: queued message + chips/thread visible there.
    expect(joined).toMatch(/Discuss/)
  })
})

describe("empty + inbox", () => {
  test("empty: caught up, Clear stale, other-session button opens tab", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [], staleOtherCount: 3,
        otherSessions: [{ sessionID: OTHER, title: "Other session", openCount: 2, blockingCount: 1 }],
      }),
    })
    const joined = h.texts().join("\n")
    expect(joined).toContain("You're all caught up")
    expect(joined).toContain("Clear 3 stale")
    expect(await h.click("Clear 3 stale")).toBe(true)
    expect(h.server.callsFor("clearStale")[0].input).toMatchObject({ sessionID: SESS })
    expect(joined).toMatch(/→ Other session \(2 open/)
    expect(await h.click("Other session")).toBe(true)
    expect(h.calls.tabsOpen.length).toBeGreaterThan(0)
    const spec = h.calls.tabsOpen[h.calls.tabsOpen.length - 1]
    expect(spec.sessionId ?? spec.sessionID).toBe(OTHER)
  })

  test("inbox: batch-ack label, groups, row click focuses item, sections", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [
          makeItem({ id: "b1", urgency: "blocking", title: "Blocked thing", kind: "decision" }),
          makeItem({ id: "n1", urgency: "normal", title: "Normal thing", kind: "approval" }),
          makeItem({ id: "l1", urgency: "low", title: "Low thing", kind: "action" }),
          makeItem({ id: "a1", urgency: "low", title: "Safe FYI", kind: "ack", options: ["Acknowledge"], reversible: true }),
        ],
        closed: [makeItem({ id: "c1", title: "Done thing", status: "answered", answer: "Postgres" })],
        otherSessions: [{ sessionID: OTHER, title: "Other session", openCount: 1, blockingCount: 0 }],
      }),
    })
    expect(h.clickSegmentedLabel("Inbox")).toBe(true)
    await h.flush()
    let joined = h.texts().join("\n")
    expect(joined).toContain("Acknowledge all safe (1)")
    expect(joined).toContain("BLOCKING")
    expect(joined).toContain("NORMAL")
    expect(joined).toContain("LOW")
    expect(joined).toContain("Blocked thing")
    expect(joined).toContain("Other sessions")
    expect(joined).toContain("Closed in this session")
    expect(await h.click("Acknowledge all safe (1)")).toBe(true)
    expect(h.server.callsFor("batchAck")[0].input).toMatchObject({ sessionID: SESS })
    // Row click -> Focus on that item
    expect(await h.click("Blocked thing")).toBe(true)
    joined = h.texts().join("\n")
    expect(joined).toContain("Blocked thing") // Focus view for the clicked row
    expect(joined).toContain("Choose the primary store for the queue.")
  })

  test("closed item in Focus shows ← Back and no Snooze/Dismiss", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem()],
        closed: [makeItem({ id: "c1", title: "Done thing", status: "answered", answer: "Postgres" })],
      }),
    })
    expect(h.clickSegmentedLabel("Inbox")).toBe(true)
    await h.flush()
    if (!h.texts().join("\n").includes("Done thing")) await h.click("Closed in this session")
    expect(await h.click("Done thing")).toBe(true)
    const texts = h.texts()
    expect(texts.join("\n")).toContain("← Back")
    expect(texts).not.toContain("Snooze")
    expect(await h.click("← Back")).toBe(true)
  })
})

describe("arrival events", () => {
  const posted = (h: any) =>
    h.emit("rpc.attention.changed", { sessionID: SESS, reason: "posted", itemID: "new1", title: "-database choice", urgency: "blocking" })

  test("posted: Toast + Notify + OpenPanel background", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem()] }) })
    posted(h)
    await h.flush()
    expect(h.calls.toasts.length).toBeGreaterThan(0)
    expect(JSON.stringify(h.calls.toasts)).toContain("database choice")
    expect(h.calls.notifies.length).toBeGreaterThan(0)
    const open = h.calls.openPanel.find((c: any) => c.id === "main")
    expect(open).toBeTruthy()
    expect(open.options?.sessionId).toBe(SESS)
    expect(open.options?.background).toBe(true)
  })

  test("notifyOnArrival off suppresses Notify only", async () => {
    const h = await loadBundle({ options: { notifyOnArrival: false }, snapshot: makeSnapshot({ open: [makeItem()] }) })
    posted(h)
    await h.flush()
    expect(h.calls.notifies.length).toBe(0)
    expect(h.calls.toasts.length).toBeGreaterThan(0)
    expect(h.calls.openPanel.some((c: any) => c.id === "main")).toBe(true)
  })

  test("autoOpenPanel off suppresses OpenPanel only", async () => {
    const h = await loadBundle({ options: { autoOpenPanel: false }, snapshot: makeSnapshot({ open: [makeItem()] }) })
    posted(h)
    await h.flush()
    expect(h.calls.openPanel.length).toBe(0)
    expect(h.calls.notifies.length).toBeGreaterThan(0)
  })

  test("arrival toast Open action opens panel in foreground focused on new item", async () => {
    const first = makeItem({ id: "i1", title: "First item" })
    const second = makeItem({ id: "new1", title: "-database choice", urgency: "blocking" })
    const h = await loadBundle({ options: { autoOpenPanel: false }, snapshot: makeSnapshot({ open: [first] }) })
    // Put panel in Inbox view first so we verify Open switches back to Focus.
    h.clickSegmentedLabel("Inbox")
    await h.flush()
    h.setSnapshot(makeSnapshot({ open: [first, second] }))
    posted(h)
    await h.flush()

    const toastSpec = h.calls.toasts.at(-1)
    expect(toastSpec?.actions).toHaveLength(1)
    expect(toastSpec.actions[0].label).toBe("Open")
    expect(toastSpec.actions[0].variant).toBe("primary")
    expect(typeof toastSpec.actions[0].run).toBe("function")

    toastSpec.actions[0].run()
    await h.flush()

    const open = h.calls.openPanel.at(-1)
    expect(open?.id).toBe("main")
    expect(open?.options?.sessionId).toBe(SESS)
    expect(open?.options?.background).toBeUndefined()
    expect(h.calls.tabsOpen).toHaveLength(0)
    const rendered = h.texts().join("\n")
    expect(rendered).toContain("-database choice")
    expect(rendered).toContain("Decision")
  })

  test("arrival toast Open clicked before refresh lands still focuses new item", async () => {
    const first = makeItem({ id: "i1", title: "First item" })
    const second = makeItem({ id: "new1", title: "-database choice", urgency: "blocking" })
    const h = await loadBundle({ options: { autoOpenPanel: false }, snapshot: makeSnapshot({ open: [first] }) })
    const freshSnap = makeSnapshot({ open: [first, second] })
    h.setSnapshot(freshSnap)
    h.server.hold("snapshot")
    posted(h)
    // Click Open BEFORE the held snapshot RPC resolves.
    h.calls.toasts.at(-1).actions[0].run()
    h.server.release("snapshot", freshSnap)
    await h.flush()

    expect(h.calls.openPanel.at(-1)?.options?.background).toBeUndefined()
    expect(h.texts().join("\n")).toContain("-database choice")
  })

  test("arrival toast Open switches back to session tab if user navigated away", async () => {
    const first = makeItem({ id: "i1", title: "First item" })
    const second = makeItem({ id: "new1", title: "-database choice", urgency: "blocking" })
    const h = await loadBundle({ options: { autoOpenPanel: false }, snapshot: makeSnapshot({ open: [first, second] }) })
    posted(h)
    await h.flush()
    // User switches to another session tab before clicking Open.
    h.setSession({ id: OTHER, serverId: "local", directory: "/proj", title: "Other" })
    await h.flush()

    h.calls.toasts.at(-1).actions[0].run()
    await h.flush()

    expect(h.calls.tabsOpen).toHaveLength(1)
    expect(h.calls.tabsOpen[0]).toEqual({ sessionId: SESS, server: "local" })
    const open = h.calls.openPanel.at(-1)
    expect(open?.id).toBe("main")
    expect(open?.options?.sessionId).toBe(SESS)
    expect(open?.options?.background).toBeUndefined()
  })

  test("OS notification onClick opens panel in foreground focused on new item", async () => {
    const first = makeItem({ id: "i1", title: "First item" })
    const second = makeItem({ id: "new1", title: "-database choice", urgency: "blocking" })
    const h = await loadBundle({ options: { autoOpenPanel: false }, snapshot: makeSnapshot({ open: [first, second] }) })
    posted(h)
    await h.flush()

    const notif = h.calls.notifies.at(-1)
    expect(typeof notif?.onClick).toBe("function")
    notif.onClick()
    await h.flush()

    const open = h.calls.openPanel.at(-1)
    expect(open?.id).toBe("main")
    expect(open?.options?.sessionId).toBe(SESS)
    expect(open?.options?.background).toBeUndefined()
    expect(h.texts().join("\n")).toContain("-database choice")
  })

  test("non-arrival toasts omit actions", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem({ kind: "ack", options: ["Acknowledge"], recommended: 0 })] }) })
    expect(await h.click("Acknowledge")).toBe(true)
    await h.flush()
    const ackToast = h.calls.toasts.find((t: any) => t.description === "Acknowledged silently.")
    expect(ackToast).toBeTruthy()
    expect(ackToast.actions).toBeUndefined()
  })
})

describe("queue empties", () => {
  test("empties while visible: HidePanel + Composer.Focus", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem()] }) })
    h.calls.panelState.set("main", "visible")
    h.setSnapshot(makeSnapshot({ open: [] }))
    h.emit("rpc.attention.changed", { sessionID: SESS, reason: "answered", itemID: "i1" })
    await h.flush()
    expect(h.calls.hidePanel.some((c: any) => c.id === "main")).toBe(true)
    expect(h.calls.composerFocus).toBeGreaterThan(0)
  })

  test("autoCloseWhenEmpty off: no hide/focus", async () => {
    const h = await loadBundle({ options: { autoCloseWhenEmpty: false }, snapshot: makeSnapshot({ open: [makeItem()] }) })
    h.calls.panelState.set("main", "visible")
    h.setSnapshot(makeSnapshot({ open: [] }))
    h.emit("rpc.attention.changed", { sessionID: SESS, reason: "answered", itemID: "i1" })
    await h.flush()
    expect(h.calls.hidePanel.length).toBe(0)
    expect(h.calls.composerFocus).toBe(0)
  })

  test("manually opening an already-empty panel does neither", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [] }) })
    h.calls.panelState.set("main", "visible") // panel opened manually while empty
    h.emit("rpc.attention.changed", { sessionID: SESS, reason: "updated" })
    await h.flush()
    h.render()
    await h.flush()
    expect(h.calls.hidePanel.length).toBe(0)
    expect(h.calls.composerFocus).toBe(0)
  })
})

describe("composer pill", () => {
  test("labels, tones, paused label, null when empty, rows", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem()] }) })
    let pill = h.pill()
    expect(pill.view?.label).toBe("1 item needs attention")
    expect(pill.view?.tone).toBe("warning")

    const now = Date.now()
    h.setSnapshot(makeSnapshot({
      open: [makeItem({ urgency: "blocking" }), makeItem({ id: "i2", title: "Second" })],
      otherSessions: [{ sessionID: OTHER, title: "Other session", openCount: 1, blockingCount: 0 }],
    }))
    h.emit("rpc.attention.changed", { sessionID: SESS, reason: "updated" })
    await h.flush()
    pill = h.pill()
    // Count includes other sessions' open items (old GUI pill semantics).
    expect(pill.view?.label).toBe("3 items need attention")
    expect(pill.view?.tone).toBe("danger")
    const rowText = [...(pill.view?.rows ?? []).map((r: any) => `${r.label} ${r.detail ?? ""}`), ...pill.menuTexts].join("\n")
    expect(rowText).toContain("Pick a database")
    expect(rowText).toContain("Other session")

    h.setSnapshot(makeSnapshot({
      open: [makeItem()],
      pause: { until: now + 12 * 60000, pausedAt: now, durationMinutes: 30 },
      now,
    }))
    h.emit("rpc.attention.changed", { sessionID: SESS, reason: "pause" })
    await h.flush()
    pill = h.pill()
    expect(pill.view?.label).toMatch(/^Attention paused \(\d+m\)$/)

    h.setSnapshot(makeSnapshot({ open: [] }))
    h.emit("rpc.attention.changed", { sessionID: SESS, reason: "answered" })
    await h.flush()
    expect(h.pill().view).toBeNull()
  })
})

describe("composer pill scope", () => {
  const withOthers = () =>
    makeSnapshot({
      open: [makeItem()],
      otherSessions: [{ sessionID: OTHER, title: "Other session", openCount: 2, blockingCount: 0 }],
    })

  test("repo scope (default): counts and lists other sessions", async () => {
    const h = await loadBundle({ snapshot: withOthers() })
    const pill = h.pill()
    expect(pill.view?.label).toBe("3 items need attention")
    const rowText = (pill.view?.rows ?? []).map((r: any) => `${r.label} ${r.detail ?? ""}`).join("\n")
    expect(rowText).toContain("Other session")
  })

  test("session scope: only current-session items count, tone, label, and rows", async () => {
    const h = await loadBundle({ options: { composerPillScope: "session" }, snapshot: withOthers() })
    const pill = h.pill()
    expect(pill.view?.label).toBe("1 item needs attention")
    expect(pill.view?.tone).toBe("warning")
    const rowText = (pill.view?.rows ?? []).map((r: any) => `${r.label} ${r.detail ?? ""}`).join("\n")
    expect(rowText).toContain("Pick a database")
    expect(rowText).not.toContain("Other session")
  })

  test("session scope: hidden when the session has no open items and is not paused", async () => {
    const h = await loadBundle({
      options: { composerPillScope: "session" },
      snapshot: makeSnapshot({
        open: [],
        otherSessions: [{ sessionID: OTHER, title: "Other session", openCount: 2, blockingCount: 1 }],
      }),
    })
    expect(h.pill().view).toBeNull()
  })

  test("session scope: paused pill still shows with no open items", async () => {
    const now = Date.now()
    const h = await loadBundle({
      options: { composerPillScope: "session" },
      snapshot: makeSnapshot({
        open: [],
        pause: { until: now + 12 * 60000, pausedAt: now, durationMinutes: 30 },
        now,
      }),
    })
    expect(h.pill().view?.label).toMatch(/^Attention paused \(\d+m\)$/)
  })
})

describe("fallback polling", () => {
  test("thinking message: re-fetched by timer (~2.5s) without events; stops when nothing waits", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem()],
        chat: [{ id: "y1", kind: "you", itemID: "i1", text: "Explain?", at: 1, status: "thinking", since: Date.now() }],
      }),
    })
    const before = h.server.callsFor("snapshot").length
    await h.timers.advance(2600)
    expect(h.server.callsFor("snapshot").length).toBeGreaterThan(before)
    // Resolve the waiting state server-side; next poll observes it, then no timers remain.
    const snap = h.snapshot()
    snap.chat = [{ id: "a1", kind: "assistant", itemID: "i1", text: "Done.", at: 2, replyTo: "y1" }]
    await h.timers.advance(2600)
    const afterResolve = h.server.callsFor("snapshot").length
    await h.timers.advance(10000)
    expect(h.server.callsFor("snapshot").length).toBe(afterResolve)
    expect(h.timers.pendingCount).toBe(0)
  })

  test("pendingClose also polls without events", async () => {
    const now = Date.now()
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem()],
        pendingClose: { token: "t1", itemID: "i1", decision: "Postgres", context: "", dueAt: now + 60000 },
        now,
      }),
    })
    const before = h.server.callsFor("snapshot").length
    await h.timers.advance(2600)
    expect(h.server.callsFor("snapshot").length).toBeGreaterThan(before)
  })

  test("calm snapshot: no timers keep running", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem()] }) })
    const before = h.server.callsFor("snapshot").length
    await h.timers.advance(10000)
    expect(h.server.callsFor("snapshot").length).toBe(before)
    expect(h.timers.pendingCount).toBe(0)
  })
})

// ---------- (a) manifest vs JSON schema ----------

function findSchema(): string | null {
  const cands = [
    join(ROOT, "node_modules", "@opencode", "plugin", "gui-experimental", "plugin.schema.json"),
    "/Applications/OpenCode.app/Contents/Resources/plugin-types/plugin.schema.json",
  ]
  return cands.find((p) => existsSync(p)) ?? null
}

function validateAgainstSchema(value: any, schema: any, root: any, path: string, errors: string[]): void {
  if (!schema || typeof schema !== "object") return
  if (typeof schema.$ref === "string") {
    const ref = schema.$ref
    if (ref.startsWith("#/")) {
      let target: any = root
      for (const seg of ref.slice(2).split("/")) target = target?.[seg.replace(/~1/g, "/").replace(/~0/g, "~")]
      if (target) validateAgainstSchema(value, target, root, path, errors)
      else errors.push(`${path}: unresolved $ref ${ref}`)
      return
    }
    errors.push(`${path}: unsupported $ref ${ref}`)
    return
  }
  if (Array.isArray(schema.allOf)) for (const s of schema.allOf) validateAgainstSchema(value, s, root, path, errors)
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((s: any) => { const e: string[] = []; validateAgainstSchema(value, s, root, path, e); return e.length === 0 })) errors.push(`${path}: matches no anyOf`)
  if (Array.isArray(schema.oneOf) && schema.oneOf.filter((s: any) => { const e: string[] = []; validateAgainstSchema(value, s, root, path, e); return e.length === 0 }).length !== 1) errors.push(`${path}: does not match exactly one oneOf`)
  if ("const" in schema && value !== schema.const) errors.push(`${path}: expected const ${JSON.stringify(schema.const)}`)
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) errors.push(`${path}: ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`)
  const types = schema.type ? (Array.isArray(schema.type) ? schema.type : [schema.type]) : []
  const typeOf = (v: any) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v)
  for (const t of types) {
    if (t === "integer" && !(typeof value === "number" && Number.isInteger(value))) errors.push(`${path}: expected integer`)
    else if (t !== "integer" && typeOf(value) !== t) errors.push(`${path}: expected type ${t}, got ${typeOf(value)}`)
  }
  if (typeof value === "string") {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: ${JSON.stringify(value)} fails pattern ${schema.pattern}`)
    if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(`${path}: shorter than minLength`)
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) errors.push(`${path}: longer than maxLength`)
    if (schema.format === "uri") { try { new URL(value) } catch { errors.push(`${path}: not a uri`) } }
  }
  if (Array.isArray(value)) {
    if (schema.items) value.forEach((v, i) => validateAgainstSchema(v, schema.items, root, `${path}[${i}]`, errors))
    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(`${path}: fewer than minItems`)
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const req of schema.required ?? []) if (!(req in value)) errors.push(`${path}: missing required ${req}`)
    const props = schema.properties ?? {}
    for (const [k, v] of Object.entries(value)) {
      if (k in props) validateAgainstSchema(v, props[k], root, `${path}.${k}`, errors)
      else if (schema.additionalProperties === false) errors.push(`${path}: unknown key ${k}`)
      else if (schema.additionalProperties && typeof schema.additionalProperties === "object")
        validateAgainstSchema(v, schema.additionalProperties, root, `${path}.${k}`, errors)
    }
  }
}

describe("manifest", () => {
  test("gui/plugin.toml validates against plugin.schema.json", () => {
    const tomlPath = join(GUI_DIR, "plugin.toml")
    expect(existsSync(tomlPath)).toBe(true)
    const manifest: any = (Bun as any).TOML.parse(readFileSync(tomlPath, "utf8"))
    const schemaPath = findSchema()
    expect(schemaPath).not.toBeNull()
    const schema = JSON.parse(readFileSync(schemaPath!, "utf8"))
    const errors: string[] = []
    validateAgainstSchema(manifest, schema, schema, "$", errors)
    expect(errors).toEqual([])
    expect(manifest.id).toBe("attention")
    expect(manifest.contract).toBe("1.23")
    expect(manifest.entry).toBe("init.js")
    expect(existsSync(join(GUI_DIR, manifest.entry))).toBe(true)
    expect(manifest.capabilities).toContain("server-rpc")
  })

  test('package.json exports["./gui-experimental"] is the plugin.toml file and files includes "gui"', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
    expect(pkg.exports?.["./gui-experimental"]).toBe("./gui/plugin.toml")
    expect(existsSync(join(ROOT, "gui", "plugin.toml"))).toBe(true)
    expect(pkg.files).toContain("gui")
  })
})

describe("wrapping (no horizontal overflow)", () => {
  test("focus: long option label is a wrapping card row, not a ui.button; texts carry wrap/shrink/minW", async () => {
    const longOpt = "Delete-the-very-long-unspaced-token-that-keeps-going-and-going-0123456789"
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem({ options: [longOpt, "Keep both"], recommended: undefined })],
      }),
    })
    const tree = h.render()
    const buttons = allNodes(tree).filter((n) => n.type === "button")
    expect(buttons.some((b) => String(b.props.text ?? "").includes("Delete-the-very-long"))).toBe(false)
    const cards = allNodes(tree).filter(
      (n) => n.type === "row" && typeof n.props.onPress === "function" && collectTexts(n).join("\n").includes("Delete-the-very-long"),
    )
    expect(cards.length).toBeGreaterThan(0)
    const labelNode = allNodes(cards[0]!).find(
      (n) => n.type === "text" && String(n.content ?? "").includes("Delete-the-very-long"),
    )
    expect(labelNode).toBeTruthy()
    expect(labelNode!.props.wrap).toBe(true)
    expect(labelNode!.props.grow).toBe(1)
    expect(labelNode!.props.minW).toBe(0)
    expect(labelNode!.props.shrink).toBe(true)
    // Risky marker lives in the gutter, not the label.
    expect(collectTexts(tree).join("\n")).toContain("[1] !")
    // Every growing text wraps and can shrink to minW 0.
    for (const n of allNodes(tree).filter((n) => n.type === "text")) {
      if (n.props?.grow === 1) {
        expect(n.props.wrap).toBe(true)
        expect(n.props.minW).toBe(0)
      }
    }
    // Header-action row (segmented + Snooze/Dismiss) wraps onto a second line if needed.
    const segRows = allNodes(tree).filter(
      (n) => n.type === "row" && (n.children ?? []).some((c: any) => c?.__node && c.type === "segmented"),
    )
    expect(segRows.length).toBeGreaterThan(0)
    expect(segRows[0]!.props.wrap).toBe(true)
    const seg = allNodes(tree).find((n) => n.type === "segmented" && n.props?.key === "tabs")!
    expect(seg.props.shrink).toBe(true)
    expect(seg.props.minW).toBe(0)
    // Composer field grows with minW 0; Send does not shrink.
    const field = findField(tree, "Ask, refine, or add context…")!
    expect(field.props.grow).toBe(1)
    expect(field.props.minW).toBe(0)
    const send = buttons.find((b) => b.props.text === "Send" && b.props.key === "chat-send")
    expect(send?.props.shrink).toBe(false)
  })

  test("soft break chunks by code point and never splits surrogate pairs", async () => {
    const token = "x".repeat(27) + "\u{1F600}\u{1F600}\u{1F600}"
    const h = await loadBundle({
      snapshot: makeSnapshot({ open: [makeItem({ options: [token, "Keep"], recommended: undefined })] }),
    })
    const tree = h.render()
    const node = allNodes(tree).find((n) => n.type === "text" && String(n.content ?? "").includes("\u{1F600}"))
    expect(node).toBeTruthy()
    expect(String(node!.content)).toBe("x".repeat(27) + "\u{1F600} \u{1F600}\u{1F600}")
  })

  test("discuss you-message and inbox rows carry wrap props", async () => {
    const longText = "please-explain-this-extremely-long-unspaced-token-in-detail-now"
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem({ id: "x1", title: "A very long inbox title that must wrap instead of overflowing the panel" })],
        chat: [{ id: "y1", kind: "you", itemID: "x1", text: longText, at: 1, status: "answered" }],
      }),
    })
    expect(h.clickSegmentedLabel("Discuss")).toBe(true)
    const dTree = h.render()
    const youNode = allNodes(dTree).find((n) => n.type === "text" && String(n.content ?? "").includes("please-explain-this-extremel"))
    expect(youNode).toBeTruthy()
    // Display-only soft break inserted inside the long token.
    expect(String(youNode!.content)).not.toBe(longText)
    expect(youNode!.props.wrap).toBe(true)
    expect(h.clickSegmentedLabel("Inbox")).toBe(true)
    const iTree = h.render()
    const rows = allNodes(iTree).filter(
      (n) => n.type === "row" && typeof n.props.onPress === "function" && collectTexts(n).join("\n").includes("very long inbox title"),
    )
    expect(rows.length).toBeGreaterThan(0)
    const labelNode = allNodes(rows[0]!).find((n) => n.type === "text" && String(n.content ?? "").includes("very long inbox title"))
    expect(labelNode).toBeTruthy()
    expect(labelNode!.props.wrap).toBe(true)
    expect(labelNode!.props.grow).toBe(1)
    expect(labelNode!.props.minW).toBe(0)
  })
})

// ---------- (b) bundle audit ----------

describe("bundle audit", () => {
  test("size, requires, and VM-forbidden constructs", () => {
    expect(bundleExists()).toBe(true)
    const code = readFileSync(INIT_JS, "utf8")
    expect(Buffer.byteLength(code)).toBeLessThan(2 * 1024 * 1024)
    const specs = [...code.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]!)
    for (const s of specs) expect(s.startsWith("@opencode/") || s.startsWith("@rune/")).toBe(true)
    expect(/\.#[A-Za-z_$]/.test(code)).toBe(false) // this.#x private access
    expect(/^\s*#[A-Za-z_$][\w$]*\s*[=;(]/m.test(code)).toBe(false) // #x declaration
    expect(/\bSymbol\s*\(/.test(code)).toBe(false)
    expect(/\bSymbol\./.test(code)).toBe(false)
    expect(/\benum\s+[A-Za-z_$]/.test(code)).toBe(false)
    expect(/\(\?<[=!]/.test(code)).toBe(false) // regex lookbehind
    // VM insurance: constructs 0 built-in packs use must not reach the bundle.
    expect(code).not.toContain(".finally(")
    expect(code).not.toContain(".trimEnd(")
    expect(code).not.toContain("Number.isInteger")
    expect(code).not.toContain("Number.isFinite")
    expect(code).not.toContain("instanceof")
  })
})

// ---------- (c) stale-bundle guard ----------

function tokenizeShell(s: string): string[] {
  const out: string[] = []
  let cur = ""
  let quote: string | null = null
  for (const ch of s) {
    if (quote) { if (ch === quote) quote = null; else cur += ch }
    else if (ch === '"' || ch === "'") quote = ch
    else if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = "" } }
    else cur += ch
  }
  if (cur) out.push(cur)
  return out
}

describe("stale-bundle guard", () => {
  test("rebuilding via package.json build:gui matches committed gui/init.js byte-for-byte", () => {
    expect(bundleExists()).toBe(true)
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
    const script: string = pkg.scripts?.["build:gui"] ?? ""
    const tokens = tokenizeShell(script)
    expect(tokens[0]).toBe("bun")
    expect(tokens[1]).toBe("build")
    const tmpDir = join(ROOT, "tmp", "gui-rune-stale-check")
    mkdirSync(tmpDir, { recursive: true })
    const outPath = join(tmpDir, "init.js")
    const args: string[] = []
    for (let i = 2; i < tokens.length; i++) {
      const t = tokens[i]!
      if (t.startsWith("--outfile=") || t === "--outfile") { if (t === "--outfile") i++; continue }
      args.push(t)
    }
    args.push(`--outfile=${outPath}`)
    let equal = false
    try {
      const proc = (Bun as any).spawnSync(["bun", "build", ...args], { cwd: ROOT })
      expect(proc.exitCode).toBe(0)
      const rebuilt = readFileSync(outPath)
      const committed = readFileSync(INIT_JS)
      equal = rebuilt.equals(committed)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
    expect(equal).toBe(true)
  })
})

describe("review regressions", () => {
  test("irreversible decision option: first click no RPC, Confirm sends", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem({ kind: "decision", reversible: false, options: ["Deploy it", "Hold off"], recommended: undefined })],
      }),
    })
    expect(await h.click("Deploy it")).toBe(true)
    expect(h.server.callsFor("answer").length).toBe(0)
    expect(h.texts().join("\n")).toContain("Confirm action")
    expect(await h.click("Confirm")).toBe(true)
    expect(h.server.callsFor("answer")[0].input).toMatchObject({ answer: "Deploy it", typed: false })
  })

  test("irreversible ack button: first click no RPC, Confirm sends typed:false", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem({ kind: "ack", reversible: false, options: ["Acknowledge"], recommended: undefined })],
      }),
    })
    expect(await h.click("Acknowledge (silent)")).toBe(true)
    expect(h.server.callsFor("answer").length).toBe(0)
    expect(h.texts().join("\n")).toContain("Confirm action")
    expect(await h.click("Confirm")).toBe(true)
    expect(h.server.callsFor("answer")[0].input).toMatchObject({ answer: "Acknowledge", typed: false })
  })

  test("session switch clears both drafts", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem()] }) })
    const custom = findField(h.render(), "Type your decision or comment")!.props.editor
    custom.SetText("custom draft")
    expect(h.clickSegmentedLabel("Discuss")).toBe(true)
    const chat = findField(h.render(), "Ask, refine, or add context…")!.props.editor
    chat.SetText("chat draft")
    h.setSession({ id: "sess-2", serverId: "local", directory: "/proj2", title: "Session 2" })
    await h.flush()
    expect(custom.Text()).toBe("")
    expect(chat.Text()).toBe("")
  })

  test("focus change caused by a refresh clears drafts", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({ open: [makeItem({ id: "i1" }), makeItem({ id: "i2", title: "Second item" })] }),
    })
    const chat = findField(h.render(), "Ask, refine, or add context…")!.props.editor
    chat.SetText("draft for i1")
    h.setSnapshot(makeSnapshot({ open: [makeItem({ id: "i2", title: "Second item" })] }))
    h.emit("rpc.attention.changed", { sessionID: SESS, reason: "answered", itemID: "i1" })
    await h.flush()
    expect(chat.Text()).toBe("")
  })

  test("text typed while a chat send is in flight survives its success", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem()] }) })
    const editor = findField(h.render(), "Ask, refine, or add context…")!.props.editor
    h.server.hold("sendChat")
    editor.SetText("first message")
    editor.Submitted.Fire("first message")
    await h.flush()
    expect(h.server.callsFor("sendChat").length).toBe(1)
    editor.SetText("second draft")
    h.server.release("sendChat", { ok: true, messageID: "m1" })
    await h.flush()
    expect(editor.Text()).toBe("second draft")
    // Unchanged text is cleared on success.
    editor.SetText("final message")
    editor.Submitted.Fire("final message")
    await h.flush()
    expect(editor.Text()).toBe("")
  })

  test("background session B focus change does not wipe A's draft or pending confirm", async () => {
    const h = await loadBundle({
      snapshot: makeSnapshot({
        open: [makeItem({ id: "i1", options: ["Delete old data", "Keep both"], recommended: undefined })],
      }),
    })
    // Make session B previously-seen with its own focused item, then return to A.
    h.setSnapshot(makeSnapshot({
      sessionID: OTHER,
      open: [makeItem({ id: "b1", title: "B one" }), makeItem({ id: "b2", title: "B two" })],
    }))
    h.setSession({ id: OTHER, serverId: "local", directory: "/proj2", title: "Session 2" })
    await h.flush()
    h.setSession({ id: SESS, serverId: "local", directory: "/proj", title: "Session 1" })
    await h.flush()
    // In A: pending confirm (risky option) + typed chat draft.
    expect(await h.click("Delete old data")).toBe(true)
    expect(h.texts().join("\n")).toContain("Confirm action")
    const chat = findField(h.render(), "Ask, refine, or add context…")!.props.editor
    chat.SetText("draft in A")
    // B's focused item is answered elsewhere; the event refreshes B in the background.
    h.setSnapshot(makeSnapshot({ sessionID: OTHER, open: [makeItem({ id: "b2", title: "B two" })] }))
    h.emit("rpc.attention.changed", { sessionID: OTHER, reason: "answered", itemID: "b1" })
    await h.flush()
    expect(chat.Text()).toBe("draft in A")
    expect(h.texts().join("\n")).toContain("Confirm action")
    expect(h.server.callsFor("answer").length).toBe(0)
  })

  test("/attention-pause and /attention-resume with a session use its sessionID", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem()] }) })
    h.commands.get("pause").run()
    await h.flush()
    expect(h.server.callsFor("pause")[0].input).toMatchObject({ sessionID: SESS, action: "pause" })
    h.commands.get("resume").run()
    await h.flush()
    expect(h.server.callsFor("pause")[1].input).toMatchObject({ sessionID: SESS, action: "resume" })
  })

  test("/attention-pause and /attention-resume without a session use 'global', no session toast", async () => {
    const h = await loadBundle({ session: null })
    h.commands.get("pause").run()
    await h.flush()
    expect(h.server.callsFor("pause")[0].input).toMatchObject({ sessionID: "global", action: "pause" })
    h.commands.get("resume").run()
    await h.flush()
    expect(h.server.callsFor("pause")[1].input).toMatchObject({ sessionID: "global", action: "resume" })
    expect(JSON.stringify(h.calls.toasts)).not.toContain("Open a session")
  })

  test("/attention passes no sessionId when the session is only known from panel render props", async () => {
    const h = await loadBundle({ session: null })
    h.render({ sessionId: SESS, directory: "/proj" })
    h.commands.get("toggle").run()
    await h.flush()
    const last = h.calls.togglePanel[h.calls.togglePanel.length - 1]
    expect(last?.options).toBeUndefined()
  })

  test("/attention passes no sessionId when the session is only known from pill show props", async () => {
    const h = await loadBundle({ session: null })
    h.pill({ sessionId: SESS, directory: "/proj" })
    h.commands.get("toggle").run()
    await h.flush()
    const last = h.calls.togglePanel[h.calls.togglePanel.length - 1]
    expect(last?.options).toBeUndefined()
  })

  test("RoutedChanged undefined clears the render/pill session fallback", async () => {
    const h = await loadBundle({ session: null })
    const posted = () =>
      h.emit("rpc.attention.changed", { sessionID: SESS, reason: "posted", itemID: "x1", title: "Hi", urgency: "normal" })
    h.pill({ sessionId: SESS, directory: "/proj" })
    posted()
    await h.flush()
    const openedOnce = h.calls.openPanel.length
    expect(openedOnce).toBeGreaterThan(0)
    // Route somewhere, then to no session: the fallback must be forgotten.
    h.setSession({ id: SESS, serverId: "local", directory: "/proj", title: "S" })
    await h.flush()
    h.setSession(null)
    await h.flush()
    posted()
    await h.flush()
    expect(h.calls.openPanel.length).toBe(openedOnce)
  })

  test("/attention closing an open panel never toasts; listed-after does not toast", async () => {
    const h = await loadBundle({ session: null })
    h.calls.panelState.set("main", "visible")
    h.commands.get("toggle").run()
    await h.flush()
    expect(h.calls.toasts).toHaveLength(0)
    const h2 = await loadBundle({ session: null })
    h2.calls.panelState.set("main", "listed")
    h2.commands.get("toggle").run()
    await h2.flush()
    expect(h2.calls.toasts).toHaveLength(0)
  })

  test("/attention with no known session toggles without options, then toasts only if still closed", async () => {
    const h = await loadBundle({ session: null })
    h.commands.get("toggle").run()
    await h.flush()
    const last = h.calls.togglePanel[h.calls.togglePanel.length - 1]
    expect(last?.id).toBe("main")
    expect(last?.options).toBeUndefined()
    expect(JSON.stringify(h.calls.toasts)).toContain("Send a first message in this session, then open Attention.")
  })

  test("duplicate pause clicks send one RPC", async () => {
    const h = await loadBundle({ snapshot: makeSnapshot({ open: [makeItem()] }) })
    h.server.hold("pause")
    h.commands.get("pause").run()
    h.commands.get("pause").run()
    await h.flush()
    expect(h.server.callsFor("pause").length).toBe(1)
    h.server.release("pause", { ok: true, pause: null, message: "Paused" })
    await h.flush()
  })
})

afterEach(() => {})
