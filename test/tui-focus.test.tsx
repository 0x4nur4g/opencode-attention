/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { testRender, useRenderer } from "@opentui/solid"
import type { InputRenderable } from "@opentui/core"
import { Show, createSignal, getOwner, onCleanup } from "solid-js"
import tuiPlugin from "../src/tui.js"
import type { ChatMessage, OtherSessionSummary, PendingClose, QueueItem } from "../src/types.js"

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
}

async function mountHarness(opts: HarnessOptions) {
  let openItems = [...opts.initialOpen]
  const closedItems: QueueItem[] = []
  const otherSessions = [...(opts.otherSessions ?? [])]
  let staleOtherCount = opts.staleOtherCount ?? 0
  const clearStaleCalls: Array<{ sessionID: string; maxAgeMs?: number }> = []
  let changedCb: ((ev: any) => void) | undefined
  let panelSlot: ((panel: any) => any) | undefined
  let footerSlot: ((panel: any) => any) | undefined
  let chatInput: InputRenderable | undefined
  let hostPanelWrapper: any
  const [panelOpen, setPanelOpen] = createSignal(opts.panelOpen ?? true)
  let closeCalls = 0
  const layers: Array<() => any> = []
  const dispatched: string[] = []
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
          snapshot: async () => {
            await opts.onBeforeSnapshot?.()
            return {
              sessionID: "s1",
              open: openItems,
              closed: closedItems,
              chat: opts.chat ?? [],
              pendingClose: opts.pendingClose ?? null,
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
          dismiss: async ({ itemID }: { itemID: string }) => {
            openItems = openItems.filter((i) => i.id !== itemID)
            return { ok: true }
          },
          events: {
            on: (_name: string, cb: any) => {
              changedCb = cb
              return () => {}
            },
          },
        }),
      },
      data: {
        on: () => () => {},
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
        toast: { show: () => {} },
        dialog: { confirm: async () => true, prompt: async () => "" },
        router: { current: () => ({ type: "session", sessionID: "s1" }), navigate: () => {} },
        panel: {
          current: () => panelOpen() ? ({ name: "attention.panel", sessionID: "s1" }) : undefined,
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
      sessionID: "s1",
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
    emitChanged(data: Record<string, unknown>) {
      changedCb?.({ data })
    },
    async clickInPanel() {
      // Click inside the panel header area on the right pane (x=40, y=2)
      await tr.mockMouse.click(40, 2)
      await tr.renderOnce()
    },
    runPanelCommand,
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
      expect(frame).toContain("Inbox · 15")
      expect(frame).toContain("›")
      expect(frame).toContain("Ask, refine, or add context…")
      expect(frame).toContain("[e] Explain simply")

      const lines = frame.split("\n")
      const chipLines = lines.filter((line) =>
        ["[e] Explain simply", "What happens if I pick 1?", "Is this reversible?", "Check the code for this"].some(
          (label) => line.includes(label),
        ),
      )
      expect(chipLines.length).toBeGreaterThan(0)
      for (const line of chipLines) {
        expect(line).not.toMatch(/\]Explain|\?Is this|reversible\?Check/)
      }

      await h.clickInPanel()
      const armedFrame = h.tr.captureCharFrame()
      const header = armedFrame.split("\n").find((line) => line.includes("ATTENTION"))
      expect(header).toContain("Inbox · 15")
      expect(armedFrame).toContain("1-9 pick · c chat · e explain · s snooze · D dismiss")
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
      const frame = h.tr.captureCharFrame()
      expect(frame).toContain("Closing:")
      expect(frame).toContain("You")
      expect(frame).toContain("Partner")
      expect(frame).toContain("Checked: source checked")
      expect(frame).toContain("Sent to session")
      expect(frame).not.toMatch(/[┌┐└┘]/)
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
})
