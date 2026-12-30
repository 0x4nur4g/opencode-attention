/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { testRender, useRenderer } from "@opentui/solid"
import type { InputRenderable } from "@opentui/core"
import { Show, createSignal, getOwner, onCleanup } from "solid-js"
import { subscribeChanged } from "../src/rpc.js"
import tuiPlugin from "../src/tui.js"
import type { ChatMessage, OtherSessionSummary, PauseState, PendingClose, QueueItem } from "../src/types.js"

const themeColor = "#ffffff"
const mockTheme: any = {
  text: {
    base: themeColor,
    muted: themeColor,
    faint: themeColor,
    feedback: {
      info: { base: themeColor },
      error: { base: themeColor },
      warning: { base: themeColor },
      success: { base: themeColor },
    },
  },
  background: {
    raised: { base: "#111111", high: "#222222", max: "#333333" },
  },
  border: { base: "#444444" },
}

function makeItem(overrides: Partial<QueueItem> & { id: string; title: string }): QueueItem {
  return {
    sessionID: "s1",
    rootSessionID: "s1",
    kind: "decision",
    urgency: "normal",
    plainSummary: "Summary",
    details: "",
    options: ["Yes", "No"],
    allowCustom: true,
    status: "open",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

interface HarnessOptions {
  initialOpen: QueueItem[]
  /** Whether host `pane.focus.left` exists and focuses the normal chat prompt. */
  hostPaneFocusLeftMode?: "full" | "pane-only" | "unavailable"
  otherSessions?: OtherSessionSummary[]
  staleOtherCount?: number
  sessionTitles?: Record<string, string>
  panelWidth?: number
  height?: number
  renderWidth?: number
  panelOpen?: boolean
  mountFooter?: boolean
  pendingClose?: PendingClose | null
  chat?: ChatMessage[]
  options?: Record<string, unknown>
  blurChatOnClose?: boolean
  onBeforeSnapshot?: () => Promise<void> | void
  useSubscribe?: boolean
  panelSessionID?: string
  routedSessionID?: string
  pause?: PauseState | null
}

async function mountHarness(opts: HarnessOptions) {
  let openItems = [...opts.initialOpen]
  const closedItems: QueueItem[] = []
  const otherSessions = [...(opts.otherSessions ?? [])]
  let staleOtherCount = opts.staleOtherCount ?? 0
  const clearStaleCalls: Array<{ sessionID: string; maxAgeMs?: number }> = []
  let chatMessages: ChatMessage[] = [...(opts.chat ?? [])]
  let currentPause: PauseState | null = opts.pause ?? null
  const pauseCalls: Array<{ sessionID: string; action: string; minutes?: number; reason?: string }> = []
  const snapshotSessionIDs: string[] = []
  const dataHandlers = new Map<string, (ev: any) => void>()
  let subscribeCalls = 0
  // ponytail: controllable async-iterable SSE stream for reconnect tests.
  function makeStream() {
    const queue: any[] = []
    let failure: unknown
    let finished = false
    let wake: (() => void) | undefined
    const signalWait = () => {
      const w = wake
      wake = undefined
      w?.()
    }
    return {
      iterable: {
        [Symbol.asyncIterator]() {
          return {
            async next(): Promise<any> {
              for (;;) {
                if (queue.length > 0) return { done: false, value: queue.shift() }
                if (failure !== undefined) throw failure
                if (finished) return { done: true, value: undefined }
                await new Promise<void>((resolve) => {
                  wake = resolve
                })
              }
            },
            async return(): Promise<any> {
              finished = true
              signalWait()
              return { done: true, value: undefined }
            },
          }
        },
      },
      push(ev: any) {
        queue.push(ev)
        signalWait()
      },
      fail(err: unknown) {
        failure = err
        signalWait()
      },
      end() {
        finished = true
        signalWait()
      },
    }
  }
  let currentStream: ReturnType<typeof makeStream> | undefined
  let changedCb: ((ev: any) => void) | undefined
  let panelSlot: ((panel: any) => any) | undefined
  let footerSlot: ((panel: any) => any) | undefined
  let chatInput: InputRenderable | undefined
  let hostPanelWrapper: any
  const [panelOpen, setPanelOpen] = createSignal(opts.panelOpen ?? true)
  let closeCalls = 0
  const layers: Array<() => any> = []
  const dispatched: string[] = []
  const answerCalls: Array<{ sessionID: string; itemID: string; answer: string; typed?: boolean }> = []
  const toasts: Array<{ title?: string; message?: string }> = []
  const dismissCalls: Array<{ sessionID: string; itemID: string; reason?: string }> = []
  const sendChatCalls: Array<{ sessionID: string; itemID: string; text: string; explainSimply?: boolean }> = []
  const [panelFocused, setPanelFocused] = createSignal(false)
  const [presentation, setPresentation] = createSignal<"panel" | "fullscreen">("panel")

  const mode = opts.hostPaneFocusLeftMode ?? "full"

  const tr = await testRender(() => {
    const renderer = useRenderer()
    const ctx: any = {
      options: { autoOpenPanel: true, notifyOnArrival: false, ...opts.options },
      location: { directory: "/tmp" },
      renderer,
      theme: mockTheme,
      client: {
        rpc: () => ({
          snapshot: async (args: { sessionID: string }) => {
            snapshotSessionIDs.push(args?.sessionID ?? "s1")
            await opts.onBeforeSnapshot?.()
            return {
              sessionID: "s1",
              open: openItems,
              closed: closedItems,
              chat: chatMessages,
              pendingClose: opts.pendingClose ?? null,
              pause: currentPause,
              liveActivity: {},
              otherSessions,
              staleOtherCount,
              now: Date.now(),
            }
          },
          clearStale: async (args: { sessionID: string; maxAgeMs?: number }) => {
            clearStaleCalls.push(args)
            const cleared = staleOtherCount
            staleOtherCount = 0
            changedCb?.({ data: { sessionID: args.sessionID, reason: "withdrawn" } })
            return { cleared }
          },
          answer: async ({ itemID, answer }: { itemID: string; answer: string }) => {
            answerCalls.push({ sessionID: "s1", itemID, answer })
            const idx = openItems.findIndex((i) => i.id === itemID)
            if (idx < 0) return { ok: false, error: "not found" }
            const [item] = openItems.splice(idx, 1)
            closedItems.unshift({ ...item!, status: "answered", answer })
            return { ok: true, silent: item!.kind === "ack" }
          },
          batchAck: async () => {
            const acks = openItems.filter((i) => i.kind === "ack" && i.reversible !== false)
            openItems = openItems.filter((i) => !(i.kind === "ack" && i.reversible !== false))
            for (const a of acks) closedItems.unshift({ ...a, status: "answered", answer: "Acknowledge", silentAck: true })
            return { acked: acks.length, errors: [] }
          },
          pause: async (args: { sessionID: string; action: string; minutes?: number; reason?: string }) => {
            pauseCalls.push(args)
            if (args.action === "resume") {
              currentPause = null
              return { ok: true, pause: null, message: "Attention resumed." }
            }
            if (args.action === "pause") {
              const minutes = args.minutes ?? 30
              const now = Date.now()
              currentPause = { until: now + minutes * 60000, pausedAt: now, durationMinutes: minutes }
              return { ok: true, pause: currentPause, message: "Attention paused." }
            }
            return { ok: true, pause: currentPause, message: currentPause ? "Paused." : "Not paused." }
          },
          dismiss: async ({ itemID }: { itemID: string }) => {
            dismissCalls.push({ sessionID: "s1", itemID })
            openItems = openItems.filter((i) => i.id !== itemID)
            return { ok: true }
          },
          sendChat: async (args: { sessionID: string; itemID: string; text: string; explainSimply?: boolean }) => {
            sendChatCalls.push(args)
            return { ok: true }
          },
          events: {
            on: (_name: string, cb: any) => {
              changedCb = cb
              return () => {}
            },
            ...(opts.useSubscribe
              ? {
                  subscribe: (_name: string, _opts: any) => {
                    subscribeCalls += 1
                    currentStream = makeStream()
                    return currentStream.iterable
                  },
                }
              : {}),
          },
        }),
      },
      data: {
        on: (type: string, cb: (ev: any) => void) => {
          dataHandlers.set(type, cb)
          return () => {
            if (dataHandlers.get(type) === cb) dataHandlers.delete(type)
          }
        },
        session: {
          get: (sessionID: string) => ({
            location: { directory: "/tmp" },
            ...(opts.sessionTitles?.[sessionID] ? { title: opts.sessionTitles[sessionID] } : {}),
          }),
          sync: async () => {},
          family: () => ["s1"],
          permission: { list: () => [] },
          form: { list: () => [] },
        },
        location: { default: () => ({ directory: "/tmp" }) },
      },
      attention: { notify: async () => ({ ok: true, notification: false, sound: false }) },
      keymap: {
        layer: (factory: () => any) => {
          layers.push(factory)
          if (getOwner()) {
            onCleanup(() => {
              const i = layers.indexOf(factory)
              if (i >= 0) layers.splice(i, 1)
            })
          }
        },
        commands: () => (mode === "unavailable" ? [] : [{ id: "pane.focus.left", run: () => {} }]),
        dispatch: (id: string) => {
          dispatched.push(id)
          if (id === "pane.focus.left") {
            setPanelFocused(false)
            if (mode === "full") chatInput?.focus()
          }
        },
      },
      ui: {
        toast: { show: (spec: any) => { toasts.push(spec) } },
        dialog: { confirm: async () => true, prompt: async () => "" },
        router: { current: () => ({ type: "session", sessionID: opts.routedSessionID ?? "s1" }), navigate: () => {} },
        panel: {
          current: () => panelOpen() ? ({ name: "attention.panel", sessionID: opts.panelSessionID ?? "s1" }) : undefined,
          open: () => {
            setPanelOpen(true)
            return true
          },
          close: () => {
            closeCalls += 1
            if (opts.blurChatOnClose && chatInput?.focused) chatInput.blur()
            setPanelOpen(false)
            setPanelFocused(false)
          },
        },
        slot: (claim: any) => {
          if (claim.append === "session.panel") panelSlot = claim.render
          if (claim.append === "prompt.footer.status") footerSlot = claim.render
          return () => {}
        },
      },
    }

    tuiPlugin.setup(ctx)

    const panelInput = {
      name: "attention.panel",
      sessionID: opts.panelSessionID ?? "s1",
      width: opts.panelWidth ?? 50,
      get presentation() {
        return presentation()
      },
      get focused() {
        return panelFocused()
      },
      focus: () => {
        setPanelFocused(true)
        // Simulate host panel container taking OpenTUI focus (blurring main chat input)
        if (chatInput?.focused) chatInput.blur()
        hostPanelWrapper?.focus?.()
      },
      close: () => {
        closeCalls += 1
        if (opts.blurChatOnClose && chatInput?.focused) chatInput.blur()
        setPanelOpen(false)
        setPanelFocused(false)
      },
      toggleFullscreen: () => setPresentation((p) => (p === "fullscreen" ? "panel" : "fullscreen")),
    }

    return (
      <box flexDirection="row" width="100%" height="100%">
        <box
          flexDirection="column"
          width={opts.renderWidth === undefined ? 30 : Math.max(0, opts.renderWidth - (opts.panelWidth ?? opts.renderWidth))}
          height="100%"
        >
          <input
            ref={(el) => {
              chatInput = el
            }}
            value=""
            placeholder="Normal chat"
          />
          {opts.mountFooter ? footerSlot?.({ sessionID: "s1" }) : null}
        </box>
        <box
          ref={(el) => {
            hostPanelWrapper = el
          }}
          focusable
          flexDirection="column"
          flexGrow={1}
          height="100%"
        >
          <Show when={panelOpen()}>{panelSlot?.(panelInput)}</Show>
        </box>
      </box>
    )
  }, { width: opts.renderWidth ?? 100, height: opts.height ?? 30 })

  // Start with user focused in normal chat prompt (the realistic starting state)
  chatInput?.focus()
  await tr.renderOnce()
  await Bun.sleep(25)
  await tr.renderOnce()

  const runPanelCommand = (id: string) => {
    for (const factory of layers) {
      const layer = factory()
      if (layer.enabled && !layer.enabled()) continue
      const cmd = (layer.commands ?? []).find((c: any) => c.id === id)
      if (cmd) return cmd.run()
    }
    return undefined
  }

  const registeredBind = (id: string): string | undefined => {
    for (const factory of layers) {
      const cmd = (factory().commands ?? []).find((c: any) => c.id === id)
      if (cmd) return cmd.bind
    }
    return undefined
  }

  return {
    tr,
    get chatInput() {
      return chatInput!
    },
    get openItems() {
      return openItems
    },
    setOpenItems(next: QueueItem[]) {
      openItems = next
    },
    get panelFocused() {
      return panelFocused()
    },
    get panelOpen() {
      return panelOpen()
    },
    get closeCalls() {
      return closeCalls
    },
    resetCloseCalls() {
      closeCalls = 0
    },
    get presentation() {
      return presentation()
    },
    setPresentation,
    dispatched,
    clearStaleCalls,
    pauseCalls,
    setPause(next: PauseState | null) {
      currentPause = next
    },
    answerCalls,
    toasts,
    dismissCalls,
    sendChatCalls,
    emitChanged(data: Record<string, unknown>) {
      changedCb?.({ data })
    },
    snapshotSessionIDs,
    resetSnapshotCalls() {
      snapshotSessionIDs.length = 0
    },
    setChat(next: ChatMessage[]) {
      chatMessages = next
    },
    get subscribeCalls() {
      return subscribeCalls
    },
    failStream(err: unknown) {
      currentStream?.fail(err)
    },
    endStream() {
      currentStream?.end()
    },
    pushStreamEvent(data: Record<string, unknown>) {
      currentStream?.push({ data })
    },
    emitServerConnected() {
      dataHandlers.get("server.connected")?.({ type: "server.connected" })
    },
    async clickInPanel() {
      // Click inside the panel header area on the right pane (x=40, y=2)
      await tr.mockMouse.click(40, 2)
      await tr.renderOnce()
    },
    async clickTab(tab: "Decision" | "Discuss") {
      const lines = tr.captureCharFrame().split("\n")
      const row = lines.findIndex((line) => line.includes("Decision") && line.includes("Discuss"))
      if (row < 0) throw new Error("Focus tab row is not visible")
      const column = lines[row]!.indexOf(tab) + Math.floor(tab.length / 2)
      await tr.mockMouse.click(column, row)
      await tr.renderOnce()
    },
    async clickText(text: string) {
      const lines = tr.captureCharFrame().split("\n")
      const row = lines.findIndex((line) => line.includes(text))
      if (row < 0) throw new Error(`Text is not visible: ${text}`)
      const column = lines[row]!.indexOf(text) + Math.floor(text.length / 2)
      await tr.mockMouse.click(column, row)
      await tr.renderOnce()
    },
    runPanelCommand,
    registeredBind,
    dispose() {
      tr.dispose()
    },
  }
}

describe("TUI attention focus return", () => {
  test("footer badge shows the local count without an other suffix", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "local", title: "Local decision" })],
      otherSessions: [],
      panelOpen: false,
      mountFooter: true,
    })
    try {
      const frame = h.tr.captureCharFrame()
      expect(frame).toContain("● Attention: 1")
      expect(frame).not.toContain("other")
    } finally {
      h.dispose()
    }
  })

  test("footer badge separates local and other counts and opens Focus when clicked", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "local", title: "Local decision" })],
      otherSessions: [
        { sessionID: "other-a", title: "Other session A", openCount: 2, blockingCount: 0 },
        { sessionID: "other-b", title: "Other session B", openCount: 1, blockingCount: 0 },
      ],
      panelOpen: false,
      mountFooter: true,
    })
    try {
      let frame = h.tr.captureCharFrame()
      expect(frame).toContain("● Attention: 1 (+3 other)")
      expect(frame).not.toContain("Attention: 4")
      expect(frame).not.toContain("4 (+3 other)")

      const lines = frame.split("\n")
      const badgeRow = lines.findIndex((line) => line.includes("Attention:"))
      expect(badgeRow).toBeGreaterThanOrEqual(0)
      const badgeColumn = lines[badgeRow]!.indexOf("Attention:") + 2
      await h.tr.mockMouse.click(badgeColumn, badgeRow)
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.panelOpen).toBe(true)
      frame = h.tr.captureCharFrame()
      expect(frame).toContain("Local decision")
      expect(frame).not.toContain("OTHER SESSIONS")
    } finally {
      h.dispose()
    }
  })

  test("footer badge shows other-only count and opens Inbox when clicked", async () => {
    const h = await mountHarness({
      initialOpen: [],
      otherSessions: [
        { sessionID: "other-a", title: "Other session A", openCount: 2, blockingCount: 0 },
        { sessionID: "other-b", title: "Other session B", openCount: 1, blockingCount: 0 },
      ],
      panelOpen: false,
      mountFooter: true,
    })
    try {
      let frame = h.tr.captureCharFrame()
      expect(frame).toContain("● Attention: 3 other")
      expect(frame).not.toContain("3 (+3 other)")
      expect(frame).not.toContain("(+3 other)")

      const lines = frame.split("\n")
      const badgeRow = lines.findIndex((line) => line.includes("Attention:"))
      expect(badgeRow).toBeGreaterThanOrEqual(0)
      const badgeColumn = lines[badgeRow]!.indexOf("Attention:") + 2
      await h.tr.mockMouse.click(badgeColumn, badgeRow)
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.panelOpen).toBe(true)
      frame = h.tr.captureCharFrame()
      expect(frame).toContain("OTHER SESSIONS")
      expect(frame).toContain("Other session A")
      expect(frame).toContain("Other session B")
      expect(frame).not.toContain("You're all caught up")
    } finally {
      h.dispose()
    }
  })

  test("stays in panel after answering 1 of 2 items, then returns focus to normal chat once answered and empty", async () => {
    const h = await mountHarness({
      initialOpen: [
        makeItem({ id: "q1", title: "First decision" }),
        makeItem({ id: "q2", title: "Second decision" }),
      ],
      hostPaneFocusLeftMode: "full",
    })
    try {
      expect(h.chatInput.focused).toBe(true)
      expect(h.panelFocused).toBe(false)

      // User clicks into panel to interact
      await h.clickInPanel()
      expect(h.panelFocused).toBe(true)
      expect(h.chatInput.focused).toBe(false)

      // Answer item 1 of 2 -> queue is NOT empty yet, focus stays in Attention panel
      h.runPanelCommand("attention.option.1")
      await Bun.sleep(50)
      await h.tr.renderOnce()
      expect(h.openItems.map((i) => i.id)).toEqual(["q2"])
      expect(h.panelFocused).toBe(true)
      expect(h.panelOpen).toBe(true)
      expect(h.closeCalls).toBe(0)
      expect(h.dispatched).toEqual([])

      // Answer item 2 of 2 (last item) -> queue is now empty, focus returns to normal chat!
      h.runPanelCommand("attention.option.1")
      await Bun.sleep(60)
      await h.tr.renderOnce()
      expect(h.openItems).toHaveLength(0)
      expect(h.panelOpen).toBe(false)
      expect(h.closeCalls).toBe(1)
      expect(h.dispatched).toContain("pane.focus.left")
      expect(h.panelFocused).toBe(false)
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("falls back to saved normal chat prompt even when pane.focus.left only shifts pane state or is unavailable, and host wrapper never poisons saved focus", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "only-one", title: "Only question" })],
      hostPaneFocusLeftMode: "pane-only",
    })
    try {
      expect(h.chatInput.focused).toBe(true)

      // Click inside panel TWICE: first click moves focus to hostPanelWrapper (an ancestor of panelRoot),
      // second click must NOT overwrite lastChatFocus with hostPanelWrapper!
      await h.clickInPanel()
      await h.clickInPanel()
      expect(h.panelFocused).toBe(true)
      expect(h.chatInput.focused).toBe(false)

      // Answer the last item: host pane.focus.left clears panelFocused but does NOT call chatInput.focus(),
      // so our fallback must restore focus directly to chatInput!
      h.runPanelCommand("attention.option.1")
      await Bun.sleep(60)
      await h.tr.renderOnce()
      expect(h.openItems).toHaveLength(0)
      expect(h.panelOpen).toBe(false)
      expect(h.closeCalls).toBe(1)
      expect(h.panelFocused).toBe(false)
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("returns focus to normal chat when DISCUSS auto-close answers the last open item via server event", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "chat-item", title: "Discuss item" })],
      hostPaneFocusLeftMode: "full",
    })
    try {
      await h.clickInPanel()
      expect(h.panelFocused).toBe(true)

      // Simulate server auto-closing the item from DISCUSS after 5s countdown
      h.setOpenItems([])
      h.emitChanged({ sessionID: "s1", reason: "answered", itemID: "chat-item" })
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.dispatched).toContain("pane.focus.left")
      expect(h.panelOpen).toBe(false)
      expect(h.closeCalls).toBe(1)
      expect(h.panelFocused).toBe(false)
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("batchAck clearing all remaining FYIs exits fullscreen if set and returns focus to normal chat", async () => {
    const h = await mountHarness({
      initialOpen: [
        makeItem({ id: "ack-1", kind: "ack", title: "FYI 1", options: ["Acknowledge"] }),
        makeItem({ id: "ack-2", kind: "ack", title: "FYI 2", options: ["Acknowledge"] }),
      ],
      hostPaneFocusLeftMode: "full",
    })
    try {
      await h.clickInPanel()
      h.setPresentation("fullscreen")
      expect(h.presentation).toBe("fullscreen")

      h.runPanelCommand("attention.batch-ack")
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.openItems).toHaveLength(0)
      expect(h.presentation).toBe("panel")
      expect(h.panelOpen).toBe(false)
      expect(h.closeCalls).toBe(1)
      expect(h.panelFocused).toBe(false)
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("clicking an option button directly on the last item returns focus to normal chat", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "click-last", title: "Click me", options: ["Approve now"] })],
      hostPaneFocusLeftMode: "full",
    })
    try {
      expect(h.chatInput.focused).toBe(true)
      const frame = h.tr.captureCharFrame()
      const lines = frame.split("\n")
      const optionRow = lines.findIndex((line) => line.includes("[1]") && line.includes("Approve now"))
      expect(optionRow).toBeGreaterThan(0)
      const optionCol = lines[optionRow]!.indexOf("[1]") + 2

      // Click directly on "[1] Approve now" from normal chat
      await h.tr.mockMouse.click(optionCol, optionRow)
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.openItems).toHaveLength(0)
      expect(h.panelOpen).toBe(false)
      expect(h.closeCalls).toBe(1)
      expect(h.dispatched).toContain("pane.focus.left")
      expect(h.panelFocused).toBe(false)
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("does not dispatch pane.focus.left when item is answered externally while user is already in normal chat", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "ext-1", title: "External item" })],
      hostPaneFocusLeftMode: "full",
    })
    try {
      expect(h.chatInput.focused).toBe(true)
      expect(h.panelFocused).toBe(false)

      h.setOpenItems([])
      h.emitChanged({ sessionID: "s1", reason: "answered", itemID: "ext-1" })
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.panelOpen).toBe(false)
      expect(h.closeCalls).toBe(1)
      expect(h.dispatched).toEqual([])
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("renders a quiet Dismiss (D) action on a normal open item", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "normal-1", title: "Normal decision" })],
      hostPaneFocusLeftMode: "full",
    })
    try {
      const frame = h.tr.captureCharFrame()
      expect(frame).toContain("Dismiss (D)")
    } finally {
      h.dispose()
    }
  })

  test("running attention.dismiss dismisses a normal open item and returns focus to normal chat when it is the last item", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "dismiss-last", title: "Dismissable decision" })],
      hostPaneFocusLeftMode: "full",
    })
    try {
      await h.clickInPanel()
      expect(h.panelFocused).toBe(true)
      expect(h.chatInput.focused).toBe(false)

      h.runPanelCommand("attention.dismiss")
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.openItems).toHaveLength(0)
      expect(h.panelOpen).toBe(false)
      expect(h.closeCalls).toBe(1)
      expect(h.dispatched).toContain("pane.focus.left")
      expect(h.panelFocused).toBe(false)
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("returns focus to normal chat when the last open item is auto-withdrawn via server event while focused in panel", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "withdraw-last", title: "Withdrawn item" })],
      hostPaneFocusLeftMode: "full",
    })
    try {
      await h.clickInPanel()
      expect(h.panelFocused).toBe(true)
      expect(h.chatInput.focused).toBe(false)

      h.setOpenItems([])
      h.emitChanged({ sessionID: "s1", reason: "withdrawn", itemID: "withdraw-last" })
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.dispatched).toContain("pane.focus.left")
      expect(h.panelOpen).toBe(false)
      expect(h.closeCalls).toBe(1)
      expect(h.panelFocused).toBe(false)
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("keeps Focus compact at 56 columns with many other sessions", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "quiet", title: "A quiet question", urgency: "low" })],
      otherSessions: Array.from({ length: 15 }, (_, index) => ({
        sessionID: `ses_fixture_${index + 1}`,
        title: `Other task ${index + 1}`,
        openCount: 1,
        blockingCount: index % 3 === 0 ? 1 : 0,
      })),
      panelWidth: 56,
      renderWidth: 56,
      height: 36,
    })
    try {
      const frame = h.tr.captureCharFrame()
      expect(frame).not.toContain("ses_")
      expect(frame).not.toContain("Elsewhere:")
      expect(frame).not.toMatch(/[┌┐└┘]/)
      expect(frame).toContain("1 open")
      expect(frame).not.toContain("blocking")
      expect(frame).toContain("Inbox (15)")
      expect(frame).toContain("›")
      expect(frame).toContain("Ask, refine, or add context…")
      expect(frame).toContain("Send")
      expect(frame).toContain("Decision")
      expect(frame).toContain("Discuss")

      await h.clickInPanel()
      // The panel command mimics Tab while the composer is not focused.
      h.runPanelCommand("attention.tab.toggle")
      await h.tr.renderOnce()
      const discussFrame = h.tr.captureCharFrame()
      const header = discussFrame.split("\n").find((line) => line.includes("Attention ·"))
      expect(header).toContain("Inbox (15)")
      expect(discussFrame).toContain("[e] Explain simply")
      expect(discussFrame).toContain("1-9 pick · c chat · e explain · s snooze · D dismiss")
      expect(discussFrame).toContain("Tab decision")

      const chipLines = discussFrame.split("\n").filter((line) =>
        ["[e] Explain simply", "What happens if I pick 1?", "Is this reversible?", "Check the code for this"].some(
          (label) => line.includes(label),
        ),
      )
      expect(chipLines.length).toBeGreaterThan(0)
      for (const line of chipLines) {
        expect(line).not.toMatch(/\]Explain|\?Is this|reversible\?Check/)
      }
    } finally {
      h.dispose()
    }
  })

  test("renders the recommended option with a left-only border", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "recommended", title: "Recommended option", recommended: 0 })],
    })
    try {
      const frame = h.tr.captureCharFrame()
      expect(frame).toMatch(/│\s+\[1\] ★ Yes/)
      expect(frame).not.toMatch(/[┌┐└┘]/)
    } finally {
      h.dispose()
    }
  })

  test("switches Decision and Discuss tabs by click and Tab, and resets on item changes", async () => {
    const h = await mountHarness({
      initialOpen: [
        makeItem({ id: "tab-1", title: "First tab item" }),
        makeItem({ id: "tab-2", title: "Second tab item" }),
        makeItem({ id: "tab-3", title: "Third tab item" }),
        makeItem({ id: "tab-4", title: "Fourth tab item" }),
        makeItem({ id: "tab-5", title: "Fifth tab item" }),
      ],
      height: 40,
    })
    const activeTabLine = (tab: "Decision" | "Discuss") => {
      const frame = h.tr.captureCharFrame()
      const line = frame.split("\n").find((row) => row.includes("Decision") && row.includes("Discuss"))
      expect(line).toContain(`▸ ${tab}`)
      return frame
    }
    try {
      await h.clickTab("Discuss")
      activeTabLine("Discuss")
      await h.clickTab("Decision")
      activeTabLine("Decision")
      expect(h.panelFocused).toBe(true)

      // The Tab binding is available while the panel is focused and the composer is not.
      h.runPanelCommand("attention.tab.toggle")
      await h.tr.renderOnce()
      activeTabLine("Discuss")
      h.runPanelCommand("attention.tab.toggle")
      await h.tr.renderOnce()
      activeTabLine("Decision")

      // Moving to the next item and jumping to an Inbox row both restore Decision.
      await h.clickTab("Discuss")
      h.runPanelCommand("attention.next")
      await h.tr.renderOnce()
      expect(activeTabLine("Decision")).toContain("Second tab item")

      await h.clickTab("Discuss")
      await h.clickText("Inbox")
      expect(h.tr.captureCharFrame()).toContain("NORMAL")
      await h.clickText("Third tab item")
      expect(activeTabLine("Decision")).toContain("Third tab item")

      // Answering and dismissing advance focus and leave the next item on Decision.
      await h.clickTab("Discuss")
      h.runPanelCommand("attention.option.1")
      await Bun.sleep(50)
      await h.tr.renderOnce()
      expect(activeTabLine("Decision")).toContain("Fourth tab item")

      await h.clickTab("Discuss")
      h.runPanelCommand("attention.dismiss")
      await Bun.sleep(50)
      await h.tr.renderOnce()
      expect(activeTabLine("Decision")).toContain("Fifth tab item")
      expect(h.answerCalls.map((call) => call.itemID)).toEqual(["tab-3"])
      expect(h.dismissCalls.map((call) => call.itemID)).toEqual(["tab-4"])
    } finally {
      h.dispose()
    }
  })

  test("sending from the composer and Explain simply automatically opens Discuss", async () => {
    const composer = await mountHarness({
      initialOpen: [makeItem({ id: "composer-item", title: "Composer item" })],
    })
    try {
      await composer.clickText("Ask, refine, or add context…")
      await composer.tr.mockInput.typeText("Please inspect this")
      composer.tr.mockInput.pressEnter()
      await Bun.sleep(50)
      await composer.tr.renderOnce()
      const line = composer.tr.captureCharFrame().split("\n").find((row) => row.includes("Decision") && row.includes("Discuss"))
      expect(line).toContain("▸ Discuss")
      expect(composer.sendChatCalls).toEqual([
        { sessionID: "s1", itemID: "composer-item", text: "Please inspect this" },
      ])
    } finally {
      composer.dispose()
    }

    const explain = await mountHarness({
      initialOpen: [makeItem({ id: "explain-item", title: "Explain item" })],
    })
    try {
      await explain.clickTab("Decision")
      explain.runPanelCommand("attention.explain")
      await Bun.sleep(50)
      await explain.tr.renderOnce()
      const line = explain.tr.captureCharFrame().split("\n").find((row) => row.includes("Decision") && row.includes("Discuss"))
      expect(line).toContain("▸ Discuss")
      expect(explain.sendChatCalls).toHaveLength(1)
      expect(explain.sendChatCalls[0]).toMatchObject({
        sessionID: "s1",
        itemID: "explain-item",
        explainSimply: true,
      })
    } finally {
      explain.dispose()
    }
  })

  test("pressing d from Discuss returns to Decision and expands Details", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "details-hotkey", title: "Details hotkey", details: "Details body visible" })],
    })
    try {
      await h.clickTab("Discuss")
      h.runPanelCommand("attention.details")
      await h.tr.renderOnce()
      const frame = h.tr.captureCharFrame()
      const tabs = frame.split("\n").find((line) => line.includes("Decision") && line.includes("Discuss"))
      expect(tabs).toContain("▸ Decision")
      expect(frame).toContain("Details body visible")
    } finally {
      h.dispose()
    }
  })

  test("renders every answer option above expanded Details", async () => {
    const h = await mountHarness({
      initialOpen: [
        makeItem({
          id: "options-before-details",
          title: "Options before details",
          details: "Expanded details body marker",
        }),
      ],
    })
    try {
      await h.clickTab("Decision")
      h.runPanelCommand("attention.details")
      await h.tr.renderOnce()
      const lines = h.tr.captureCharFrame().split("\n")
      const optionRows = ["[1]", "[2]", "[t]"].map((label) => lines.findIndex((line) => line.includes(label)))
      const detailsBodyRow = lines.findIndex((line) => line.includes("Expanded details body marker"))
      expect(optionRows.every((row) => row >= 0)).toBe(true)
      expect(detailsBodyRow).toBeGreaterThan(Math.max(...optionRows))
    } finally {
      h.dispose()
    }
  })

  test("shows recommended labels without suffix duplication but answers with the original text", async () => {
    for (const option of ["Use staging (Recommended)", "Use staging [Recommended]"]) {
      const h = await mountHarness({
        initialOpen: [makeItem({ id: `recommended-${option.length}`, title: "Deployment target", options: [option], recommended: 0 })],
      })
      try {
        const frame = h.tr.captureCharFrame()
        expect(frame).toContain("★")
        expect(frame).toContain("Use staging")
        expect(frame).not.toContain("(Recommended)")
        expect(frame).not.toContain("[Recommended]")

        const optionLines = frame.split("\n")
        const optionRow = optionLines.findIndex((line) => line.includes("[1]") && line.includes("Use staging"))
        expect(optionRow).toBeGreaterThanOrEqual(0)
        await h.tr.mockMouse.click(optionLines[optionRow]!.indexOf("[1]") + 2, optionRow)
        await Bun.sleep(50)
        await h.tr.renderOnce()
        expect(h.answerCalls[0]?.answer).toBe(option)
      } finally {
        h.dispose()
      }
    }
  })

  test("wraps long option text under its label rather than its numeric prefix", async () => {
    const h = await mountHarness({
      initialOpen: [
        makeItem({
          id: "wrapped-option",
          title: "Wrapped option",
          options: [
            "Review deployments only after the staging environment passes all integration tests and security checks",
          ],
        }),
      ],
      panelWidth: 56,
      renderWidth: 56,
      height: 30,
    })
    try {
      const lines = h.tr.captureCharFrame().split("\n")
      const firstLineIndex = lines.findIndex((line) => line.includes("[1]") && line.includes("Review"))
      const firstLine = lines[firstLineIndex]
      const labelColumn = firstLine?.indexOf("Review") ?? -1
      const continuation = lines.find((line) => line.includes("environment passes"))
      expect(firstLineIndex).toBeGreaterThanOrEqual(0)
      expect(continuation?.indexOf("environment")).toBe(labelColumn)
      expect(labelColumn).toBeGreaterThan(firstLine?.indexOf("[1]") ?? -1)
    } finally {
      h.dispose()
    }
  })

  test("aligns acknowledgement, recommended, risky, ordinary, and custom-answer labels", async () => {
    const h = await mountHarness({
      initialOpen: [
        makeItem({
          id: "prefix-columns",
          kind: "ack",
          title: "Prefix columns",
          options: ["Proceed now", "Delete production release", "Continue carefully"],
          recommended: 0,
        }),
      ],
    })
    try {
      const lines = h.tr.captureCharFrame().split("\n")
      const rows = [
        ["[a]", "Proceed"],
        ["[1] ★", "Proceed"],
        ["[2] !", "Delete"],
        ["[3]", "Continue"],
        ["[t]", "Add comment / override"],
      ] as const
      const labelColumns = rows.map(([prefix, label]) => {
        const line = lines.find((row) => row.includes(prefix) && row.includes(label))
        expect(line).toBeDefined()
        return line!.indexOf(label)
      })
      expect(labelColumns).toEqual(Array(rows.length).fill(labelColumns[0]))
    } finally {
      h.dispose()
    }
  })

  test("renders Details and Discuss replies as native Markdown and disposes cleanly", async () => {
    const h = await mountHarness({
      initialOpen: [
        makeItem({
          id: "markdown-item",
          title: "Markdown item",
          details: "### Section Title\n\n**Important** check `foo.ts`\n\n- First bullet",
        }),
      ],
      chat: [
        {
          id: "markdown-reply",
          kind: "assistant",
          itemID: "markdown-item",
          text: "### Reply Heading\n\nUse **staging** with `deploy.sh`",
          at: Date.now(),
        },
      ],
      height: 40,
    })
    try {
      await h.clickTab("Decision")
      h.runPanelCommand("attention.details")
      await h.tr.flush()
      const decisionFrame = h.tr.captureCharFrame()
      await h.clickTab("Discuss")
      await h.tr.flush()
      const discussFrame = h.tr.captureCharFrame()

      for (const text of ["Section Title", "Important", "foo.ts"]) {
        expect(decisionFrame).toContain(text)
      }
      for (const text of ["Reply Heading", "staging", "deploy.sh"]) {
        expect(discussFrame).toContain(text)
      }
      const renderedMarkdown = `${decisionFrame}\n${discussFrame}`
      expect(renderedMarkdown).not.toContain("###")
      expect(renderedMarkdown).not.toContain("**")
      expect(renderedMarkdown).not.toContain("`")
    } finally {
      await h.tr.dispose()
    }
  })

  test("keeps the composer and pinned tabs visible above overflowing Details at 56×36 and 56×24", async () => {
    const details = Array.from(
      { length: 50 },
      (_, index) => `### Detail ${index + 1}\nOverflow body line ${index + 1} with more content.`,
    ).join("\n\n")

    for (const height of [36, 24]) {
      const h = await mountHarness({
        initialOpen: [makeItem({ id: `overflow-${height}`, title: "Overflow item", details })],
        panelWidth: 56,
        renderWidth: 56,
        height,
      })
      try {
        await h.clickTab("Decision")
        h.runPanelCommand("attention.details")
        await h.tr.flush()

        const lines = h.tr.captureCharFrame().split("\n")
        const tabsRow = lines.findIndex((line) => line.includes("Decision") && line.includes("Discuss"))
        const titleRow = lines.findIndex((line) => line.includes("Overflow item"))
        const composerRow = lines.findIndex((line) => line.includes("Ask, refine, or add context"))
        expect(tabsRow).toBeGreaterThanOrEqual(0)
        expect(tabsRow).toBeLessThan(10)
        expect(titleRow).toBeGreaterThanOrEqual(0)
        expect(titleRow).toBeLessThan(10)
        expect(composerRow).toBeGreaterThanOrEqual(height - 5)
        expect(lines[composerRow]).toContain("Send")
      } finally {
        h.dispose()
      }
    }
  })

  test("allows option hotkeys from Discuss when its composer is not focused", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "discuss-hotkey", title: "Discuss hotkey", options: ["Approve", "Reject"] })],
    })
    try {
      expect(h.registeredBind("attention.tab.toggle")).toBe("tab")
      expect(h.registeredBind("attention.explain")).toBe("e")
      expect(h.registeredBind("attention.details")).toBe("d")
      expect(h.registeredBind("attention.option.2")).toBe("2")
      await h.clickTab("Discuss")
      expect(h.chatInput.focused).toBe(false)
      expect(h.runPanelCommand("attention.option.2")).not.toBe(false)
      await Bun.sleep(50)
      await h.tr.renderOnce()

      expect(h.answerCalls).toEqual([{ sessionID: "s1", itemID: "discuss-hotkey", answer: "Reject" }])
      expect(h.openItems).toHaveLength(0)
    } finally {
      h.dispose()
    }
  })

  test("keeps Impact's colon together and hides the pager on a closed Inbox item", async () => {
    const h = await mountHarness({
      initialOpen: [
        makeItem({
          id: "impact-item",
          title: "Impact item",
          impact: "Staging API pauses during rollout while checks run.",
        }),
        makeItem({ id: "still-open-1", title: "Still open one" }),
        makeItem({ id: "still-open-2", title: "Still open two" }),
      ],
      panelWidth: 56,
      renderWidth: 56,
      height: 36,
    })
    try {
      await h.clickInPanel()
      const decisionFrame = h.tr.captureCharFrame()
      expect(decisionFrame).toContain("Impact:")
      expect(decisionFrame).not.toMatch(/Impact\s*\n\s*:/)

      h.runPanelCommand("attention.option.1")
      await Bun.sleep(50)
      await h.tr.renderOnce()
      await h.clickText("Inbox")
      await h.clickText("Impact item")

      const closedFrame = h.tr.captureCharFrame()
      expect(closedFrame).toContain("Impact item")
      expect(closedFrame).toContain("2 open")
      expect(closedFrame).not.toContain("◂ 1/")
    } finally {
      h.dispose()
    }
  })

  test("shows the current session's blocking count in the header", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "blocking", title: "Needs attention", urgency: "blocking" })],
    })
    try {
      expect(h.tr.captureCharFrame()).toContain("· 1 blocking")
    } finally {
      h.dispose()
    }
  })

  test("Inbox resolves session titles and clears stale sessions", async () => {
    const h = await mountHarness({
      initialOpen: [],
      otherSessions: [
        { sessionID: "ses_resolved", title: "Raw session title", openCount: 2, blockingCount: 1 },
        { sessionID: "ses_fallback", title: "Fallback title", openCount: 1, blockingCount: 0 },
      ],
      staleOtherCount: 4,
      sessionTitles: { ses_resolved: "Resolved session title" },
    })
    try {
      await h.clickInPanel()
      h.runPanelCommand("attention.view")
      await h.tr.renderOnce()
      let frame = h.tr.captureCharFrame()
      expect(frame).toContain("Resolved session")
      expect(frame).toContain("Fallback title")
      expect(frame).not.toContain("ses_resolved")
      expect(frame).not.toContain("ses_fallback")
      expect(frame).toContain("[Clear 4 stale]")

      const row = frame.split("\n").findIndex((line) => line.includes("[Clear 4 stale]"))
      expect(row).toBeGreaterThanOrEqual(0)
      const column = frame.split("\n")[row]!.indexOf("[Clear") + 2
      await h.tr.mockMouse.click(column, row)
      await Bun.sleep(50)
      await h.tr.renderOnce()

      expect(h.clearStaleCalls).toEqual([{ sessionID: "s1" }])
      expect(h.panelOpen).toBe(true)
      expect(h.closeCalls).toBe(0)
      frame = h.tr.captureCharFrame()
      expect(frame).not.toContain("[Clear 4 stale]")
    } finally {
      h.dispose()
    }
  })

  test("Inbox shows and clears stale sessions when there are no other sessions", async () => {
    const h = await mountHarness({
      initialOpen: [],
      otherSessions: [],
      staleOtherCount: 4,
    })
    try {
      await h.clickInPanel()
      h.runPanelCommand("attention.view")
      await h.tr.renderOnce()
      let frame = h.tr.captureCharFrame()
      expect(frame).toContain("[Clear 4 stale]")

      const row = frame.split("\n").findIndex((line) => line.includes("[Clear 4 stale]"))
      expect(row).toBeGreaterThanOrEqual(0)
      const column = frame.split("\n")[row]!.indexOf("[Clear") + 2
      await h.tr.mockMouse.click(column, row)
      await Bun.sleep(50)
      await h.tr.renderOnce()

      expect(h.clearStaleCalls).toEqual([{ sessionID: "s1" }])
      expect(h.panelOpen).toBe(true)
      expect(h.closeCalls).toBe(0)
      frame = h.tr.captureCharFrame()
      expect(frame).not.toContain("[Clear 4 stale]")
    } finally {
      h.dispose()
    }
  })

  test("server withdrawal closes an unfocused emptying panel without disrupting normal chat focus", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "withdraw-unfocused", title: "Withdrawn item" })],
      hostPaneFocusLeftMode: "full",
    })
    try {
      expect(h.chatInput.focused).toBe(true)
      expect(h.panelFocused).toBe(false)

      h.setOpenItems([])
      h.emitChanged({ sessionID: "s1", reason: "withdrawn", itemID: "withdraw-unfocused" })
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.panelOpen).toBe(false)
      expect(h.closeCalls).toBe(1)
      expect(h.dispatched).toEqual([])
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("manually opening an already-empty queue does not immediately close the panel", async () => {
    const h = await mountHarness({ initialOpen: [], panelOpen: false })
    try {
      expect(h.panelOpen).toBe(false)
      h.runPanelCommand("attention.open")
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.panelOpen).toBe(true)
      expect(h.closeCalls).toBe(0)
    } finally {
      h.dispose()
    }
  })

  test("manually reopening after the last item auto-closes keeps the empty panel open", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "reopen-empty", title: "Last item" })],
    })
    try {
      await h.clickInPanel()
      h.runPanelCommand("attention.option.1")
      await Bun.sleep(60)
      await h.tr.renderOnce()
      expect(h.panelOpen).toBe(false)
      expect(h.closeCalls).toBe(1)

      h.resetCloseCalls()
      h.runPanelCommand("attention.open")
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.panelOpen).toBe(true)
      expect(h.closeCalls).toBe(0)
    } finally {
      h.dispose()
    }
  })

  test("autoCloseWhenEmpty false keeps the empty panel open and returns focus to chat", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "no-auto-close", title: "Keep panel open" })],
      options: { autoCloseWhenEmpty: false },
    })
    try {
      await h.clickInPanel()
      h.runPanelCommand("attention.option.1")
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.panelOpen).toBe(true)
      expect(h.closeCalls).toBe(0)
      expect(h.panelFocused).toBe(false)
      expect(h.chatInput.focused).toBe(true)
      expect(h.dispatched).toContain("pane.focus.left")
    } finally {
      h.dispose()
    }
  })

  test("restores normal chat focus if closing an unfocused panel drops focus off chat", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "drop-focus", title: "Withdrawn item" })],
      hostPaneFocusLeftMode: "pane-only",
      blurChatOnClose: true,
    })
    try {
      expect(h.chatInput.focused).toBe(true)
      expect(h.panelFocused).toBe(false)

      h.setOpenItems([])
      h.emitChanged({ sessionID: "s1", reason: "withdrawn", itemID: "drop-focus" })
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.panelOpen).toBe(false)
      expect(h.closeCalls).toBe(1)
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("manually reopening the panel while an emptying refresh is in flight cancels the stale auto-close", async () => {
    let gateSnapshot = false
    let releaseSnapshot: (() => void) | undefined
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "inflight-item", title: "In-flight withdrawal" })],
      onBeforeSnapshot: async () => {
        if (!gateSnapshot) return
        await new Promise<void>((resolve) => {
          releaseSnapshot = resolve
        })
      },
    })
    try {
      gateSnapshot = true
      h.setOpenItems([])
      h.emitChanged({ sessionID: "s1", reason: "withdrawn", itemID: "inflight-item" })
      await Bun.sleep(10)

      // User manually toggles the panel closed and reopens it before the snapshot returns
      h.runPanelCommand("attention.open")
      h.runPanelCommand("attention.open")
      expect(h.panelOpen).toBe(true)
      h.resetCloseCalls()

      gateSnapshot = false
      releaseSnapshot?.()
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.panelOpen).toBe(true)
      expect(h.closeCalls).toBe(0)
    } finally {
      h.dispose()
    }
  })

  test("keeps pending close and DISCUSS thread bubbles free of four-sided box corners", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "thread-item", title: "Threaded decision" })],
      height: 60,
      pendingClose: {
        token: "close-token",
        itemID: "thread-item",
        decision: "Yes",
        context: "Accepted from DISCUSS",
        dueAt: Date.now() + 5000,
      },
      chat: [
        {
          id: "you-1",
          kind: "you",
          itemID: "thread-item",
          text: "Please check this.",
          at: Date.now(),
          status: "answered",
        },
        {
          id: "assistant-1",
          kind: "assistant",
          itemID: "thread-item",
          text: "The source is consistent.",
          at: Date.now(),
          checked: ["source checked"],
        },
        {
          id: "sent-1",
          kind: "sent",
          itemID: "thread-item",
          title: "Sent to session",
          text: "Review the selected option.",
          at: Date.now(),
          count: 1,
        },
      ],
    })
    try {
      await h.clickInPanel()
      const decisionFrame = h.tr.captureCharFrame()
      expect(decisionFrame).toContain("Decision")
      expect(decisionFrame).toContain("Closing:")
      expect(decisionFrame).not.toMatch(/[┌┐└┘]/)

      h.runPanelCommand("attention.tab.toggle")
      await h.tr.renderOnce()

      const frame = h.tr.captureCharFrame()
      expect(frame).toContain("Closing:")
      expect(frame).toContain("You")
      expect(frame).toContain("Discuss")
      expect(frame).toContain("Checked: source checked")
      expect(frame).toContain("Sent to session")
      expect(frame).not.toMatch(/[┌┐└┘]/)
    } finally {
      h.dispose()
    }
  })

  test("posted arrival for a previously-viewed foreign session stays silent", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "mine", title: "Mine" })],
      panelSessionID: "s-foreign",
    })
    try {
      h.emitChanged({
        sessionID: "s-foreign",
        reason: "posted",
        itemID: "foreign",
        title: "Foreign arrival",
        urgency: "blocking",
      })
      await Bun.sleep(60)
      await h.tr.renderOnce()
      expect(h.toasts).toHaveLength(0)
    } finally {
      h.dispose()
    }
  })

  test("posted arrival for a new same-project sibling session toasts", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "mine", title: "Mine" })],
      panelOpen: false,
      otherSessions: [{ sessionID: "s-sibling", title: "Sibling", openCount: 1, blockingCount: 0 }],
    })
    try {
      h.emitChanged({
        sessionID: "s-sibling",
        reason: "posted",
        itemID: "sib",
        title: "Sibling arrival",
        urgency: "normal",
      })
      await Bun.sleep(60)
      await h.tr.renderOnce()
      expect(h.toasts.some((t: any) => String(t.message ?? "").includes("Sibling arrival"))).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("posted arrival for an unknown (other-project) session does not toast or open", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "mine", title: "Mine" })],
      panelOpen: false,
    })
    try {
      h.emitChanged({
        sessionID: "s-foreign",
        reason: "posted",
        itemID: "foreign",
        title: "Foreign arrival",
        urgency: "blocking",
      })
      await Bun.sleep(60)
      await h.tr.renderOnce()
      expect(h.toasts).toHaveLength(0)
      expect(h.panelOpen).toBe(false)
      // An arrival for the routed session still toasts.
      h.emitChanged({
        sessionID: "s1",
        reason: "posted",
        itemID: "mine",
        title: "Mine again",
        urgency: "normal",
      })
      await Bun.sleep(60)
      await h.tr.renderOnce()
      expect(h.toasts.some((t: any) => String(t.message ?? "").includes("Mine again"))).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("posted arrival opens a closed panel without stealing chat focus or arming shortcuts", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "arrival", title: "New arrival" })],
      panelOpen: false,
    })
    try {
      expect(h.panelOpen).toBe(false)
      expect(h.chatInput.focused).toBe(true)

      h.emitChanged({
        sessionID: "s1",
        reason: "posted",
        itemID: "arrival",
        title: "New arrival",
        urgency: "normal",
      })
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.panelOpen).toBe(true)
      expect(h.chatInput.focused).toBe(true)
      expect(h.panelFocused).toBe(false)

      h.runPanelCommand("attention.fullscreen")
      expect(h.presentation).toBe("panel")

      await h.clickInPanel()
      expect(h.panelFocused).toBe(true)
      h.runPanelCommand("attention.fullscreen")
      expect(h.presentation).toBe("fullscreen")
    } finally {
      h.dispose()
    }
  })

  test("reconnecting subscribe recovers after stream error and clean end, catching up on reconnect", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "sub-item", title: "Subscribe item" })],
      useSubscribe: true,
    })
    try {
      await Bun.sleep(30)
      await h.tr.renderOnce()
      expect(h.subscribeCalls).toBe(1)

      const baseline = h.snapshotSessionIDs.length
      h.failStream(new Error("EventFeed.SubscriberOverflow"))
      await Bun.sleep(900)
      await h.tr.renderOnce()
      expect(h.subscribeCalls).toBe(2)
      // Catch-up refresh fires on reconnect before any new event arrives.
      expect(h.snapshotSessionIDs.length).toBeGreaterThan(baseline)

      const afterReconnect = h.snapshotSessionIDs.length
      h.pushStreamEvent({ sessionID: "s1", reason: "updated" })
      await Bun.sleep(80)
      await h.tr.renderOnce()
      expect(h.snapshotSessionIDs.length).toBeGreaterThan(afterReconnect)

      const afterEvent = h.snapshotSessionIDs.length
      h.endStream()
      await Bun.sleep(900)
      await h.tr.renderOnce()
      expect(h.subscribeCalls).toBe(3)
      expect(h.snapshotSessionIDs.length).toBeGreaterThan(afterEvent)

      const afterSecondReconnect = h.snapshotSessionIDs.length
      h.pushStreamEvent({ sessionID: "s1", reason: "updated" })
      await Bun.sleep(80)
      await h.tr.renderOnce()
      expect(h.snapshotSessionIDs.length).toBeGreaterThan(afterSecondReconnect)

      const beforeConnected = h.snapshotSessionIDs.length
      h.emitServerConnected()
      await Bun.sleep(80)
      await h.tr.renderOnce()
      expect(h.snapshotSessionIDs.length).toBeGreaterThan(beforeConnected)
    } finally {
      h.dispose()
    }
  }, 20000)

  test("polls while a you message is thinking, without overlapping an in-flight refresh, rendering reply with zero SSE", async () => {
    let gateSnapshot = false
    let releaseSnapshot: (() => void) | undefined
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "poll-item", title: "Poll item" })],
      height: 60,
      chat: [
        {
          id: "you-poll",
          kind: "you",
          itemID: "poll-item",
          text: "Working on it",
          at: Date.now(),
          status: "thinking",
        },
      ],
      onBeforeSnapshot: async () => {
        if (!gateSnapshot) return
        await new Promise<void>((resolve) => {
          releaseSnapshot = resolve
        })
      },
    })
    try {
      await Bun.sleep(60)
      await h.tr.renderOnce()
      const baseline = h.snapshotSessionIDs.length

      gateSnapshot = true
      // First poll tick (~2.5s after the thinking snapshot was stored) starts a gated refresh.
      await Bun.sleep(3000)
      await h.tr.renderOnce()
      expect(h.snapshotSessionIDs.length).toBe(baseline + 1)

      h.setChat([
        {
          id: "you-poll",
          kind: "you",
          itemID: "poll-item",
          text: "Working on it",
          at: Date.now(),
          status: "answered",
        },
        {
          id: "assistant-poll",
          kind: "assistant",
          itemID: "poll-item",
          text: "Polling reply landed",
          at: Date.now(),
        },
      ])
      // Next poll tick must not overlap the in-flight refresh.
      await Bun.sleep(2600)
      await h.tr.renderOnce()
      expect(h.snapshotSessionIDs.length).toBe(baseline + 1)

      gateSnapshot = false
      releaseSnapshot?.()
      await Bun.sleep(120)
      await h.tr.renderOnce()
      await h.clickTab("Discuss")
      expect(h.tr.captureCharFrame()).toContain("Polling reply landed")
    } finally {
      gateSnapshot = false
      releaseSnapshot?.()
      h.dispose()
    }
  }, 20000)

  test("polls while a you message is queued and renders the completed reply with zero SSE", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "queued-item", title: "Queued item" })],
      height: 60,
      chat: [
        {
          id: "you-queued",
          kind: "you",
          itemID: "queued-item",
          text: "Queued question",
          at: Date.now(),
          status: "queued",
        },
      ],
    })
    try {
      await Bun.sleep(60)
      await h.tr.renderOnce()
      const baseline = h.snapshotSessionIDs.length
      h.setChat([
        {
          id: "you-queued",
          kind: "you",
          itemID: "queued-item",
          text: "Queued question",
          at: Date.now(),
          status: "answered",
        },
        {
          id: "assistant-queued",
          kind: "assistant",
          itemID: "queued-item",
          text: "Queued reply landed",
          at: Date.now(),
        },
      ])
      await Bun.sleep(2800)
      await h.tr.renderOnce()
      expect(h.snapshotSessionIDs.length).toBeGreaterThan(baseline)
      await h.clickTab("Discuss")
      expect(h.tr.captureCharFrame()).toContain("Queued reply landed")
    } finally {
      h.dispose()
    }
  }, 20000)

  test("reopening the panel refreshes an already-cached snapshot instead of staying on stale thinking", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "reopen-item", title: "Reopen item" })],
      height: 60,
      chat: [
        {
          id: "you-reopen",
          kind: "you",
          itemID: "reopen-item",
          text: "Still thinking?",
          at: Date.now(),
          status: "thinking",
        },
      ],
    })
    try {
      await Bun.sleep(60)
      await h.tr.renderOnce()
      h.setChat([
        {
          id: "you-reopen",
          kind: "you",
          itemID: "reopen-item",
          text: "Still thinking?",
          at: Date.now(),
          status: "answered",
        },
        {
          id: "assistant-reopen",
          kind: "assistant",
          itemID: "reopen-item",
          text: "Reopened reply landed",
          at: Date.now(),
        },
      ])
      h.runPanelCommand("attention.open")
      expect(h.panelOpen).toBe(false)
      const baseline = h.snapshotSessionIDs.length
      h.runPanelCommand("attention.open")
      expect(h.panelOpen).toBe(true)
      await Bun.sleep(120)
      await h.tr.renderOnce()
      expect(h.snapshotSessionIDs.length).toBeGreaterThan(baseline)
      await h.clickTab("Discuss")
      expect(h.tr.captureCharFrame()).toContain("Reopened reply landed")
    } finally {
      h.dispose()
    }
  }, 20000)

  test("child-keyed cached snapshot refreshes when a changed event arrives for its root sessionID", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "child-item", title: "Child item" })],
      panelSessionID: "ses_child",
    })
    try {
      await Bun.sleep(60)
      await h.tr.renderOnce()
      h.runPanelCommand("attention.open")
      expect(h.panelOpen).toBe(false)
      h.resetSnapshotCalls()
      h.emitChanged({ sessionID: "s1", reason: "updated" })
      await Bun.sleep(80)
      await h.tr.renderOnce()
      expect(h.snapshotSessionIDs).toContain("ses_child")
      expect(h.snapshotSessionIDs).toContain("s1")
    } finally {
      h.dispose()
    }
  }, 20000)

  test("child-keyed panel returns focus on empty when changed arrives for its root sessionID", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "child-empty", title: "Child emptying item" })],
      panelSessionID: "ses_child",
      routedSessionID: "ses_child",
      options: { autoCloseWhenEmpty: false },
    })
    try {
      await h.clickInPanel()
      expect(h.panelFocused).toBe(true)
      expect(h.chatInput.focused).toBe(false)

      h.setOpenItems([])
      h.emitChanged({ sessionID: "s1", reason: "answered", itemID: "child-empty" })
      await Bun.sleep(80)
      await h.tr.renderOnce()

      expect(h.panelOpen).toBe(true)
      expect(h.panelFocused).toBe(false)
      expect(h.dispatched).toContain("pane.focus.left")
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  }, 20000)

  test("non-routed cached waiting snapshot is polled and updated with zero SSE", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "poll-other", title: "Poll other item" })],
      height: 60,
      panelSessionID: "ses_child",
      chat: [
        {
          id: "you-other",
          kind: "you",
          itemID: "poll-other",
          text: "Still thinking elsewhere",
          at: Date.now(),
          status: "thinking",
        },
      ],
    })
    try {
      await Bun.sleep(60)
      await h.tr.renderOnce()
      h.runPanelCommand("attention.open")
      expect(h.panelOpen).toBe(false)
      const baseline = h.snapshotSessionIDs.length

      h.setChat([
        {
          id: "you-other",
          kind: "you",
          itemID: "poll-other",
          text: "Still thinking elsewhere",
          at: Date.now(),
          status: "answered",
        },
        {
          id: "assistant-other",
          kind: "assistant",
          itemID: "poll-other",
          text: "Non-routed reply landed",
          at: Date.now(),
        },
      ])
      await Bun.sleep(2800)
      await h.tr.renderOnce()
      expect(h.snapshotSessionIDs.slice(baseline)).toContain("ses_child")

      h.runPanelCommand("attention.open")
      await Bun.sleep(60)
      await h.tr.renderOnce()
      await h.clickTab("Discuss")
      expect(h.tr.captureCharFrame()).toContain("Non-routed reply landed")
    } finally {
      h.dispose()
    }
  }, 20000)

  const pausedFor30 = (): PauseState => {
    const now = Date.now()
    return { until: now + 30 * 60000, pausedAt: now, durationMinutes: 30 }
  }

  test("paused banner renders with remaining time", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "pause-banner", title: "Paused panel item" })],
      pause: pausedFor30(),
    })
    try {
      const frame = h.tr.captureCharFrame()
      expect(frame).toContain("⏸ Paused · 30m left")
      expect(frame).toContain("[Resume]")
    } finally {
      h.dispose()
    }
  })

  test("clicking [Resume] calls rpc.pause with action resume and clears the banner", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "pause-resume", title: "Resume panel item" })],
      pause: pausedFor30(),
    })
    try {
      await h.clickText("[Resume]")
      await Bun.sleep(60)
      await h.tr.renderOnce()
      expect(h.pauseCalls).toEqual([{ sessionID: "s1", action: "resume" }])
      expect(h.tr.captureCharFrame()).not.toContain("Paused ·")
    } finally {
      h.dispose()
    }
  })

  test("footer badge shows paused status with an empty queue and opens the panel when clicked", async () => {
    const h = await mountHarness({
      initialOpen: [],
      panelOpen: false,
      mountFooter: true,
      pause: pausedFor30(),
    })
    try {
      let frame = h.tr.captureCharFrame()
      expect(frame).toContain("⏸ Attention paused (30m)")

      const lines = frame.split("\n")
      const badgeRow = lines.findIndex((line) => line.includes("Attention paused"))
      expect(badgeRow).toBeGreaterThanOrEqual(0)
      const badgeColumn = lines[badgeRow]!.indexOf("⏸") + 1
      await h.tr.mockMouse.click(badgeColumn, badgeRow)
      await Bun.sleep(60)
      await h.tr.renderOnce()

      expect(h.panelOpen).toBe(true)
      frame = h.tr.captureCharFrame()
      expect(frame).toContain("⏸ Paused · 30m left")
    } finally {
      h.dispose()
    }
  })

  test("footer badge appends (paused) when items exist without breaking the badge", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "pause-footer", title: "Footer paused item" })],
      mountFooter: true,
      pause: pausedFor30(),
    })
    try {
      const frame = h.tr.captureCharFrame()
      expect(frame).toContain("● Attention: 1 (paused)")
      expect(frame).not.toContain("Attention paused (")
    } finally {
      h.dispose()
    }
  })

  test("shows no pause UI when pause is null or expired", async () => {
    const noPause = await mountHarness({
      initialOpen: [makeItem({ id: "no-pause", title: "No pause item" })],
      mountFooter: true,
      pause: null,
    })
    try {
      const frame = noPause.tr.captureCharFrame()
      expect(frame).toContain("● Attention: 1")
      expect(frame).not.toContain("(paused)")
      expect(frame).not.toContain("⏸ Paused")
    } finally {
      noPause.dispose()
    }

    const expiredAt = Date.now() - 60000
    const expired = await mountHarness({
      initialOpen: [],
      panelOpen: false,
      mountFooter: true,
      pause: { until: expiredAt, pausedAt: expiredAt - 1800000, durationMinutes: 30 },
    })
    try {
      const frame = expired.tr.captureCharFrame()
      expect(frame).not.toContain("Attention paused")
      expect(frame).not.toContain("⏸ Paused")
    } finally {
      expired.dispose()
    }
  })

  test("a pause changed event from another session refreshes this session", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "pause-event", title: "Pause event item" })],
    })
    try {
      expect(h.tr.captureCharFrame()).not.toContain("⏸ Paused")
      h.setPause(pausedFor30())
      h.resetSnapshotCalls()
      h.emitChanged({ sessionID: "other-root", reason: "pause" })
      await Bun.sleep(60)
      await h.tr.renderOnce()
      expect(h.snapshotSessionIDs).toContain("s1")
      expect(h.tr.captureCharFrame()).toContain("⏸ Paused · 30m left")
    } finally {
      h.dispose()
    }
  })

  test("/attention-pause and /attention-resume call rpc.pause", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "pause-slash", title: "Slash pause item" })],
    })
    try {
      h.runPanelCommand("attention.pause")
      await Bun.sleep(60)
      await h.tr.renderOnce()
      expect(h.pauseCalls).toEqual([{ sessionID: "s1", action: "pause", minutes: 30 }])
      expect(h.tr.captureCharFrame()).toContain("⏸ Paused · 30m left")

      h.runPanelCommand("attention.resume")
      await Bun.sleep(60)
      await h.tr.renderOnce()
      expect(h.pauseCalls).toEqual([
        { sessionID: "s1", action: "pause", minutes: 30 },
        { sessionID: "s1", action: "resume" },
      ])
      expect(h.tr.captureCharFrame()).not.toContain("⏸ Paused")
    } finally {
      h.dispose()
    }
  })
})

