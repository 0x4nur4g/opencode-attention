import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { AttentionStore } from "../src/store.js"
import type { ChatMessage, QueueItem } from "../src/types.js"

const tempDirs: string[] = []
function makeTempDir(): string {
  const base = join(process.cwd(), "tmp")
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, "ny-store-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    id: "item-1",
    sessionID: "ses_root",
    rootSessionID: "ses_root",
    kind: "decision",
    urgency: "normal",
    title: "Choose?",
    plainSummary: "Pick one.",
    details: "",
    options: ["A", "B"],
    allowCustom: true,
    status: "open",
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

const thinkingMsg: ChatMessage = { id: "m1", kind: "you", itemID: "item-1", text: "hello", at: 1000, status: "thinking", since: 1000 }
// Same length as "thinking" (8 chars) so size alone cannot signal the change.
const answeredMsg: ChatMessage = { id: "m1", kind: "you", itemID: "item-1", text: "hello", at: 1000, status: "answered", since: 1000 }
const assistantMsg: ChatMessage = { id: "m2", kind: "assistant", itemID: "item-1", text: "reply text", at: 2000 }

describe("AttentionStore cross-location freshness", () => {
  test("two instances: chat writes picked up via syncSessionFromDisk and via getChat (same-length status flip)", () => {
    const dir = makeTempDir()
    const a = new AttentionStore(dir)
    const b = new AttentionStore(dir)

    a.setChat("ses_root", [thinkingMsg])
    expect(b.getChat("ses_root")).toEqual([thinkingMsg])

    a.setChat("ses_root", [answeredMsg, assistantMsg])
    b.syncSessionFromDisk("ses_root")
    expect(b.getChat("ses_root")).toEqual([answeredMsg, assistantMsg])

    // Direct getChat (no explicit sync) picks up the next update too.
    a.setChat("ses_root", [thinkingMsg])
    expect(b.getChat("ses_root")).toEqual([thinkingMsg])
    expect(statSync(join(dir, "ses_root", "_chat.json")).mode & 0o777).toBe(0o600)
  })

  test("two instances: item open -> answered picked up via listOpen/listClosed/getItem", () => {
    const dir = makeTempDir()
    const a = new AttentionStore(dir)
    const b = new AttentionStore(dir)

    a.putItem(makeItem())
    expect(b.listOpen("ses_root").map((i) => i.id)).toEqual(["item-1"])
    expect(b.listClosed("ses_root")).toEqual([])
    expect(b.getItem("ses_root", "item-1")?.status).toBe("open")

    a.putItem(makeItem({ status: "answered", answer: "A", answeredAt: "2026-01-01T00:00:00.000Z", updatedAt: 2000 }))
    expect(b.listOpen("ses_root")).toEqual([])
    expect(b.listClosed("ses_root").map((i) => i.id)).toEqual(["item-1"])
    expect(b.getItem("ses_root", "item-1")?.status).toBe("answered")
    expect(b.getItem("ses_root", "item-1")?.answer).toBe("A")
  })

  test("external writes to _chat.json, item file, and _titles.json picked up; external deletions remove from memory", () => {
    const dir = makeTempDir()
    const a = new AttentionStore(dir)
    a.putItem(makeItem({ id: "other-item", sessionID: "ses_other", rootSessionID: "ses_other" }))
    a.setChat("ses_other", [thinkingMsg])
    a.setSessionTitle("ses_other", "Original Title")

    const b = new AttentionStore(dir)
    expect(b.getChat("ses_other")).toEqual([thinkingMsg])
    expect(b.otherSessionsWithOpen("ses_root").map((s) => s.title)).toEqual(["Original Title"])

    // External writes (as another location/process with plain writeFileSync would do).
    writeFileSync(join(dir, "ses_other", "_chat.json"), JSON.stringify({ at: Date.now(), messages: [answeredMsg, assistantMsg] }))
    writeFileSync(
      join(dir, "ses_other", "other-item.json"),
      JSON.stringify(makeItem({ id: "other-item", sessionID: "ses_other", rootSessionID: "ses_other", title: "Externally changed", status: "answered", answer: "B", updatedAt: 3000 })),
    )
    writeFileSync(join(dir, "_titles.json"), JSON.stringify({ ses_other: "External Title" }))

    b.syncSessionFromDisk("ses_other")
    expect(b.getChat("ses_other")).toEqual([answeredMsg, assistantMsg])
    expect(b.getItem("ses_other", "other-item")?.title).toBe("Externally changed")
    expect(b.getItem("ses_other", "other-item")?.status).toBe("answered")

    // Drift the item back to open externally so the synced title is observable via otherSessionsWithOpen.
    writeFileSync(
      join(dir, "ses_other", "other-item.json"),
      JSON.stringify(makeItem({ id: "other-item", sessionID: "ses_other", rootSessionID: "ses_other", title: "Externally changed", status: "open", updatedAt: 4000 })),
    )
    expect(b.otherSessionsWithOpen("ses_root").map((s) => s.title)).toEqual(["External Title"])

    // External deletions.
    rmSync(join(dir, "ses_other", "other-item.json"))
    rmSync(join(dir, "ses_other", "_chat.json"))
    expect(b.getItem("ses_other", "other-item")).toBeUndefined()
    expect(b.listAll("ses_other")).toEqual([])
    expect(b.getChat("ses_other")).toEqual([])
  })

  test("brand-new root session created by store A is seen by store B via otherSessionsWithOpen", () => {
    const dir = makeTempDir()
    const a = new AttentionStore(dir)
    const b = new AttentionStore(dir)

    expect(b.otherSessionsWithOpen("ses_current")).toEqual([])

    a.putItem(makeItem({ id: "new-item", sessionID: "ses_brand_new", rootSessionID: "ses_brand_new", urgency: "blocking" }))
    a.setSessionTitle("ses_brand_new", "Brand New Session")

    const others = b.otherSessionsWithOpen("ses_current")
    expect(others).toHaveLength(1)
    expect(others[0]).toMatchObject({ sessionID: "ses_brand_new", title: "Brand New Session", openCount: 1, blockingCount: 1 })
  })

  test("corrupt/partial external JSON does not wipe cached state; subsequent valid write recovers", () => {
    const dir = makeTempDir()
    const a = new AttentionStore(dir)
    a.putItem(makeItem())
    a.setChat("ses_root", [thinkingMsg])
    a.setSessionTitle("ses_root", "Root Title")

    const b = new AttentionStore(dir)
    expect(b.getChat("ses_root")).toEqual([thinkingMsg])
    expect(b.getItem("ses_root", "item-1")?.title).toBe("Choose?")

    writeFileSync(join(dir, "ses_root", "_chat.json"), "{ partial")
    writeFileSync(join(dir, "ses_root", "item-1.json"), "{ partial")
    writeFileSync(join(dir, "_titles.json"), "{ partial")

    expect(b.getChat("ses_root")).toEqual([thinkingMsg])
    expect(b.getItem("ses_root", "item-1")?.title).toBe("Choose?")
    // Title survives corrupt _titles.json (observable via an open item in that root).
    expect(b.otherSessionsWithOpen("ses_current").map((s) => s.title)).toEqual(["Root Title"])

    writeFileSync(join(dir, "ses_root", "_chat.json"), JSON.stringify({ at: Date.now(), messages: [answeredMsg] }))
    writeFileSync(join(dir, "ses_root", "item-1.json"), JSON.stringify(makeItem({ title: "Recovered", updatedAt: 5000 })))
    writeFileSync(join(dir, "_titles.json"), JSON.stringify({ ses_root: "Recovered Title" }))

    expect(b.getChat("ses_root")).toEqual([answeredMsg])
    expect(b.getItem("ses_root", "item-1")?.title).toBe("Recovered")
    expect(b.otherSessionsWithOpen("ses_current").map((s) => s.title)).toEqual(["Recovered Title"])
  })

  test("recoverChatOnReload sets fresh since on resumed messages and fails already-resent ones", () => {
    const dir = makeTempDir()
    const store = new AttentionStore(dir)
    const resentMsg: ChatMessage = { id: "m2", kind: "you", itemID: "item-1", text: "again", at: 1000, status: "thinking", since: 1000, resent: true }
    store.setChat("ses_root", [thinkingMsg, resentMsg])

    const before = Date.now()
    const toResume = store.recoverChatOnReload("ses_root")

    expect(toResume).toEqual(["m1"])
    const messages = store.getChat("ses_root")
    const resumed = messages.find((m) => m.id === "m1")
    const failed = messages.find((m) => m.id === "m2")
    expect(resumed).toMatchObject({ status: "queued", resent: true })
    if (resumed?.kind === "you") expect(resumed.since).toBeGreaterThanOrEqual(before)
    expect(failed).toMatchObject({ status: "failed" })
  })

  test("external item file whose filename differs from item.id is loaded and evicted on deletion", () => {
    const dir = makeTempDir()
    const b = new AttentionStore(dir)
    mkdirSync(join(dir, "ses_root"), { recursive: true })
    writeFileSync(join(dir, "ses_root", "alias.json"), JSON.stringify(makeItem({ id: "real-id" })))

    expect(b.getItem("ses_root", "real-id")?.id).toBe("real-id")
    expect(b.listAll("ses_root").map((i) => i.id)).toEqual(["real-id"])

    rmSync(join(dir, "ses_root", "alias.json"))
    expect(b.getItem("ses_root", "real-id")).toBeUndefined()
    expect(b.listAll("ses_root")).toEqual([])
  })

  test("external deletion of _titles.json clears cached titles", () => {
    const dir = makeTempDir()
    const a = new AttentionStore(dir)
    a.putItem(makeItem({ id: "other-item", sessionID: "ses_other_long", rootSessionID: "ses_other_long" }))
    a.setSessionTitle("ses_other_long", "Cached Title")

    const b = new AttentionStore(dir)
    expect(b.otherSessionsWithOpen("ses_current").map((s) => s.title)).toEqual(["Cached Title"])

    rmSync(join(dir, "_titles.json"))
    expect(b.otherSessionsWithOpen("ses_current").map((s) => s.title)).toEqual(["ses_other_lo"])
  })

  test("external deletion of whole session directory evicts its items and chat", () => {
    const dir = makeTempDir()
    const a = new AttentionStore(dir)
    a.putItem(makeItem())
    a.setChat("ses_root", [thinkingMsg, assistantMsg])

    const b = new AttentionStore(dir)
    expect(b.listAll("ses_root").map((i) => i.id)).toEqual(["item-1"])
    expect(b.getChat("ses_root")).toEqual([thinkingMsg, assistantMsg])

    rmSync(join(dir, "ses_root"), { recursive: true, force: true })
    expect(b.listAll("ses_root")).toEqual([])
    expect(b.getItem("ses_root", "item-1")).toBeUndefined()
    expect(b.getChat("ses_root")).toEqual([])
  })

  test("written item JSON and _titles.json have 0o600 permissions", () => {
    const dir = makeTempDir()
    const a = new AttentionStore(dir)
    a.putItem(makeItem())
    a.setSessionTitle("ses_root", "Root Title")

    expect(statSync(join(dir, "ses_root", "item-1.json")).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, "_titles.json")).mode & 0o777).toBe(0o600)
  })

  test("pause: setPause writes 0o600, getActivePause returns it, expiry removes _pause.json", () => {
    const dir = makeTempDir()
    const store = new AttentionStore(dir)
    const now = Date.now()
    const pause = { until: now + 30 * 60000, pausedAt: now, durationMinutes: 30, reason: "away" }
    store.setPause(pause)
    expect(statSync(join(dir, "_pause.json")).mode & 0o777).toBe(0o600)
    expect(store.getActivePause(now)).toEqual(pause)
    expect(store.getActivePause(pause.until)).toBeNull()
    expect(existsSync(join(dir, "_pause.json"))).toBe(false)
  })

  test("pause: clearPause removes file and reports whether a pause was active", () => {
    const dir = makeTempDir()
    const store = new AttentionStore(dir)
    const now = Date.now()
    expect(store.clearPause()).toBe(false)
    store.setPause({ until: now + 60000, pausedAt: now, durationMinutes: 30 })
    expect(store.clearPause()).toBe(true)
    expect(existsSync(join(dir, "_pause.json"))).toBe(false)
    expect(store.getActivePause()).toBeNull()
    expect(store.clearPause()).toBe(false)
    // Expired pause is not active.
    store.setPause({ until: now - 1, pausedAt: now - 60000, durationMinutes: 30 })
    expect(store.clearPause()).toBe(false)
    expect(existsSync(join(dir, "_pause.json"))).toBe(false)
  })

  test("pause: malformed file or non-finite until means not paused and never throws", () => {
    const dir = makeTempDir()
    const store = new AttentionStore(dir)
    writeFileSync(join(dir, "_pause.json"), "{ partial")
    expect(store.getActivePause()).toBeNull()
    writeFileSync(join(dir, "_pause.json"), JSON.stringify({ until: "soon", pausedAt: 1, durationMinutes: 30 }))
    expect(store.getActivePause()).toBeNull()
    writeFileSync(join(dir, "_pause.json"), JSON.stringify({ until: null, pausedAt: 1, durationMinutes: 30 }))
    expect(() => store.getActivePause()).not.toThrow()
    expect(store.getActivePause()).toBeNull()
  })

  test("pause: two instances sharing dataDir see pause and resume immediately", () => {
    const dir = makeTempDir()
    const a = new AttentionStore(dir)
    const b = new AttentionStore(dir)
    const now = Date.now()
    const pause = { until: now + 90 * 60000, pausedAt: now, durationMinutes: 90 }
    a.setPause(pause)
    expect(b.getActivePause(now)).toEqual(pause)
    expect(b.clearPause()).toBe(true)
    expect(a.getActivePause(now)).toBeNull()
    a.setPause(pause)
    expect(b.getActivePause(now)).toEqual(pause)
    expect(a.clearPause()).toBe(true)
    expect(b.getActivePause(now)).toBeNull()
  })

  test("recoverChatOnReload leaves skipIDs untouched while recovering non-skipped stale rows", () => {
    const dir = makeTempDir()
    const store = new AttentionStore(dir)
    const skipMsg: ChatMessage = { id: "m-skip", kind: "you", itemID: "item-1", text: "live", at: 1000, status: "thinking", since: 1000 }
    const skipResent: ChatMessage = { id: "m-skip-resent", kind: "you", itemID: "item-1", text: "live again", at: 1000, status: "thinking", since: 1000, resent: true }
    const resentMsg: ChatMessage = { id: "m2", kind: "you", itemID: "item-1", text: "again", at: 1000, status: "thinking", since: 1000, resent: true }
    store.setChat("ses_root", [thinkingMsg, resentMsg, skipMsg, skipResent])

    const toResume = store.recoverChatOnReload("ses_root", new Set(["m-skip", "m-skip-resent"]))

    expect(toResume).toEqual(["m1"])
    const messages = store.getChat("ses_root")
    expect(messages.find((m) => m.id === "m-skip")).toEqual(skipMsg)
    expect(messages.find((m) => m.id === "m-skip-resent")).toEqual(skipResent)
    expect(messages.find((m) => m.id === "m1")).toMatchObject({ status: "queued", resent: true })
    expect(messages.find((m) => m.id === "m2")).toMatchObject({ status: "failed" })
  })
})
