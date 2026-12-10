/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { testRender, useRenderer } from "@opentui/solid"
import type { InputRenderable } from "@opentui/core"
import { createSignal } from "solid-js"
import tuiPlugin from "../src/tui.js"
import type { QueueItem } from "../src/types.js"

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
}

async function mountHarness(opts: HarnessOptions) {
  let openItems = [...opts.initialOpen]
  const closedItems: QueueItem[] = []
  let changedCb: ((ev: any) => void) | undefined
  let panelSlot: ((panel: any) => any) | undefined
  let chatInput: InputRenderable | undefined
  let hostPanelWrapper: any
  const layers: Array<() => any> = []
  const dispatched: string[] = []
  const [panelFocused, setPanelFocused] = createSignal(false)
  const [presentation, setPresentation] = createSignal<"panel" | "fullscreen">("panel")

  const mode = opts.hostPaneFocusLeftMode ?? "full"

  const tr = await testRender(() => {
    const renderer = useRenderer()
    const ctx: any = {
      options: { autoOpenPanel: true, notifyOnArrival: false },
      location: { directory: "/tmp" },
      renderer,
      theme: mockTheme,
      client: {
        rpc: () => ({
          snapshot: async () => ({
            sessionID: "s1",
            open: openItems,
            closed: closedItems,
            chat: [],
            pendingClose: null,
            liveActivity: {},
            otherSessions: [],
            now: Date.now(),
          }),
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
          get: () => ({ location: { directory: "/tmp" } }),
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
          current: () => ({ name: "attention.panel", sessionID: "s1" }),
          open: () => true,
          close: () => setPanelFocused(false),
        },
        slot: (claim: any) => {
          if (claim.append === "session.panel") panelSlot = claim.render
          return () => {}
        },
      },
    }

    tuiPlugin.setup(ctx)

    const panelInput = {
      name: "attention.panel",
      sessionID: "s1",
      width: 50,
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
      close: () => setPanelFocused(false),
      toggleFullscreen: () => setPresentation((p) => (p === "fullscreen" ? "panel" : "fullscreen")),
    }

    return (
      <box flexDirection="row" width="100%" height="100%">
        <box flexDirection="column" width={30} height="100%">
          <input
            ref={(el) => {
              chatInput = el
            }}
            value=""
            placeholder="Normal chat"
          />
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
          {panelSlot?.(panelInput)}
        </box>
      </box>
    )
  }, { width: 100, height: 30 })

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
    get presentation() {
      return presentation()
    },
    setPresentation,
    dispatched,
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
      expect(h.dispatched).toEqual([])

      // Answer item 2 of 2 (last item) -> queue is now empty, focus returns to normal chat!
      h.runPanelCommand("attention.option.1")
      await Bun.sleep(60)
      await h.tr.renderOnce()
      expect(h.openItems).toHaveLength(0)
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

      expect(h.dispatched).toEqual([])
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  })

  test("renders universal [D] Dismiss button on a normal non-auto-captured open item", async () => {
    const h = await mountHarness({
      initialOpen: [makeItem({ id: "normal-1", title: "Normal decision" })],
      hostPaneFocusLeftMode: "full",
    })
    try {
      const frame = h.tr.captureCharFrame()
      expect(frame).toContain("[D] Dismiss")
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
      expect(h.panelFocused).toBe(false)
      expect(h.chatInput.focused).toBe(true)
    } finally {
      h.dispose()
    }
  })
})