describe("subscribeChanged", () => {
  function makeStream(opts: { rejectPendingOnReturn?: boolean } = {}) {
    const queue: any[] = []
    let wake: (() => void) | undefined
    let rejectPending: ((err: unknown) => void) | undefined
    let finished = false
    let returnCalls = 0
    const signalWait = () => {
      const w = wake
      wake = undefined
      w?.()
    }
    return {
      get returnCalls() {
        return returnCalls
      },
      iterable: {
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<any> {
              return new Promise<any>((resolve, reject) => {
                const tryResolve = () => {
                  if (queue.length > 0) {
                    resolve({ done: false, value: queue.shift() })
                    return true
                  }
                  if (finished) {
                    resolve({ done: true, value: undefined })
                    return true
                  }
                  return false
                }
                if (tryResolve()) return
                rejectPending = reject
                wake = () => {
                  rejectPending = undefined
                  tryResolve()
                }
              })
            },
            async return(): Promise<any> {
              returnCalls += 1
              finished = true
              const reject = rejectPending
              rejectPending = undefined
              wake = undefined
              if (opts.rejectPendingOnReturn) reject?.(new Error("stream closed"))
              else signalWait()
              return { done: true, value: undefined }
            },
          }
        },
      },
      push(value: any) {
        queue.push(value)
        signalWait()
      },
    }
  }

  test("handler throw does not close the stream or trigger reconnect", async () => {
    const stream = makeStream()
    let subscribeCalls = 0
    const seen: number[] = []
    const unsubscribe = subscribeChanged(
      {
        subscribe: () => {
          subscribeCalls += 1
          return stream.iterable
        },
        on: () => () => {},
      },
      (value: number) => {
        seen.push(value)
        if (value === 1) throw new Error("handler boom")
      },
    )
    try {
      stream.push(1)
      stream.push(2)
      await Bun.sleep(80)
      expect(seen).toEqual([1, 2])
      expect(subscribeCalls).toBe(1)
      expect(stream.returnCalls).toBe(0)
    } finally {
      unsubscribe()
    }
  })

  test("unsubscribe calls iter.return() and stops cleanly even when iter.next() ignores AbortSignal", async () => {
    const stream = makeStream({ rejectPendingOnReturn: true })
    let subscribeCalls = 0
    const seen: unknown[] = []
    const unsubscribe = subscribeChanged(
      {
        subscribe: () => {
          subscribeCalls += 1
          return stream.iterable
        },
        on: () => () => {},
      },
      (value: unknown) => {
        seen.push(value)
      },
    )
    await Bun.sleep(30)
    unsubscribe()
    await Bun.sleep(80)
    expect(stream.returnCalls).toBeGreaterThanOrEqual(1)
    stream.push("late")
    await Bun.sleep(80)
    expect(seen).toEqual([])
    expect(subscribeCalls).toBe(1)
  })

  test("synchronous throw from subscribe() backs off and reconnects cleanly", async () => {
    const stream = makeStream()
    let subscribeCalls = 0
    const seen: string[] = []
    const unsubscribe = subscribeChanged(
      {
        subscribe: () => {
          subscribeCalls += 1
          if (subscribeCalls < 3) throw new Error("subscribe boom")
          return stream.iterable
        },
        on: () => () => {},
      },
      (value: string) => {
        seen.push(value)
      },
    )
    try {
      const deadline = Date.now() + 4000
      while (subscribeCalls < 3 && Date.now() < deadline) await Bun.sleep(50)
      expect(subscribeCalls).toBeGreaterThanOrEqual(3)
      stream.push("recovered")
      await Bun.sleep(80)
      expect(seen).toEqual(["recovered"])
    } finally {
      unsubscribe()
    }
  }, 20000)
})
