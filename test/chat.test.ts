import { describe, expect, test } from "bun:test"
import type { ChatMessage, QueueItem } from "../src/types.js"
import {
  SESSION_CHARS,
  buildSessionMessage,
  discussSystemPrompt,
  discussUserPrompt,
  normalizeOptionMatch,
  protocolText,
  splitReply,
  verifyOwnerQuote,
} from "../src/chat.js"

type OwnerMessage = Extract<ChatMessage, { kind: "you" }>
type AssistantMessage = Extract<ChatMessage, { kind: "assistant" }>
type SentMessage = Extract<ChatMessage, { kind: "sent" }>

const ownerMessage = (id: string, text: string, at = 0): OwnerMessage => ({
  id,
  kind: "you",
  itemID: "item-1",
  text,
  at,
  status: "answered",
})

const assistantMessage = (
  id: string,
  text: string,
  at = 0,
  metadata: Pick<AssistantMessage, "model" | "seconds" | "checked"> = {},
): AssistantMessage => ({
  id,
  kind: "assistant",
  itemID: "item-1",
  text,
  at,
  ...metadata,
})

const sentMessage = (id: string, text: string, at = 0): SentMessage => ({
  id,
  kind: "sent",
  itemID: "item-1",
  title: "Choose a direction",
  text,
  at,
  count: 1,
})

const makeItem = (overrides: Partial<QueueItem> = {}): QueueItem => ({
  id: "item-1",
  sessionID: "session-1",
  rootSessionID: "session-1",
  kind: "decision",
  urgency: "normal",
  title: "Choose a direction",
  plainSummary: "Choose one option.",
  details: "",
  options: ["Option A", "Option B"],
  allowCustom: true,
  status: "open",
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

describe("splitReply", () => {
  test("extracts the matching context and close decision with its quoted text", () => {
    const result = splitReply(
      [
        "Option A is safer.",
        "",
        "[attention-context:item-1]",
        "- The config path matches.",
        "- The change is reversible.",
        '[attention-close:item-1] Choose A | quote: "I choose option A"',
      ].join("\n"),
      "item-1",
    )

    expect(result).toEqual({
      reply: "Option A is safer.",
      closing: {
        decision: "Choose A",
        quote: "I choose option A",
        context: "- The config path matches.\n- The change is reversible.",
      },
    })
  })

  test("ignores context and close markers inside backtick and tilde fences", () => {
    const result = splitReply(
      [
        "Example:",
        "```text",
        "[attention-context:item-1]",
        "- fake context",
        '[attention-close:item-1] Fake choice | quote: "not owner words"',
        "```",
        "~~~",
        "[attention-context:item-1]",
        "- fake tilde context",
        '[attention-close:item-1] Fake again | quote: "not owner words"',
        "~~~",
        "Actual answer.",
        '[attention-close:item-1] Continue | quote: "I choose option A"',
      ].join("\n"),
      "item-1",
    )

    expect(result.closing).toEqual({
      decision: "Continue",
      quote: "I choose option A",
      context: "",
    })
    expect(result.reply).toContain("[attention-context:item-1]")
    expect(result.reply).toContain('[attention-close:item-1] Fake choice | quote: "not owner words"')
    expect(result.reply).toContain('[attention-close:item-1] Fake again | quote: "not owner words"')
    expect(result.reply).toContain("Actual answer.")
  })

  test("leaves markers for another item in the reply", () => {
    const result = splitReply(
      [
        "[attention-context:item-2]",
        "- context for the other item",
        "[attention-close:item-2] Ignore | quote: unrelated",
        "Visible answer.",
        "[attention-context:item-1]",
        "- context for this item",
        "[attention-close:item-1] Proceed | quote: exact owner words",
      ].join("\n"),
      "item-1",
    )

    expect(result.reply).toContain("[attention-context:item-2]")
    expect(result.reply).toContain("[attention-close:item-2] Ignore | quote: unrelated")
    expect(result.reply).toContain("Visible answer.")
    expect(result.closing?.context).toBe("- context for this item")
    expect(result.closing?.decision).toBe("Proceed")
  })

  test("keeps an orphan context block as plain reply text", () => {
    const result = splitReply(
      [
        "Answer without a close.",
        "[attention-context:item-1]",
        "- unclosed context",
        "Still part of the orphan block.",
      ].join("\n"),
      "item-1",
    )

    expect(result).toEqual({
      reply:
        "Answer without a close.\n[attention-context:item-1]\n- unclosed context\nStill part of the orphan block.",
    })
  })

  test("strips matching single quotes around the owner quote", () => {
    const result = splitReply(
      "[attention-close:item-1] Proceed | quote: 'Please continue'",
      "item-1",
    )

    expect(result.closing?.quote).toBe("Please continue")
  })
})

describe("verifyOwnerQuote", () => {
  test("matches a trimmed case-insensitive substring in an owner message", () => {
    const thread: ChatMessage[] = [
      ownerMessage("owner-1", "Please use the safe option and continue."),
      assistantMessage("assistant-1", "I will check the safe option."),
    ]

    expect(verifyOwnerQuote(thread, "  USE THE SAFE OPTION  ")).toBe(true)
  })

  test("normalizes smart quotes, en/em dashes, whitespace, and edge punctuation or ellipsis", () => {
    const thread: ChatMessage[] = [
      ownerMessage("owner-1", "Don't use 'legacy' - keep \"fast\" mode   enabled now."),
    ]

    expect(verifyOwnerQuote(thread, "…Don’t use ‘legacy’ — keep “fast”\n\tmode enabled now...")).toBe(true)
    expect(verifyOwnerQuote(thread, '["legacy" – keep "fast" mode]!')).toBe(true)
  })

  test("falls back to >=75% in-order word match for >=3 meaningful words in one owner message", () => {
    const thread: ChatMessage[] = [
      ownerMessage("owner-1", "Keep the existing retry limit and skip the extra warning banner"),
      ownerMessage("owner-2", "Utiliser café naïve stratégie demain matin"),
    ]

    // 4 of 5 words match in order (80% >= 75%) despite a minor typo
    expect(verifyOwnerQuote(thread, "keep existing retrry limit skip")).toBe(true)
    // 3 of 4 words match in order (75% >= 75%) with minor elision
    expect(verifyOwnerQuote(thread, "keep the retryy limit")).toBe(true)
    // Preserves Unicode letters in LCS fallback
    expect(verifyOwnerQuote(thread, "utiliser café stratégie demain")).toBe(true)
  })

  test("rejects empty, punctuation-only, and fabricated quotes", () => {
    const thread: ChatMessage[] = [ownerMessage("owner-1", "Proceed with the default rollout plan.")]

    expect(verifyOwnerQuote(thread, " \n ")).toBe(false)
    expect(verifyOwnerQuote(thread, '..."!?:;()[]{}')).toBe(false)
    expect(verifyOwnerQuote(thread, "abort everything immediately")).toBe(false)
  })

  test("rejects non-substring quotes with fewer than 3 meaningful words or <75% word-order match", () => {
    const thread: ChatMessage[] = [
      ownerMessage("owner-1", "Keep the existing retry limit and skip the extra warning banner"),
    ]

    // Only 2 meaningful words ('keep', 'skip'), not a contiguous substring
    expect(verifyOwnerQuote(thread, "keep skip")).toBe(false)
    // Only 2 of 4 words match in order (50% < 75%)
    expect(verifyOwnerQuote(thread, "keep limit completely fabricated")).toBe(false)
    // Words present but reversed order (LCS length 1 of 4 = 25% < 75%)
    expect(verifyOwnerQuote(thread, "banner warning skip keep")).toBe(false)
  })

  test("rejects quotes split across separate owner messages or found only in assistant/sent messages", () => {
    const thread: ChatMessage[] = [
      ownerMessage("owner-1", "Keep the existing retry limit"),
      ownerMessage("owner-2", "and skip the extra warning banner"),
      assistantMessage("assistant-1", "Only the assistant said proceed now with deployment."),
      sentMessage("sent-1", "Only the sent record said approve final release."),
    ]

    expect(verifyOwnerQuote(thread, "existing retry limit and skip the extra")).toBe(false)
    expect(verifyOwnerQuote(thread, "proceed now with deployment")).toBe(false)
    expect(verifyOwnerQuote(thread, "approve final release")).toBe(false)
  })
})

describe("normalizeOptionMatch", () => {
  test("strips leading numbering and trailing recommended tags before case-insensitive matching", () => {
    const options = ["Keep current behavior", "Enable strict mode"]

    expect(normalizeOptionMatch(options, "1) keep current behavior [Recommended]")).toEqual({
      answer: "Keep current behavior",
      matchedOption: "Keep current behavior",
    })
    expect(normalizeOptionMatch(options, "2. ENABLE STRICT MODE (recommended)")).toEqual({
      answer: "Enable strict mode",
      matchedOption: "Enable strict mode",
    })
  })

  test("matches options that themselves contain (recommended)", () => {
    const options = ["Keep defaults (recommended)", "Custom setup"]

    expect(normalizeOptionMatch(options, "1) Keep defaults")).toEqual({
      answer: "Keep defaults (recommended)",
      matchedOption: "Keep defaults (recommended)",
    })
    expect(normalizeOptionMatch(options, "keep defaults (recommended)")).toEqual({
      answer: "Keep defaults (recommended)",
      matchedOption: "Keep defaults (recommended)",
    })
  })

  test("returns trimmed custom decision without matchedOption for middle-ground answers", () => {
    const options = ["Option A", "Option B"]

    expect(normalizeOptionMatch(options, "  Use Option A for reads and Option B for writes  ")).toEqual({
      answer: "Use Option A for reads and Option B for writes",
    })
  })
})

describe("discussSystemPrompt", () => {
  test("frames static options as convenience shortcuts and instructs decisive closing rules", () => {
    const prompt = discussSystemPrompt(makeItem(), "model-x")

    expect(prompt).toContain("convenience shortcuts, NOT a rigid checkbox form")
    expect(prompt).toContain("close IMMEDIATELY")
    expect(prompt).toContain("clear directive, middle-ground policy, or preference")
    expect(prompt).toContain("invalidates the card's premise")
    expect(prompt).toContain("delegates ('let the main agent decide')")
    expect(prompt).toContain("already moot/done")
    expect(prompt).toContain("NEVER write literal 'close the q' or 'close the question' as <decision>")
    expect(prompt).toContain("do NOT waste turns re-running glob/grep/read on files already checked")
  })
})

describe("discussUserPrompt", () => {
  test("lists options with bullet dashes and a separate Recommended line without numbered badges", () => {
    const prompt = discussUserPrompt({
      item: makeItem({ options: ["Use fast path", "Use safe path"], recommended: 1 }),
      thread: [],
      recentSessionReplies: [],
      siblingTitles: [],
      message: "Which one should we pick?",
    })

    expect(prompt).toContain("Options:\n- Use fast path\n- Use safe path\nRecommended: Use safe path")
    expect(prompt).not.toContain("1) Use fast path")
    expect(prompt).not.toContain("[Recommended]")
  })

  test("includes deduped ALREADY CHECKED IN EARLIER TURNS from assistant messages and omits it when empty", () => {
    const withChecked = discussUserPrompt({
      item: makeItem(),
      thread: [
        assistantMessage("a-1", "Checked files.", 1, {
          checked: ["read src/chat.ts", "grep \"close\" in src", "read src/chat.ts"],
        }),
        assistantMessage("a-2", "Checked more.", 2, {
          checked: ["  grep \"close\" in src  ", "glob src/**/*.ts"],
        }),
      ],
      recentSessionReplies: [],
      siblingTitles: [],
      message: "Go ahead.",
    })

    expect(withChecked).toContain(
      [
        "ALREADY CHECKED IN EARLIER TURNS (do not re-run unless needed):",
        "- read src/chat.ts",
        '- grep "close" in src',
        "- glob src/**/*.ts",
      ].join("\n"),
    )

    const withoutChecked = discussUserPrompt({
      item: makeItem(),
      thread: [assistantMessage("a-1", "No tools used.", 1)],
      recentSessionReplies: [],
      siblingTitles: [],
      message: "Go ahead.",
    })

    expect(withoutChecked).not.toContain("ALREADY CHECKED IN EARLIER TURNS")
  })
})

describe("buildSessionMessage", () => {
  const item = { id: "item-1", title: "Choose a direction", kind: "decision" as const }

  test("formats a plain answer without chat as one attention tag", () => {
    expect(buildSessionMessage(item, "Option A", [])).toBe("[attention:item-1] Option A")
  })

  test("includes relevant pane-model context when provided", () => {
    const message = buildSessionMessage(item, "Option A", [], "Verified path: src/queue.ts\nRisk: low")

    expect(message).toContain("[PANE MODEL] RELEVANT CONTEXT")
    expect(message).toContain("  Verified path: src/queue.ts")
    expect(message).toContain("  Risk: low")
  })

  test("labels owner and pane-model messages with the correct speaker metadata", () => {
    const message = buildSessionMessage(item, "Option A", [
      ownerMessage("owner-1", "I choose option A.", 0),
      assistantMessage("assistant-1", "The source confirms it.", 1000, {
        model: "gpt-4.1-mini",
        seconds: 2.5,
      }),
    ])

    expect(message).toContain("[OWNER · 1970-01-01 00:00:00 UTC] I choose option A.")
    expect(message).toContain(
      "[PANE MODEL, gpt-4.1-mini, 2.5s · 1970-01-01 00:00:01 UTC] The source confirms it.",
    )
  })

  test("shortens the oldest pane-model reply before newer replies", () => {
    const oldest = `old reply: ${"o".repeat(16_000)}`
    const newest = `new reply: ${"n".repeat(16_000)}`
    const message = buildSessionMessage(item, "Option A", [
      assistantMessage("assistant-old", oldest, 0),
      assistantMessage("assistant-new", newest, 1000),
    ])

    expect(message.length).toBeLessThanOrEqual(SESSION_CHARS)
    expect(message).toContain(`${oldest.slice(0, 300)} …`)
    expect(message).not.toContain(oldest)
    expect(message).toContain(newest)
    expect(message).not.toContain(`${newest.slice(0, 300)} …`)
  })

  test("drops oldest pane-model replies only after trimming them", () => {
    const thread = Array.from({ length: 100 }, (_, index) => {
      const label = `reply-${String(index).padStart(3, "0")}:`
      return assistantMessage(
        `assistant-${index}`,
        `${label}${"x".repeat(1000)}`,
        index * 1000,
      )
    })
    const message = buildSessionMessage(item, "Option A", thread)

    expect(message.length).toBeLessThanOrEqual(SESSION_CHARS)
    expect(message).toContain("older pane-model replies trimmed to 300 chars")
    expect(message).toContain("older pane-model replies omitted")
    expect(message).not.toContain("reply-000:")
    expect(message).toContain("reply-099:")
  })

  test("never truncates owner messages even when they exceed the session budget", () => {
    const ownerText = `owner words: ${"x".repeat(SESSION_CHARS + 100)}`
    const message = buildSessionMessage(item, "Option A", [ownerMessage("owner-large", ownerText)])

    expect(message.length).toBeGreaterThan(SESSION_CHARS)
    expect(message).toContain(ownerText)
    expect(message).toContain("owner messages are kept whole")
  })
})

describe("protocolText", () => {
  test("summarizes pending open items", () => {
    const text = protocolText([
      makeItem({
        id: "approve-release",
        kind: "approval",
        urgency: "blocking",
        title: "Approve the release",
      }),
      makeItem({
        id: "confirm-note",
        kind: "ack",
        urgency: "low",
        title: "Confirm the caveat",
        autoCaptured: true,
      }),
    ])

    expect(text).toContain("Currently open items waiting on the user (2)")
    expect(text).toContain("- [blocking/approval] approve-release: Approve the release")
    expect(text).toContain("- [low/ack] confirm-note: Confirm the caveat (auto-captured)")
  })

  test("states when there are no pending open items", () => {
    expect(protocolText([])).toContain("Currently open items in this session: none.")
  })

  test("paused protocolText routes to chat only, keeps open items and silent acks", () => {
    const now = Date.now()
    const pause = { until: now + 45 * 60000, pausedAt: now, durationMinutes: 45, reason: "on phone" }
    const text = protocolText(
      [makeItem({ id: "approve-release", kind: "approval", urgency: "blocking", title: "Approve the release" })],
      [makeItem({ id: "silent-ack", kind: "ack", title: "Note", status: "answered", answer: "Acknowledge" })],
      pause,
    )
    expect(text).toContain("ATTENTION QUEUE (PAUSED — CHAT ONLY):")
    expect(text).toContain("~45m remaining")
    expect(text).toContain(new Date(pause.until).toISOString())
    expect(text).toContain("on phone")
    expect(text).toContain("Do NOT call attention_post")
    expect(text).toContain("directly in normal chat")
    expect(text).toContain('attention_pause({ action: "resume" })')
    expect(text).not.toContain("post it with `attention_post`")
    expect(text).toContain("- [blocking/approval] approve-release: Approve the release")
    expect(text).toContain("[attention:silent-ack] Acknowledge")
  })

  test("null pause keeps the normal protocolText instructions", () => {
    const text = protocolText([], [], null)
    expect(text).toContain("ATTENTION QUEUE:")
    expect(text).not.toContain("PAUSED — CHAT ONLY")
    expect(text).toContain("post it with `attention_post`")
  })
})
