import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { resolveOptions, setupAttention, STALE_OTHER_MS } from "../src/index.js"
import { DiscussRunner, resolveFastModel, stripHeavyVariant } from "../src/discuss.js"
import { parseReconcileResponse } from "../src/catcher.js"
import type { ChatMessage, ModelSpec, SessionSnapshot } from "../src/types.js"
import { ANSWER_LOG } from "../src/queue.js"
import { AttentionStore } from "../src/store.js"

const tempDirs: string[] = []
function makeTempDir(): string {
  const base = join(process.cwd(), "tmp")
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, "ny-server-test-"))
  tempDirs.push(dir)
  return dir
}

/** Simulates another location writing _chat.json directly (bypassing this process's store). */
function writeExternalChat(queueDir: string, rootID: string, messages: unknown[], at = Date.now() + 5_000): void {
  mkdirSync(join(queueDir, rootID), { recursive: true })
  writeFileSync(join(queueDir, rootID, "_chat.json"), `${JSON.stringify({ at, messages }, null, 2)}\n`)
}

function readExternalChat(queueDir: string, rootID: string): any[] {
  return JSON.parse(readFileSync(join(queueDir, rootID, "_chat.json"), "utf8")).messages
}

function youById(chat: readonly ChatMessage[], id: string): Extract<ChatMessage, { kind: "you" }> | undefined {
  return chat.find((m): m is Extract<ChatMessage, { kind: "you" }> => m.id === id && m.kind === "you")
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

interface MockPromptCall {
  sessionID: string
  text: string
  delivery?: string | null
  resume?: boolean | null
  metadata?: Record<string, unknown>
}

function createMockContext(opts: {
  queueDir: string
  idleCatcherEnabled?: boolean
  sessions?: Record<
    string,
    {
      id: string
      parentID?: string
      title?: string
      agent?: string
      projectID?: string
      directory?: string
      location?: { directory: string }
      model?: ModelSpec
      archived?: boolean
      time?: { archived?: number | string }
    }
  >
  onSessionGet?: (sessionID: string) => void
  sessionContexts?: Record<string, any[]>
  discussReplyText?: string
  discussToolAttempt?: { tool: string; input: unknown }
  onScratchPrompt?: (input: MockPromptCall, scratchIndex: number) => Promise<string | void> | string | void
  exploreModel?: ModelSpec | null
  failPrompt?: boolean | ((sessionID: string) => boolean)
  catcherOutput?: string | ((prompt: string) => string)
}) {
  const tools = new Map<string, any>()
  const rpcHandlers: Record<string, (input: any, ctx: any) => Promise<any>> = {}
  const rpcEvents: Array<{ type: string; data: any }> = []
  const hooks: Record<string, Array<(ev: any) => any>> = {}
  const promptCalls: MockPromptCall[] = []
  const createdSessions: any[] = []
  const removedSessions: string[] = []

  const sessions = { ...(opts.sessions ?? {}) }
  const sessionContexts: Record<string, any[]> = { ...(opts.sessionContexts ?? {}) }

  const ctx: any = {
    app: { name: "opencode", version: "2.4.0", channel: "prod" },
    location: {
      directory: process.cwd(),
      project: { id: "proj_1", directory: process.cwd(), canonical: process.cwd() },
    },
    options: {
      queueDir: opts.queueDir,
      idleCatcher: { enabled: opts.idleCatcherEnabled ?? false, minChars: 40 },
    },
    rpc: {
      register: async (_def: any, handlers: any) => {
        Object.assign(rpcHandlers, handlers)
        return {
          events: {
            emit: async (type: string, data: any) => {
              rpcEvents.push({ type, data })
            },
          },
          dispose: async () => {},
        }
      },
    },
    tool: {
      transform: async (cb: (editor: any) => void) => {
        cb({
          namespace: () => {},
          add: (def: any) => {
            const eff = def.options?.namespace ? `${def.options.namespace}_${def.name}` : def.name
            tools.set(eff, def)
          },
          list: () => [...tools.values()],
          get: (id: string) => tools.get(id),
          update: () => {},
          remove: (id: string) => tools.delete(id),
        })
        return { dispose: async () => {} }
      },
      hook: async (name: string, cb: any) => {
        hooks[`tool.${name}`] ??= []
        hooks[`tool.${name}`]!.push(cb)
        return { dispose: async () => {} }
      },
    },
    permission: {
      hook: async (name: string, cb: any) => {
        hooks[`permission.${name}`] ??= []
        hooks[`permission.${name}`]!.push(cb)
        return { dispose: async () => {} }
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        opts.onSessionGet?.(sessionID)
        const s = sessions[sessionID]
        if (!s) throw new Error("not found")
        // Existing fixtures predate project scoping: default every mock session to
        // ctx.location's project unless the fixture overrides it explicitly.
        return { projectID: "proj_1", directory: process.cwd(), ...s }
      },
      create: async (input: any) => {
        const id = `ses_scratch_${createdSessions.length + 1}`
        const info = { id, parentID: input.parentID, title: input.title }
        createdSessions.push(input)
        sessions[id] = info
        sessionContexts[id] = []
        return info
      },
      remove: async ({ sessionID }: { sessionID: string }) => {
        removedSessions.push(sessionID)
      },
      update: async () => {},
      interrupt: async () => ({ interrupted: true }),
      context: async ({ sessionID }: { sessionID: string }) => sessionContexts[sessionID] ?? [],
      prompt: async (input: MockPromptCall) => {
        // Scratch discuss session prompt simulates tool calls + assistant reply
        if (input.sessionID.startsWith("ses_scratch_")) {
          const scratchIndex = Number(input.sessionID.replace("ses_scratch_", "")) || 1
          let customReply: string | undefined
          if (opts.onScratchPrompt) {
            const res = await opts.onScratchPrompt(input, scratchIndex)
            if (typeof res === "string") customReply = res
          }
          if (opts.discussToolAttempt) {
            for (const fn of hooks["tool.execute.before"] ?? []) {
              await fn({
                sessionID: input.sessionID,
                tool: opts.discussToolAttempt.tool,
                input: opts.discussToolAttempt.input,
              })
            }
          }
          sessionContexts[input.sessionID] = [
            {
              id: `msg_disc_${scratchIndex}`,
              type: "assistant",
              model: { providerID: "anthropic", id: "claude-haiku-4-5" },
              content: [{ type: "text", text: customReply ?? opts.discussReplyText ?? "Checked the code. Looks safe." }],
            },
          ]
          return { id: "inbox_scratch" }
        }
        const shouldFail = typeof opts.failPrompt === "function" ? opts.failPrompt(input.sessionID) : opts.failPrompt === true
        if (shouldFail) throw new Error("session unavailable")
        promptCalls.push(input)
        return { id: "inbox_1" }
      },
      wait: async () => {},
      hook: async (name: string, cb: any) => {
        hooks[`session.${name}`] ??= []
        hooks[`session.${name}`]!.push(cb)
        return { dispose: async () => {} }
      },
    },
    agent: {
      get: async ({ agentID }: { agentID: string }) => {
        const exploreModel =
          opts.exploreModel === undefined ? { providerID: "anthropic", id: "claude-haiku-4-5" } : opts.exploreModel
        return {
          data: agentID === "explore" ? { id: "explore", model: exploreModel } : { id: agentID, model: null },
        }
      },
    },
    model: {
      list: async () => [
        { id: "claude-haiku-4-5", providerID: "anthropic", enabled: true, capabilities: { tools: true } },
      ],
      default: async () => ({ data: { providerID: "anthropic", id: "claude-haiku-4-5" } }),
    },
    worktree: {
      list: async () => [{ directory: process.cwd() }],
    },
    experimental: {
      generate: {
        text: async (req?: { prompt?: string }) => {
          const out =
            typeof opts.catcherOutput === "function"
              ? opts.catcherOutput(req?.prompt ?? "")
              : (opts.catcherOutput ?? '{"needsAttention": false}')
          return { text: out }
        },
      },
    },
    event: {
      subscribe: async function* () {
        // idle test stream
      },
    },
  }

  return { ctx, tools, rpcHandlers, rpcEvents, hooks, promptCalls, createdSessions, removedSessions, sessionContexts }
}

describe("opencode-attention server plugin", () => {
  test("posts, prioritizes, updates, withdraws, answers, and logs to 0600 answers-log.jsonl", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main Work" } },
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      const post = env.tools.get("attention_post")
      const update = env.tools.get("attention_update")
      const withdraw = env.tools.get("attention_withdraw")
      const list = env.tools.get("attention_list")

      expect(post).toBeDefined()
      expect(update).toBeDefined()
      expect(withdraw).toBeDefined()
      expect(list).toBeDefined()

      // Post normal decision first, then blocking approval second -> blocking must sort first
      await post.execute(
        {
          id: "pick-theme",
          kind: "decision",
          urgency: "normal",
          title: "Pick color palette?",
          plainSummary: "Choose default UI palette for dashboard.",
          options: ["Light", "Dark"],
          recommended: 1,
        },
        { sessionID: "ses_root", agent: "build" },
      )
      await post.execute(
        {
          id: "deploy-prod",
          kind: "approval",
          urgency: "blocking",
          title: "Deploy v2.1 to production?",
          plainSummary: "Staging checks passed; ready to push live.",
          impact: "Updates live customer traffic",
          reversible: false,
          options: ["Deploy now", "Hold"],
        },
        { sessionID: "ses_root", agent: "build" },
      )

      // Update an open item with extra details
      await update.execute(
        { id: "deploy-prod", appendDetails: "Rollback image verified." },
        { sessionID: "ses_root", agent: "build" },
      )

      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.open.map((i) => i.id)).toEqual(["deploy-prod", "pick-theme"])
      expect(snap.open[0]?.details).toContain("Rollback image verified.")

      // Snooze deploy-prod -> moves behind pick-theme
      await env.rpcHandlers.snooze!({ sessionID: "ses_root", itemID: "deploy-prod" }, {})
      const afterSnooze = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(afterSnooze.open.map((i) => i.id)).toEqual(["pick-theme", "deploy-prod"])

      // Withdraw pick-theme
      await withdraw.execute({ id: "pick-theme", reason: "Decided in doc" }, { sessionID: "ses_root", agent: "build" })
      const afterWithdraw = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(afterWithdraw.open.map((i) => i.id)).toEqual(["deploy-prod"])

      // Answer deploy-prod -> steers session and writes 0600 answers-log.jsonl
      const ansRes = await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "deploy-prod", answer: "Deploy now", typed: false },
        {},
      )
      expect(ansRes).toEqual({ ok: true, silent: false })
      expect(env.promptCalls).toHaveLength(1)
      expect(env.promptCalls[0]?.text).toBe("[attention:deploy-prod] Deploy now")
      expect(env.promptCalls[0]?.delivery).toBe("steer")
      expect(env.promptCalls[0]?.resume).toBe(true)

      const logPath = join(queueDir, ANSWER_LOG)
      expect(existsSync(logPath)).toBe(true)
      const mode = statSync(logPath).mode & 0o777
      expect(mode).toBe(0o600)
      const records = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      expect(records).toHaveLength(1)
      expect(records[0].id).toBe("deploy-prod")
      expect(records[0].sent).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("_titles.json persists titles with 0600 permissions and reloads them in a fresh setup", async () => {
    const queueDir = makeTempDir()
    const first = createMockContext({
      queueDir,
      sessions: {
        ses_current: { id: "ses_current", title: "Current" },
        ses_other: { id: "ses_other", title: "  Other Project  " },
      },
    })
    const cleanupFirst = await setupAttention(first.ctx)
    try {
      await first.tools.get("attention_post").execute(
        { id: "other-item", title: "Choose?", plainSummary: "Pick one.", options: ["A", "B"] },
        { sessionID: "ses_other", agent: "build" },
      )
    } finally {
      await cleanupFirst()
    }

    const titlesPath = join(queueDir, "_titles.json")
    expect(existsSync(titlesPath)).toBe(true)
    expect(statSync(titlesPath).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(titlesPath, "utf8"))).toEqual({ ses_other: "Other Project" })

    const second = createMockContext({
      queueDir,
      sessions: {
        ses_current: { id: "ses_current", title: "Current" },
        ses_other: { id: "ses_other" },
      },
    })
    const cleanupSecond = await setupAttention(second.ctx)
    try {
      const snap = (await second.rpcHandlers.snapshot!({ sessionID: "ses_current" }, {})) as SessionSnapshot
      expect(snap.otherSessions.map((session) => session.title)).toEqual(["Other Project"])
    } finally {
      await cleanupSecond()
    }
  })

  test("setSessionTitle tightens permissions on an existing _titles.json", () => {
    const queueDir = makeTempDir()
    const titlesPath = join(queueDir, "_titles.json")
    writeFileSync(titlesPath, JSON.stringify({ ses_other: "Old title" }), { mode: 0o644 })
    chmodSync(titlesPath, 0o644)

    const store = new AttentionStore(queueDir)
    store.setSessionTitle("ses_other", "New title")

    expect(JSON.parse(readFileSync(titlesPath, "utf8"))).toEqual({ ses_other: "New title" })
    expect(statSync(titlesPath).mode & 0o777).toBe(0o600)
  })

  test("snapshot filters stale, archived, and deleted sessions, enriches titles, and caches session lookups", async () => {
    const queueDir = makeTempDir()
    const seed = createMockContext({
      queueDir,
      sessions: {
        ses_current: { id: "ses_current", title: "Current" },
        ses_active: { id: "ses_active", title: "Active" },
        ses_archived_flag: { id: "ses_archived_flag", archived: true },
        ses_archived_time: { id: "ses_archived_time", time: { archived: Date.now() } },
        ses_stale: { id: "ses_stale", title: "Stale" },
      },
    })
    const cleanupSeed = await setupAttention(seed.ctx)
    try {
      const post = seed.tools.get("attention_post")
      for (const [sessionID, id] of [
        ["ses_active", "active-one"],
        ["ses_active", "active-two"],
        ["ses_archived_flag", "archived-flag"],
        ["ses_archived_time", "archived-time"],
        ["ses_stale", "stale-item"],
        ["ses_deleted", "deleted-item"],
      ]) {
        await post.execute(
          { id, title: `Question ${id}`, plainSummary: "Choose.", options: ["A", "B"] },
          { sessionID, agent: "build" },
        )
      }
      const stalePath = join(queueDir, "ses_stale", "stale-item.json")
      const stale = JSON.parse(readFileSync(stalePath, "utf8"))
      const old = Date.now() - STALE_OTHER_MS - 1
      writeFileSync(stalePath, JSON.stringify({ ...stale, createdAt: old, updatedAt: old }))
    } finally {
      await cleanupSeed()
    }

    const gets = new Map<string, number>()
    const env = createMockContext({
      queueDir,
      sessions: {
        ses_current: { id: "ses_current", title: "Current" },
        ses_active: { id: "ses_active", title: "Real active title" },
        ses_archived_flag: { id: "ses_archived_flag", archived: true },
        ses_archived_time: { id: "ses_archived_time", time: { archived: Date.now() } },
        ses_stale: { id: "ses_stale", title: "Stale" },
      },
      onSessionGet: (sessionID) => gets.set(sessionID, (gets.get(sessionID) ?? 0) + 1),
    })
    const cleanup = await setupAttention(env.ctx)
    try {
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_current" }, {})) as SessionSnapshot
      expect(snap.staleOtherCount).toBe(4)
      expect(snap.otherSessions).toHaveLength(1)
      expect(snap.otherSessions[0]).toMatchObject({
        sessionID: "ses_active",
        title: "Real active title",
        openCount: 2,
      })
      const activeItems = ["active-one", "active-two"].map((id) =>
        JSON.parse(readFileSync(join(queueDir, "ses_active", `${id}.json`), "utf8")),
      )
      expect(snap.otherSessions[0]?.lastActivityAt).toBe(
        Math.max(...activeItems.map((item) => item.updatedAt || item.createdAt)),
      )

      const second = (await env.rpcHandlers.snapshot!({ sessionID: "ses_current" }, {})) as SessionSnapshot
      expect(second.staleOtherCount).toBe(4)
      for (const sessionID of [
        "ses_active",
        "ses_archived_flag",
        "ses_archived_time",
        "ses_stale",
        "ses_deleted",
      ]) {
        expect(gets.get(sessionID)).toBe(1)
      }
    } finally {
      await cleanup()
    }
  })

  test("clearStale withdraws only stale other-session items and emits changed", async () => {
    const queueDir = makeTempDir()
    const seed = createMockContext({
      queueDir,
      sessions: {
        ses_current: { id: "ses_current", title: "Current" },
        ses_active: { id: "ses_active", title: "Active" },
        ses_archived: { id: "ses_archived", archived: true },
        ses_stale: { id: "ses_stale", title: "Stale" },
      },
    })
    const cleanupSeed = await setupAttention(seed.ctx)
    try {
      const post = seed.tools.get("attention_post")
      for (const [sessionID, id] of [
        ["ses_current", "current-item"],
        ["ses_active", "active-item"],
        ["ses_archived", "archived-item"],
        ["ses_stale", "stale-item"],
        ["ses_deleted", "deleted-item"],
      ]) {
        await post.execute(
          { id, title: `Question ${id}`, plainSummary: "Choose.", options: ["A", "B"] },
          { sessionID, agent: "build" },
        )
      }
      const stalePath = join(queueDir, "ses_stale", "stale-item.json")
      const stale = JSON.parse(readFileSync(stalePath, "utf8"))
      const old = Date.now() - STALE_OTHER_MS - 1
      writeFileSync(stalePath, JSON.stringify({ ...stale, createdAt: old, updatedAt: old }))
    } finally {
      await cleanupSeed()
    }

    const env = createMockContext({
      queueDir,
      sessions: {
        ses_current: { id: "ses_current", title: "Current" },
        ses_active: { id: "ses_active", title: "Active" },
        ses_archived: { id: "ses_archived", archived: true },
        ses_stale: { id: "ses_stale", title: "Stale" },
      },
    })
    const cleanup = await setupAttention(env.ctx)
    try {
      const result = await env.rpcHandlers.clearStale!({ sessionID: "ses_current" }, {})
      expect(result).toEqual({ cleared: 3 })
      const withdrawnItems: Array<[string, string]> = [
        ["ses_archived", "archived-item"],
        ["ses_stale", "stale-item"],
        ["ses_deleted", "deleted-item"],
      ]
      for (const [sessionID, id] of withdrawnItems) {
        expect(JSON.parse(readFileSync(join(queueDir, sessionID, `${id}.json`), "utf8")).status).toBe("withdrawn")
      }
      expect(JSON.parse(readFileSync(join(queueDir, "ses_current", "current-item.json"), "utf8")).status).toBe("open")
      expect(JSON.parse(readFileSync(join(queueDir, "ses_active", "active-item.json"), "utf8")).status).toBe("open")
      expect(env.rpcEvents.some((event) => event.type === "changed" && event.data.reason === "withdrawn")).toBe(true)

      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_current" }, {})) as SessionSnapshot
      expect(snap.staleOtherCount).toBe(0)
      expect(snap.open.map((item) => item.id)).toEqual(["current-item"])
      expect(snap.otherSessions.map((session) => session.sessionID)).toEqual(["ses_active"])
    } finally {
      await cleanup()
    }
  })

  test("otherSessions, staleOtherCount, and clearStale are scoped to the current project", async () => {
    const queueDir = makeTempDir()
    const ageItem = (sessionID: string, id: string) => {
      const path = join(queueDir, sessionID, `${id}.json`)
      const item = JSON.parse(readFileSync(path, "utf8"))
      const old = Date.now() - STALE_OTHER_MS - 1
      writeFileSync(path, JSON.stringify({ ...item, createdAt: old, updatedAt: old }))
    }
    const seed = createMockContext({
      queueDir,
      sessions: {
        ses_a1: { id: "ses_a1", title: "A1", projectID: "proj-a", directory: "/repo-a" },
        ses_a2: { id: "ses_a2", title: "A2", projectID: "proj-a", directory: "/other-a" },
        ses_b1: { id: "ses_b1", title: "B1", projectID: "proj-b", directory: "/repo-b" },
        ses_adel: { id: "ses_adel", title: "A deleted", projectID: "proj-a", directory: "/repo-a" },
        ses_bdel: { id: "ses_bdel", title: "B deleted", projectID: "proj-b", directory: "/repo-b" },
        ses_legacy: { id: "ses_legacy", title: "Legacy", projectID: "proj-a", directory: "/repo-a" },
      },
    })
    const cleanupSeed = await setupAttention(seed.ctx)
    try {
      const post = seed.tools.get("attention_post")
      for (const [sessionID, id] of [
        ["ses_a1", "a1-item"],
        ["ses_a2", "a2-item"],
        ["ses_b1", "b1-item"],
        ["ses_b1", "b-stale-item"],
        ["ses_adel", "adel-item"],
        ["ses_bdel", "bdel-item"],
        ["ses_legacy", "legacy-item"],
      ]) {
        await post.execute(
          { id, title: `Question ${id}`, plainSummary: "Choose.", options: ["A", "B"] },
          { sessionID, agent: "build" },
        )
      }
      // Identity is persisted on new items.
      const b1 = JSON.parse(readFileSync(join(queueDir, "ses_b1", "b1-item.json"), "utf8"))
      expect(b1.projectID).toBe("proj-b")
      expect(b1.directory).toBe("/repo-b")
      ageItem("ses_b1", "b-stale-item")
      ageItem("ses_adel", "adel-item")
      ageItem("ses_bdel", "bdel-item")
      // Legacy item: strip stored identity as if written before this feature.
      const legacyPath = join(queueDir, "ses_legacy", "legacy-item.json")
      const legacy = JSON.parse(readFileSync(legacyPath, "utf8"))
      delete legacy.projectID
      delete legacy.directory
      const old = Date.now() - STALE_OTHER_MS - 1
      writeFileSync(legacyPath, JSON.stringify({ ...legacy, createdAt: old, updatedAt: old }))
    } finally {
      await cleanupSeed()
    }

    const env = createMockContext({
      queueDir,
      sessions: {
        ses_a1: { id: "ses_a1", title: "A1", projectID: "proj-a", directory: "/repo-a" },
        ses_a2: { id: "ses_a2", title: "A2", projectID: "proj-a", directory: "/other-a" },
        ses_b1: { id: "ses_b1", title: "B1", projectID: "proj-b", directory: "/repo-b" },
      },
    })
    const cleanup = await setupAttention(env.ctx)
    try {
      const snapA = (await env.rpcHandlers.snapshot!({ sessionID: "ses_a1" }, {})) as SessionSnapshot
      // Same project (different directory) is visible; proj-b is not, live or deleted.
      expect(snapA.otherSessions.map((s) => s.sessionID)).toEqual(["ses_a2"])
      // Only the deleted same-project aged item counts stale; foreign/legacy count nowhere.
      expect(snapA.staleOtherCount).toBe(1)
      expect(snapA.open[0]?.projectID).toBe("proj-a")

      const snapB = (await env.rpcHandlers.snapshot!({ sessionID: "ses_b1" }, {})) as SessionSnapshot
      expect(snapB.otherSessions).toEqual([])
      expect(snapB.staleOtherCount).toBe(1)

      const result = await env.rpcHandlers.clearStale!({ sessionID: "ses_a1" }, {})
      expect(result).toEqual({ cleared: 1 })
      const statusOf = (sessionID: string, id: string) =>
        JSON.parse(readFileSync(join(queueDir, sessionID, `${id}.json`), "utf8")).status
      expect(statusOf("ses_adel", "adel-item")).toBe("withdrawn")
      expect(statusOf("ses_b1", "b1-item")).toBe("open")
      expect(statusOf("ses_b1", "b-stale-item")).toBe("open")
      expect(statusOf("ses_bdel", "bdel-item")).toBe("open")
      expect(statusOf("ses_legacy", "legacy-item")).toBe("open")
      expect(statusOf("ses_a2", "a2-item")).toBe("open")

      // Pause stays global across projects.
      await env.rpcHandlers.pause!({ sessionID: "ses_a1", action: "pause" }, {})
      const snapB2 = (await env.rpcHandlers.snapshot!({ sessionID: "ses_b1" }, {})) as SessionSnapshot
      expect(snapB2.pause).not.toBeNull()
    } finally {
      await cleanup()
    }
  })

  test("linked worktrees with different project ids group by canonical folder", async () => {
    const queueDir = makeTempDir()
    const mainRepo = join(queueDir, "main-repo")
    const wtRepo = join(queueDir, "wt-repo")
    const otherRepo = join(queueDir, "other-repo")
    mkdirSync(join(mainRepo, ".git", "worktrees", "wt1"), { recursive: true })
    writeFileSync(join(mainRepo, ".git", "worktrees", "wt1", "commondir"), "../..\n")
    mkdirSync(wtRepo, { recursive: true })
    writeFileSync(join(wtRepo, ".git"), `gitdir: ${join(mainRepo, ".git", "worktrees", "wt1")}\n`)
    mkdirSync(join(otherRepo, ".git"), { recursive: true })

    const seed = createMockContext({
      queueDir,
      sessions: {
        ses_main: { id: "ses_main", title: "Main", projectID: "id-main", directory: mainRepo },
        ses_wt: { id: "ses_wt", title: "Worktree", projectID: "id-wt", directory: wtRepo },
        ses_other: { id: "ses_other", title: "Other", projectID: "id-other", directory: otherRepo },
        ses_wtdel: { id: "ses_wtdel", title: "WT deleted", projectID: "id-wtdel", directory: wtRepo },
      },
    })
    const cleanupSeed = await setupAttention(seed.ctx)
    try {
      const post = seed.tools.get("attention_post")
      for (const [sessionID, id] of [
        ["ses_main", "main-item"],
        ["ses_wt", "wt-item"],
        ["ses_other", "other-item"],
        ["ses_wtdel", "wtdel-item"],
      ]) {
        await post.execute(
          { id, title: `Question ${id}`, plainSummary: "Choose.", options: ["A", "B"] },
          { sessionID, agent: "build" },
        )
      }
      const wtItem = JSON.parse(readFileSync(join(queueDir, "ses_wt", "wt-item.json"), "utf8"))
      expect(wtItem.canonical).toBe(realpathSync(mainRepo))
      const delPath = join(queueDir, "ses_wtdel", "wtdel-item.json")
      const delItem = JSON.parse(readFileSync(delPath, "utf8"))
      const old = Date.now() - STALE_OTHER_MS - 1
      writeFileSync(delPath, JSON.stringify({ ...delItem, createdAt: old, updatedAt: old }))
    } finally {
      await cleanupSeed()
    }

    const env = createMockContext({
      queueDir,
      sessions: {
        ses_main: { id: "ses_main", title: "Main", projectID: "id-main", directory: mainRepo },
        ses_wt: { id: "ses_wt", title: "Worktree", projectID: "id-wt", directory: wtRepo },
        ses_other: { id: "ses_other", title: "Other", projectID: "id-other", directory: otherRepo },
      },
    })
    const cleanup = await setupAttention(env.ctx)
    try {
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_main" }, {})) as SessionSnapshot
      expect(snap.otherSessions.map((s) => s.sessionID)).toEqual(["ses_wt"])
      expect(snap.staleOtherCount).toBe(1)
      // Removed worktree folder: the deleted session still groups by its stored canonical.
      rmSync(wtRepo, { recursive: true, force: true })
      const result = await env.rpcHandlers.clearStale!({ sessionID: "ses_main" }, {})
      expect(result).toEqual({ cleared: 1 })
      const statusOf = (sessionID: string, id: string) =>
        JSON.parse(readFileSync(join(queueDir, sessionID, `${id}.json`), "utf8")).status
      expect(statusOf("ses_wtdel", "wtdel-item")).toBe("withdrawn")
      expect(statusOf("ses_wt", "wt-item")).toBe("open")
      expect(statusOf("ses_other", "other-item")).toBe("open")
    } finally {
      await cleanup()
    }
  })

  test("submodule layouts stay isolated; linked worktrees group with their main repo", async () => {
    const queueDir = makeTempDir()
    const superDir = join(queueDir, "super-repo")
    const wtDir = join(queueDir, "wt-repo")
    const subDir = join(superDir, "sub")
    const sub2Dir = join(superDir, "sub2")
    const subWtDir = join(queueDir, "sub-wt")
    // Main (super) repo with a linked worktree.
    mkdirSync(join(superDir, ".git", "worktrees", "wt1"), { recursive: true })
    writeFileSync(join(superDir, ".git", "worktrees", "wt1", "commondir"), "../..\n")
    mkdirSync(wtDir, { recursive: true })
    writeFileSync(join(wtDir, ".git"), `gitdir: ${join(superDir, ".git", "worktrees", "wt1")}\n`)
    // Submodule: its gitdir is a full git dir under .git/modules/<sub> (no commondir file).
    mkdirSync(join(superDir, ".git", "modules", "sub"), { recursive: true })
    mkdirSync(subDir, { recursive: true })
    writeFileSync(join(subDir, ".git"), `gitdir: ${join(superDir, ".git", "modules", "sub")}\n`)
    // Worktree of the submodule: gitdir under the submodule's worktrees/, commondir back to it.
    mkdirSync(join(superDir, ".git", "modules", "sub", "worktrees", "subwt"), { recursive: true })
    writeFileSync(join(superDir, ".git", "modules", "sub", "worktrees", "subwt", "commondir"), "../..\n")
    mkdirSync(subWtDir, { recursive: true })
    writeFileSync(
      join(subWtDir, ".git"),
      `gitdir: ${join(superDir, ".git", "modules", "sub", "worktrees", "subwt")}\n`,
    )
    // Sibling submodule with its own gitdir.
    mkdirSync(join(superDir, ".git", "modules", "sub2"), { recursive: true })
    mkdirSync(sub2Dir, { recursive: true })
    writeFileSync(join(sub2Dir, ".git"), `gitdir: ${join(superDir, ".git", "modules", "sub2")}\n`)

    const env = createMockContext({
      queueDir,
      sessions: {
        ses_super: { id: "ses_super", title: "Super", projectID: "id-super", directory: superDir },
        ses_wt: { id: "ses_wt", title: "Worktree", projectID: "id-wt", directory: wtDir },
        ses_sub: { id: "ses_sub", title: "Submodule", projectID: "id-sub", directory: subDir },
        ses_subwt: { id: "ses_subwt", title: "Submodule worktree", projectID: "id-subwt", directory: subWtDir },
        ses_sub2: { id: "ses_sub2", title: "Sibling submodule", projectID: "id-sub2", directory: sub2Dir },
      },
    })
    const cleanup = await setupAttention(env.ctx)
    try {
      const post = env.tools.get("attention_post")
      for (const [sessionID, id] of [
        ["ses_super", "super-item"],
        ["ses_wt", "wt-item"],
        ["ses_sub", "sub-item"],
        ["ses_subwt", "subwt-item"],
        ["ses_sub2", "sub2-item"],
      ]) {
        await post.execute(
          { id, title: `Question ${id}`, plainSummary: "Choose.", options: ["A", "B"] },
          { sessionID, agent: "build" },
        )
      }
      const canonicalOf = (sessionID: string, id: string) =>
        JSON.parse(readFileSync(join(queueDir, sessionID, `${id}.json`), "utf8")).canonical
      expect(canonicalOf("ses_super", "super-item")).toBe(realpathSync(superDir))
      expect(canonicalOf("ses_wt", "wt-item")).toBe(realpathSync(superDir))
      expect(canonicalOf("ses_sub", "sub-item")).toBe(realpathSync(join(superDir, ".git", "modules", "sub")))
      expect(canonicalOf("ses_subwt", "subwt-item")).toBe(realpathSync(join(superDir, ".git", "modules", "sub")))
      expect(canonicalOf("ses_sub2", "sub2-item")).toBe(realpathSync(join(superDir, ".git", "modules", "sub2")))

      const snapSuper = (await env.rpcHandlers.snapshot!({ sessionID: "ses_super" }, {})) as SessionSnapshot
      expect(snapSuper.otherSessions.map((s) => s.sessionID)).toEqual(["ses_wt"])
      const snapSub = (await env.rpcHandlers.snapshot!({ sessionID: "ses_sub" }, {})) as SessionSnapshot
      expect(snapSub.otherSessions.map((s) => s.sessionID)).toEqual(["ses_subwt"])
    } finally {
      await cleanup()
    }
  })

  test("global project sessions scope by directory", async () => {
    const queueDir = makeTempDir()
    const sessions = {
      ses_cur: { id: "ses_cur", title: "Current", projectID: "global", directory: "/repo-x" },
      ses_same: { id: "ses_same", title: "Same dir", projectID: "global", directory: "/repo-x/" },
      ses_diff: { id: "ses_diff", title: "Diff dir", projectID: "global", directory: "/repo-y" },
    }
    const env = createMockContext({ queueDir, sessions })
    const cleanup = await setupAttention(env.ctx)
    try {
      const post = env.tools.get("attention_post")
      for (const [sessionID, id] of [
        ["ses_cur", "cur-item"],
        ["ses_same", "same-item"],
        ["ses_diff", "diff-item"],
      ]) {
        await post.execute(
          { id, title: `Question ${id}`, plainSummary: "Choose.", options: ["A", "B"] },
          { sessionID, agent: "build" },
        )
      }
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_cur" }, {})) as SessionSnapshot
      expect(snap.otherSessions.map((s) => s.sessionID)).toEqual(["ses_same"])
      expect(snap.staleOtherCount).toBe(0)
    } finally {
      await cleanup()
    }
  })

  test("transient session lookup errors preserve recent other sessions while not-found errors can be cleared", async () => {
    const queueDir = makeTempDir()
    const seed = createMockContext({ queueDir })
    const cleanupSeed = await setupAttention(seed.ctx)
    try {
      const post = seed.tools.get("attention_post")
      for (const [sessionID, id] of [
        ["ses_transient", "transient-item"],
        ["ses_missing", "missing-item"],
      ]) {
        await post.execute(
          { id, title: `Question ${id}`, plainSummary: "Choose.", options: ["A", "B"] },
          { sessionID, agent: "build" },
        )
      }
    } finally {
      await cleanupSeed()
    }

    const env = createMockContext({
      queueDir,
      sessions: { ses_current: { id: "ses_current", title: "Current" } },
      onSessionGet: (sessionID) => {
        if (sessionID === "ses_transient") throw new Error("database busy")
        if (sessionID === "ses_missing") throw new Error("not found")
      },
    })
    const cleanup = await setupAttention(env.ctx)
    try {
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_current" }, {})) as SessionSnapshot
      expect(snap.otherSessions.map((session) => session.sessionID)).toEqual(["ses_transient"])
      expect(snap.staleOtherCount).toBe(1)

      const result = await env.rpcHandlers.clearStale!({ sessionID: "ses_current" }, {})
      expect(result).toEqual({ cleared: 1 })
      expect(JSON.parse(readFileSync(join(queueDir, "ses_transient", "transient-item.json"), "utf8")).status).toBe("open")
      expect(JSON.parse(readFileSync(join(queueDir, "ses_missing", "missing-item.json"), "utf8")).status).toBe("withdrawn")
    } finally {
      await cleanup()
    }
  })

  test("silent ack records without enqueuing a session prompt and surfaces in context hook, while ack with comment wakes/steers session", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Session" } },
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      const post = env.tools.get("attention_post")
      await post.execute(
        {
          id: "fyi-offline",
          kind: "ack",
          title: "Fallback: bash running offline",
          plainSummary: "Sandbox prevented network access; using fetch tool instead.",
        },
        { sessionID: "ses_root", agent: "build" },
      )
      await post.execute(
        {
          id: "fyi-skipped",
          kind: "ack",
          title: "Skipped flaky visual test",
          plainSummary: "Skipped 1 visual test due to missing font.",
        },
        { sessionID: "ses_root", agent: "build" },
      )

      // 1. Plain acknowledge -> truly silent (no session.prompt call at all, surfaced in context hook)
      const silentRes = await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "fyi-offline", answer: "Acknowledge", typed: false },
        {},
      )
      expect(silentRes).toEqual({ ok: true, silent: true })
      expect(env.promptCalls).toHaveLength(0)

      const ctxEvent: any = { sessionID: "ses_root", system: [], tools: {} }
      for (const fn of env.hooks["session.context"] ?? []) await fn(ctxEvent)
      const injected = ctxEvent.system.map((s: any) => s.text).join("\n")
      expect(injected).toContain("[attention:fyi-offline] Acknowledge")

      // 2. Typed comment/override on ack -> NOT silent (enqueues prompt with resume: true, steer)
      const wakeRes = await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "fyi-skipped", answer: "Don't skip it, install the font instead", typed: true },
        {},
      )
      expect(wakeRes).toEqual({ ok: true, silent: false })
      expect(env.promptCalls).toHaveLength(1)
      expect(env.promptCalls[0]?.resume).toBe(true)
      expect(env.promptCalls[0]?.delivery).toBe("steer")
    } finally {
      await cleanup()
    }
  })

  test("rolls up subagent items to root session and delivers answer back to subagent", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({
      queueDir,
      sessions: {
        ses_root: { id: "ses_root", title: "Orchestrator" },
        ses_child: { id: "ses_child", parentID: "ses_root", agent: "explore" },
      },
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      const post = env.tools.get("attention_post")
      await post.execute(
        {
          id: "child-q",
          kind: "decision",
          title: "Keep legacy endpoint?",
          plainSummary: "Found unused v1 endpoint during cleanup.",
          options: ["Delete it", "Keep it"],
        },
        { sessionID: "ses_child", agent: "explore" },
      )

      // Visible in root session's panel, tagged with subagent
      const rootSnap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(rootSnap.open).toHaveLength(1)
      expect(rootSnap.open[0]?.originAgent).toBe("explore")
      expect(rootSnap.open[0]?.sessionID).toBe("ses_child")

      // Answering from root panel delivers directly to ses_child
      await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "child-q", answer: "Keep it", typed: false },
        {},
      )
      expect(env.promptCalls[0]?.sessionID).toBe("ses_child")
    } finally {
      await cleanup()
    }
  })

  test("rolls back item to open when session.prompt fails", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({
      queueDir,
      failPrompt: true,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      await env.tools.get("attention_post").execute(
        { id: "rb-item", title: "Proceed?", plainSummary: "Confirm step.", options: ["Yes"] },
        { sessionID: "ses_root", agent: "build" },
      )
      const res = await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "rb-item", answer: "Yes", typed: false },
        {},
      )
      expect(res.ok).toBe(false)
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.open).toHaveLength(1)
      expect(snap.open[0]?.id).toBe("rb-item")
      const logLines = readFileSync(join(queueDir, ANSWER_LOG), "utf8").trim().split("\n")
      expect(JSON.parse(logLines[0]!).rolledBack).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("DISCUSS runs read-only scratch session, verifies quote, triggers undoable 5s close, and cleans up scratch session", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      discussReplyText: [
        "Option 1 keeps staging untouched.",
        "[attention-context:pick-env]",
        "- Verified staging config in src/config.ts:12",
        "[attention-close:pick-env] Use staging | quote: let us use staging",
      ].join("\n"),
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      await env.tools.get("attention_post").execute(
        { id: "pick-env", title: "Which env?", plainSummary: "Choose target.", options: ["Use staging", "Use prod"] },
        { sessionID: "ses_root", agent: "build" },
      )
      const sent = await env.rpcHandlers.sendChat!(
        { sessionID: "ses_root", itemID: "pick-env", text: "Okay, let us use staging." },
        {},
      )
      expect(sent.ok).toBe(true)

      // Wait briefly for async discuss run to settle
      await Bun.sleep(40)

      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.pendingClose).not.toBeNull()
      expect(snap.pendingClose?.decision).toBe("Use staging")
      // Scratch session must NOT have parentID (prevents <background-result> leak into main session)
      expect(env.createdSessions[0]?.parentID).toBeUndefined()
      // Scratch session was removed immediately after replying
      expect(env.removedSessions).toEqual(["ses_scratch_1"])
      // Snapshot must have zero own properties with value `undefined` (OpenCode strict RPC JSON validator)
      const hasUndefinedValue = (v: unknown): boolean => {
        if (v === undefined) return true
        if (Array.isArray(v)) return v.some(hasUndefinedValue)
        if (v && typeof v === "object") return Object.values(v).some(hasUndefinedValue)
        return false
      }
      expect(hasUndefinedValue(snap)).toBe(false)

      // Undo cancels the pending close before 5s passes
      const undone = await env.rpcHandlers.undoClose!({ sessionID: "ses_root" }, {})
      expect(undone.ok).toBe(true)
      const afterUndo = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(afterUndo.pendingClose).toBeNull()
      expect(afterUndo.open).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })

  test("DISCUSS guard blocks mutating tool call inside scratch session", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      discussToolAttempt: { tool: "write", input: { path: "evil.txt", content: "x" } },
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      await env.tools.get("attention_post").execute(
        { id: "guard-test", title: "Check guard", plainSummary: "Test guard.", options: ["Ok"] },
        { sessionID: "ses_root", agent: "build" },
      )
      await env.rpcHandlers.sendChat!(
        { sessionID: "ses_root", itemID: "guard-test", text: "Check the file" },
        {},
      )
      await Bun.sleep(40)
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      const ownerMsg = snap.chat.find((m) => m.kind === "you")
      expect(ownerMsg?.kind === "you" && ownerMsg.status).toBe("failed")
      expect(ownerMsg?.kind === "you" && ownerMsg.reason).toContain("read-only DISCUSS chat refuses tool")
    } finally {
      await cleanup()
    }
  })

  test("Idle Attention Catcher auto-captures buried question when agent goes idle without posting", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({
      queueDir,
      idleCatcherEnabled: true,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      sessionContexts: {
        ses_root: [
          {
            id: "msg_asst_99",
            type: "assistant",
            content: [
              {
                type: "text",
                text: "I refactored the worker pool and verified unit tests. However, before I run the production migration, should I drop the legacy events table or keep it as a backup for 7 days?",
              },
            ],
          },
        ],
      },
      catcherOutput: JSON.stringify({
        needsAttention: true,
        kind: "approval",
        urgency: "blocking",
        id: "drop-legacy-table",
        title: "Drop legacy events table or keep 7-day backup?",
        plainSummary: "Migration is ready; decide whether to drop the old table now or retain it for 7 days.",
        reversible: false,
        options: ["Keep 7-day backup (recommended)", "Drop immediately"],
        recommended: 0,
      }),
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      const idleHooks = env.hooks["session.experimental.idle"] ?? []
      expect(idleHooks.length).toBe(1)
      await idleHooks[0]!({ sessionID: "ses_root", background: [] })

      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.open).toHaveLength(1)
      expect(snap.open[0]?.id).toBe("drop-legacy-table")
      expect(snap.open[0]?.autoCaptured).toBe(true)
      expect(snap.open[0]?.kind).toBe("approval")

      // Running idle hook again for the same assistant message must NOT duplicate
      await idleHooks[0]!({ sessionID: "ses_root", background: [] })
      const snap2 = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap2.open).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })

  test("batchAck clears safe ack items silently and leaves non-ack or irreversible items open", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      const post = env.tools.get("attention_post")
      await post.execute({ id: "ack-1", kind: "ack", title: "Note 1", plainSummary: "FYI 1" }, { sessionID: "ses_root", agent: "build" })
      await post.execute({ id: "ack-2", kind: "ack", title: "Note 2", plainSummary: "FYI 2" }, { sessionID: "ses_root", agent: "build" })
      await post.execute(
        { id: "dec-1", kind: "decision", title: "Choice", plainSummary: "Pick one", options: ["A", "B"] },
        { sessionID: "ses_root", agent: "build" },
      )

      const res = await env.rpcHandlers.batchAck!({ sessionID: "ses_root" }, {})
      expect(res).toEqual({ acked: 2, errors: [] })
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.open.map((i) => i.id)).toEqual(["dec-1"])
      expect(env.promptCalls).toHaveLength(0)
    } finally {
      await cleanup()
    }
  })

  test("resolveOptions defaults discuss.maxTurns to 6, and stripHeavyVariant / resolveFastModel handle variants", async () => {
    const defaults = resolveOptions(undefined)
    expect(defaults.discuss.maxTurns).toBe(6)
    expect(defaults.autoCloseWhenEmpty).toBe(true)
    expect(resolveOptions({ autoCloseWhenEmpty: false }).autoCloseWhenEmpty).toBe(false)
    expect(defaults.composerPillScope).toBe("repo")
    expect(resolveOptions({ composerPillScope: "session" }).composerPillScope).toBe("session")
    expect(resolveOptions({ composerPillScope: "bogus" as never }).composerPillScope).toBe("repo")

    // stripHeavyVariant strips #max / #xhigh / #high and preserves #low / #medium / #minimal / #none
    for (const heavy of ["max", "xhigh", "high", "HIGH"]) {
      expect(stripHeavyVariant({ providerID: "anthropic", id: "claude-sonnet-4-5", variant: heavy })).toEqual({
        providerID: "anthropic",
        id: "claude-sonnet-4-5",
      })
    }
    for (const light of ["low", "medium", "minimal", "none"]) {
      expect(stripHeavyVariant({ providerID: "anthropic", id: "claude-sonnet-4-5", variant: light })).toEqual({
        providerID: "anthropic",
        id: "claude-sonnet-4-5",
        variant: light,
      })
    }

    const queueDir = makeTempDir()

    // Inheriting from explore agent strips heavy variant
    const exploreHeavy = createMockContext({
      queueDir,
      exploreModel: { providerID: "anthropic", id: "claude-sonnet-4-5", variant: "xhigh" },
    })
    expect(await resolveFastModel(exploreHeavy.ctx, undefined, "ses_root")).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4-5",
    })

    // Inheriting from explore agent preserves light variant
    const exploreLight = createMockContext({
      queueDir,
      exploreModel: { providerID: "anthropic", id: "claude-sonnet-4-5", variant: "low" },
    })
    expect(await resolveFastModel(exploreLight.ctx, undefined, "ses_root")).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4-5",
      variant: "low",
    })

    // Inheriting from session model strips heavy variant and preserves medium
    const sessionHeavy = createMockContext({
      queueDir,
      exploreModel: null,
      sessions: {
        ses_heavy: { id: "ses_heavy", model: { providerID: "openai", id: "gpt-5", variant: "max" } },
        ses_med: { id: "ses_med", model: { providerID: "openai", id: "gpt-5", variant: "medium" } },
      },
    })
    expect(await resolveFastModel(sessionHeavy.ctx, undefined, "ses_heavy")).toEqual({
      providerID: "openai",
      id: "gpt-5",
    })
    expect(await resolveFastModel(sessionHeavy.ctx, undefined, "ses_med")).toEqual({
      providerID: "openai",
      id: "gpt-5",
      variant: "medium",
    })

    // Explicit configured discuss.model / idleCatcher.model preserved verbatim (including #max)
    const explicit = resolveOptions({
      discuss: { model: "anthropic/claude-opus-4-6#max" },
      idleCatcher: { model: "openai/gpt-5#max" },
    })
    expect(await resolveFastModel(exploreHeavy.ctx, explicit.discuss.model, "ses_root")).toEqual({
      providerID: "anthropic",
      id: "claude-opus-4-6",
      variant: "max",
    })
    expect(await resolveFastModel(exploreHeavy.ctx, explicit.idleCatcher.model, "ses_root")).toEqual({
      providerID: "openai",
      id: "gpt-5",
      variant: "max",
    })
  })

  test("Explain simply on ack stays silent when acknowledged, while custom DISCUSS chat wakes session", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      discussReplyText: "Plain explanation: this only affects local cache.",
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      const post = env.tools.get("attention_post")
      await post.execute(
        { id: "ack-explain", kind: "ack", title: "Cache fallback used", plainSummary: "Used local cache." },
        { sessionID: "ses_root", agent: "build" },
      )
      await post.execute(
        { id: "ack-custom", kind: "ack", title: "Skipped lint step", plainSummary: "Skipped lint in dry run." },
        { sessionID: "ses_root", agent: "build" },
      )

      // Explain simply -> Acknowledge stays silent
      const explainRes = await env.rpcHandlers.sendChat!(
        { sessionID: "ses_root", itemID: "ack-explain", text: "", explainSimply: true },
        {},
      )
      expect(explainRes.ok).toBe(true)
      await Bun.sleep(40)
      const silentAck = await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "ack-explain", answer: "Acknowledge", typed: false },
        {},
      )
      expect(silentAck).toEqual({ ok: true, silent: true })
      expect(env.promptCalls).toHaveLength(0)

      // Custom DISCUSS message -> Acknowledge wakes/steers session
      const customChatRes = await env.rpcHandlers.sendChat!(
        { sessionID: "ses_root", itemID: "ack-custom", text: "Does this affect CI checks?" },
        {},
      )
      expect(customChatRes.ok).toBe(true)
      await Bun.sleep(40)
      const wakeAck = await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "ack-custom", answer: "Acknowledge", typed: false },
        {},
      )
      expect(wakeAck).toEqual({ ok: true, silent: false })
      expect(env.promptCalls).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })

  test("DISCUSS debounces duplicates, serializes per-item runs, skips queued run if closed, and normalizes close option", async () => {
    const queueDir = makeTempDir()
    let activeScratch = 0
    let maxConcurrentScratch = 0
    const scratchPrompts: string[] = []
    let releaseFirst: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstGateResolve: (() => void) | undefined
    let firstGate = new Promise<void>((resolve) => {
      firstGateResolve = resolve
    })

    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      onScratchPrompt: async (input, scratchIndex) => {
        activeScratch += 1
        maxConcurrentScratch = Math.max(maxConcurrentScratch, activeScratch)
        scratchPrompts.push(input.text)
        try {
          if (scratchIndex === 2) {
            // Simulate a read-only tool call on first serialized run so `checked` is recorded
            for (const fn of env.hooks["tool.execute.before"] ?? []) {
              await fn({ sessionID: input.sessionID, tool: "read", input: { path: "package.json" } })
            }
            releaseFirst?.()
            await firstGate
            return "First reply: verified package.json scripts."
          }
          if (scratchIndex === 3) {
            return "Second reply: follow-up confirmed."
          }
          if (scratchIndex === 4) {
            await firstGate
            return "In-flight reply before close."
          }
          if (scratchIndex === 5) {
            return [
              "Staging is ready.",
              "[attention-close:norm-close] 1) Use staging [Recommended] | quote: go with staging",
            ].join("\n")
          }
          return "Debounced reply."
        } finally {
          activeScratch -= 1
        }
      },
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      const post = env.tools.get("attention_post")

      // 1. Duplicate debounce within 1500ms
      await post.execute(
        { id: "dup-item", title: "Duplicate test", plainSummary: "Test debounce.", options: ["Ok"] },
        { sessionID: "ses_root", agent: "build" },
      )
      const dup1 = await env.rpcHandlers.sendChat!(
        { sessionID: "ses_root", itemID: "dup-item", text: "Same question twice" },
        {},
      )
      const dup2 = await env.rpcHandlers.sendChat!(
        { sessionID: "ses_root", itemID: "dup-item", text: "Same question twice" },
        {},
      )
      expect(dup1.ok).toBe(true)
      expect(dup2.ok).toBe(true)
      expect(dup2.messageID).toBe(dup1.messageID)
      await Bun.sleep(40)
      const dupSnap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      const dupOwnerMsgs = dupSnap.chat.filter((m) => m.itemID === "dup-item" && m.kind === "you")
      expect(dupOwnerMsgs).toHaveLength(1)
      expect(env.createdSessions).toHaveLength(1)

      // 2. Per-item serialization: second waits for first and sees first's reply & checked
      await post.execute(
        { id: "serial-item", title: "Serial test", plainSummary: "Test order.", options: ["A", "B"] },
        { sessionID: "ses_root", agent: "build" },
      )
      await env.rpcHandlers.sendChat!(
        { sessionID: "ses_root", itemID: "serial-item", text: "First question" },
        {},
      )
      await firstStarted
      await env.rpcHandlers.sendChat!(
        { sessionID: "ses_root", itemID: "serial-item", text: "Second question" },
        {},
      )
      await Bun.sleep(20)
      expect(env.createdSessions).toHaveLength(2)
      expect(maxConcurrentScratch).toBe(1)

      firstGateResolve?.()
      await Bun.sleep(50)
      expect(maxConcurrentScratch).toBe(1)
      expect(env.createdSessions).toHaveLength(3)
      expect(scratchPrompts[2]).toContain("First reply: verified package.json scripts.")
      expect(scratchPrompts[2]).toContain("package.json")

      // 3. Item closes while second message is queued -> second fails cleanly without spawning a scratch session
      firstGate = new Promise<void>((resolve) => {
        firstGateResolve = resolve
      })
      await post.execute(
        { id: "close-while-queued", title: "Close queued", plainSummary: "Test close.", options: ["Yes", "No"] },
        { sessionID: "ses_root", agent: "build" },
      )
      await env.rpcHandlers.sendChat!(
        { sessionID: "ses_root", itemID: "close-while-queued", text: "Queued first" },
        {},
      )
      await Bun.sleep(15)
      const queuedSecond = await env.rpcHandlers.sendChat!(
        { sessionID: "ses_root", itemID: "close-while-queued", text: "Queued second" },
        {},
      )
      await env.rpcHandlers.dismiss!({ sessionID: "ses_root", itemID: "close-while-queued", reason: "No longer needed" }, {})
      firstGateResolve?.()
      await Bun.sleep(50)
      // Still only 4 scratch sessions total (scratch #4 ran for "Queued first"; none spawned for "Queued second")
      expect(env.createdSessions).toHaveLength(4)
      const closedSnap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      const secondMsg = closedSnap.chat.find((m) => m.id === queuedSecond.messageID)
      expect(secondMsg?.kind === "you" && secondMsg.status).toBe("failed")
      expect(secondMsg?.kind === "you" && secondMsg.reason).toBe("This item is no longer open.")

      // 4. scheduleCloseFromChat normalizes '1) Use staging [Recommended]' to 'Use staging'
      await post.execute(
        { id: "norm-close", title: "Pick env", plainSummary: "Choose target.", options: ["Use staging", "Use prod"] },
        { sessionID: "ses_root", agent: "build" },
      )
      await env.rpcHandlers.sendChat!(
        { sessionID: "ses_root", itemID: "norm-close", text: "Let us go with staging" },
        {},
      )
      await Bun.sleep(40)
      const normSnap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(normSnap.pendingClose?.decision).toBe("Use staging")
    } finally {
      await cleanup()
    }
  })

  test("Idle Reconciler auto-withdraws resolved items, protects freshly posted items, normalizes ack capture, and parseReconcileResponse enforces allowNewCapture", async () => {
    // Unit test parseReconcileResponse: suppresses capture when allowNewCapture is false while honoring valid withdraws
    const parsed = parseReconcileResponse(
      JSON.stringify({
        withdraw: [
          { id: "open-1", reason: "Resolved in chat" },
          { id: "nonexistent-id", reason: "Should be ignored" },
        ],
        capture: {
          kind: "decision",
          id: "extra-item",
          title: "Should be suppressed",
          plainSummary: "Suppressed when allowNewCapture is false.",
          options: ["A", "B"],
        },
      }),
      new Set(["open-1"]),
      false,
    )
    expect(parsed.withdraw).toEqual([{ id: "open-1", reason: "Resolved in chat" }])
    expect(parsed.capture).toBeUndefined()

    // Integration test: auto-withdraw old item even when new item posted in same turn, never withdraw new item, ignore unknown IDs
    const queueDir = makeTempDir()
    let reconcileMode: "withdraw" | "ack-capture" = "withdraw"
    const env = createMockContext({
      queueDir,
      idleCatcherEnabled: true,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      sessionContexts: {
        ses_root: [
          { id: "msg_u_1", type: "user", text: "Go ahead and use PostgreSQL for the old question." },
          {
            id: "msg_a_1",
            type: "assistant",
            content: [
              {
                type: "text",
                text: "Got it, using PostgreSQL as requested. I also posted a new item for the deployment window.",
              },
            ],
          },
        ],
      },
      catcherOutput: () =>
        reconcileMode === "withdraw"
          ? JSON.stringify({
              withdraw: [
                { id: "old-db", reason: "User chose PostgreSQL in chat" },
                { id: "fresh-deploy", reason: "Must never withdraw freshly posted item" },
                { id: "unknown-item", reason: "Invalid ID" },
              ],
              capture: {
                kind: "decision",
                id: "ignored-capture",
                title: "Ignored because item posted in turn",
                plainSummary: "Should not be captured.",
                options: ["Yes"],
              },
            })
          : JSON.stringify({
              withdraw: [],
              capture: {
                kind: "ack",
                urgency: "normal",
                id: "offline-fallback",
                title: "Used cached fixtures offline",
                plainSummary: "Network was disabled so cached fixtures were used instead.",
                options: ["OK", "Retry", "Skip"],
                recommended: 1,
              },
            }),
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      const post = env.tools.get("attention_post")
      const idleHook = env.hooks["session.experimental.idle"]![0]!

      // Post old-db in an earlier turn and flush turn tracking
      await post.execute(
        { id: "old-db", kind: "decision", title: "Which DB?", plainSummary: "Pick DB.", options: ["PostgreSQL", "SQLite"] },
        { sessionID: "ses_root", agent: "build" },
      )
      // Simulate end of earlier turn (no assistant message yet? already has msg_a_1 so clear by using a fresh msg_a_2 below)
      env.sessionContexts.ses_root = []
      await idleHook({ sessionID: "ses_root", background: [] })

      // Turn 2: post fresh-deploy AND user/assistant resolved old-db in chat
      await post.execute(
        { id: "fresh-deploy", kind: "approval", title: "Deploy window?", plainSummary: "Pick time.", options: ["Now", "Later"] },
        { sessionID: "ses_root", agent: "build" },
      )
      env.sessionContexts.ses_root = [
        { id: "msg_u_2", type: "user", text: "Use PostgreSQL for old-db." },
        {
          id: "msg_a_2",
          type: "assistant",
          content: [{ type: "text", text: "Acknowledged PostgreSQL choice and posted the deploy window question." }],
        },
      ]
      await idleHook({ sessionID: "ses_root", background: [] })

      const snap1 = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap1.open.map((i) => i.id)).toEqual(["fresh-deploy"])
      const withdrawn = JSON.parse(readFileSync(join(queueDir, "ses_root", "old-db.json"), "utf8"))
      expect(withdrawn.status).toBe("withdrawn")
      expect(withdrawn.withdrawnReason).toBe("User chose PostgreSQL in chat")
      expect(
        env.rpcEvents.some(
          (e) => e.type === "changed" && e.data?.reason === "withdrawn" && e.data?.itemID === "old-db",
        ),
      ).toBe(true)

      // Turn 3: capture missed kind: 'ack' item with options normalized to ['Acknowledge']
      reconcileMode = "ack-capture"
      env.sessionContexts.ses_root = [
        {
          id: "msg_a_3",
          type: "assistant",
          content: [
            {
              type: "text",
              text: "Note: network access was unavailable during verification, so I fell back to cached fixtures instead of live endpoints.",
            },
          ],
        },
      ]
      await idleHook({ sessionID: "ses_root", background: [] })

      const snap2 = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      const ackItem = snap2.open.find((i) => i.id === "offline-fallback")
      expect(ackItem).toBeDefined()
      expect(ackItem?.kind).toBe("ack")
      expect(ackItem?.options).toEqual(["Acknowledge"])
      expect(ackItem?.recommended).toBeUndefined()
      expect(ackItem?.autoCaptured).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("redacts secrets in persisted files, answer log, snapshot, and chat sent card while delivering unredacted token live", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      const secret = "sk-live-secret1234567890ab"
      await env.tools.get("attention_post").execute(
        { id: "provide-token", kind: "action", title: "Provide API token", plainSummary: "Paste token to continue.", options: [] },
        { sessionID: "ses_root", agent: "build" },
      )

      const res = await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "provide-token", answer: `Use ${secret}`, typed: true },
        {},
      )
      expect(res).toEqual({ ok: true, silent: false })

      // Live delivery to session receives the UNREDACTED token
      expect(env.promptCalls).toHaveLength(1)
      expect(env.promptCalls[0]?.text).toContain(secret)

      // answers-log.jsonl redacts both answer and custom
      const logLines = readFileSync(join(queueDir, ANSWER_LOG), "utf8").trim().split("\n")
      const logRec = JSON.parse(logLines[0]!)
      expect(logRec.answer).toContain("[REDACTED]")
      expect(logRec.answer).not.toContain(secret)
      expect(logRec.custom).toContain("[REDACTED]")
      expect(logRec.custom).not.toContain(secret)

      // Persisted <item>.json is redacted
      const itemFile = JSON.parse(readFileSync(join(queueDir, "ses_root", "provide-token.json"), "utf8"))
      expect(itemFile.answer).toContain("[REDACTED]")
      expect(itemFile.answer).not.toContain(secret)

      // Snapshot closed[0].answer is redacted
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.closed[0]?.answer).toContain("[REDACTED]")
      expect(snap.closed[0]?.answer).not.toContain(secret)

      // Persisted _chat.json sent card is redacted
      const chatFile = JSON.parse(readFileSync(join(queueDir, "ses_root", "_chat.json"), "utf8"))
      const sentCard = chatFile.messages.find((m: any) => m.kind === "sent" && m.itemID === "provide-token")
      expect(sentCard?.text).toContain("[REDACTED]")
      expect(sentCard?.text).not.toContain(secret)
    } finally {
      await cleanup()
    }
  })

  test("routes subagent answers to root on main delegation and falls back to root when child session fails", async () => {
    const queueDir = makeTempDir()
    const failingSessions = new Set<string>()
    const env = createMockContext({
      queueDir,
      failPrompt: (sid) => failingSessions.has(sid),
      sessions: {
        ses_root: { id: "ses_root", title: "Orchestrator" },
        ses_child: { id: "ses_child", parentID: "ses_root", agent: "explore" },
      },
      discussReplyText: "Understood, forwarding to the orchestrator.",
    })
    const cleanup = await setupAttention(env.ctx)

    try {
      const post = env.tools.get("attention_post")

      // 1. Direct answer delegating to main agent
      await post.execute(
        { id: "child-del-1", kind: "decision", title: "Pick approach", plainSummary: "Choose one.", options: ["A", "B"] },
        { sessionID: "ses_child", agent: "explore" },
      )
      const del1 = await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "child-del-1", answer: "Let the main agent decide", typed: true },
        {},
      )
      expect(del1).toEqual({ ok: true, silent: false })
      expect(env.promptCalls[0]?.sessionID).toBe("ses_root")
      const del1Lines = env.promptCalls[0]!.text.split("\n")
      expect(del1Lines[0]).toBe("[attention:child-del-1] Let the main agent decide")
      expect(del1Lines[1]).toBe("[from subagent: explore]")

      // 2. Owner DISCUSS message mentioning orchestrator routes answer to root
      await post.execute(
        { id: "child-del-2", kind: "decision", title: "Schema change?", plainSummary: "Confirm schema.", options: ["Proceed", "Hold"] },
        { sessionID: "ses_child", agent: "explore" },
      )
      await env.rpcHandlers.sendChat!(
        { sessionID: "ses_root", itemID: "child-del-2", text: "Please hand this to the orchestrator" },
        {},
      )
      await Bun.sleep(40)
      const del2 = await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "child-del-2", answer: "Proceed", typed: false },
        {},
      )
      expect(del2).toEqual({ ok: true, silent: false })
      expect(env.promptCalls[1]?.sessionID).toBe("ses_root")
      const del2Lines = env.promptCalls[1]!.text.split("\n")
      expect(del2Lines[0]).toBe("[attention:child-del-2] Proceed")
      expect(del2Lines[1]).toBe("[from subagent: explore]")

      // 3. Child session prompt throws -> falls back to ses_root with [from subagent: explore]
      failingSessions.add("ses_child")
      await post.execute(
        { id: "child-fb", kind: "decision", title: "Keep helper?", plainSummary: "Unused helper.", options: ["Keep", "Drop"] },
        { sessionID: "ses_child", agent: "explore" },
      )
      const fbRes = await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "child-fb", answer: "Keep", typed: false },
        {},
      )
      expect(fbRes).toEqual({ ok: true, silent: false })
      expect(env.promptCalls[2]?.sessionID).toBe("ses_root")
      const fbLines = env.promptCalls[2]!.text.split("\n")
      expect(fbLines[0]).toBe("[attention:child-fb] Keep")
      expect(fbLines[1]).toBe("[from subagent: explore]")

      // 4. Both child and root fail -> rolls back item to open
      failingSessions.add("ses_root")
      await post.execute(
        { id: "child-both-fail", kind: "decision", title: "Retry?", plainSummary: "Both fail.", options: ["Yes"] },
        { sessionID: "ses_child", agent: "explore" },
      )
      const bothFail = await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "child-both-fail", answer: "Yes", typed: false },
        {},
      )
      expect(bothFail.ok).toBe(false)
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.open.map((i) => i.id)).toEqual(["child-both-fail"])
    } finally {
      await cleanup()
    }
  })

  test("cancelChat refuses to delete an answered message and emits chat changed", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({ queueDir, sessions: { ses_root: { id: "ses_root", title: "Main" } } })
    const cleanup = await setupAttention(env.ctx)
    try {
      await env.tools.get("attention_post").execute(
        { id: "answered-item", title: "Answered?", plainSummary: "Test.", options: ["Ok"] },
        { sessionID: "ses_root", agent: "build" },
      )
      const sent = await env.rpcHandlers.sendChat!({ sessionID: "ses_root", itemID: "answered-item", text: "Is it safe?" }, {})
      await Bun.sleep(50)
      const before = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(before.chat.some((m) => m.id === sent.messageID && m.kind === "you" && m.status === "answered")).toBe(true)
      expect(before.chat.some((m) => m.kind === "assistant" && m.replyTo === sent.messageID)).toBe(true)

      const eventsBefore = env.rpcEvents.length
      const cancelled = await env.rpcHandlers.cancelChat!(
        { sessionID: "ses_root", itemID: "answered-item", messageID: sent.messageID },
        {},
      )
      expect(cancelled.ok).toBe(true)
      const after = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(after.chat.filter((m) => m.itemID === "answered-item")).toHaveLength(2)
      expect(after.chat.some((m) => m.id === sent.messageID && m.kind === "you")).toBe(true)
      expect(after.chat.some((m) => m.kind === "assistant" && m.replyTo === sent.messageID)).toBe(true)
      expect(env.rpcEvents.slice(eventsBefore).some((e) => e.data?.reason === "chat" && e.data?.sessionID === "ses_root")).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("cancelChat deletes a thinking message and a late-settling run appends no orphaned assistant reply", async () => {
    const queueDir = makeTempDir()
    let releaseGate: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (releaseGate = resolve))
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => (markStarted = resolve))
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      onScratchPrompt: async () => {
        markStarted?.()
        await gate
        return "Late reply that must not orphan."
      },
    })
    const cleanup = await setupAttention(env.ctx)
    try {
      await env.tools.get("attention_post").execute(
        { id: "cancel-item", title: "Cancel?", plainSummary: "Test.", options: ["Ok"] },
        { sessionID: "ses_root", agent: "build" },
      )
      const sent = await env.rpcHandlers.sendChat!({ sessionID: "ses_root", itemID: "cancel-item", text: "Wait for it" }, {})
      await started
      // Read disk directly: a first snapshot would run reload recovery (thinking -> queued) first.
      expect(readExternalChat(queueDir, "ses_root").some((m: any) => m.id === sent.messageID && m.kind === "you" && m.status === "thinking")).toBe(true)

      const cancelled = await env.rpcHandlers.cancelChat!(
        { sessionID: "ses_root", itemID: "cancel-item", messageID: sent.messageID },
        {},
      )
      expect(cancelled.ok).toBe(true)
      const afterCancel = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(afterCancel.chat.some((m) => m.id === sent.messageID)).toBe(false)

      releaseGate?.()
      await Bun.sleep(60)
      const settled = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(settled.chat.filter((m) => m.itemID === "cancel-item")).toHaveLength(0)
    } finally {
      releaseGate?.()
      await cleanup()
    }
  })

  test("DiscussRunner settles promptly and cleans up when session.wait ignores AbortSignal", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({ queueDir, sessions: { ses_root: { id: "ses_root", title: "Main" } } })
    const interrupted: string[] = []
    env.ctx.session.wait = () => new Promise(() => {})
    env.ctx.session.interrupt = async ({ sessionID }: { sessionID: string }) => {
      interrupted.push(sessionID)
      return { interrupted: true }
    }
    const runner = new DiscussRunner(env.ctx)
    const result = await runner.run({
      item: { id: "hang-wait", sessionID: "ses_root", rootSessionID: "ses_root", title: "T", plainSummary: "S", kind: "decision", urgency: "normal", options: ["Ok"], details: "", status: "open", createdAt: 0, updatedAt: 0 } as any,
      ownerMessageID: "m1",
      earlierThread: [],
      siblingTitles: [],
      message: "hello?",
      modelSpec: { providerID: "anthropic", id: "claude-haiku-4-5" },
      maxTurns: 5,
      timeoutMs: 80,
      onActivity: () => {},
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.aborted).toBe(false)
      expect(result.reason.toLowerCase()).toContain("timed out")
    }
    expect(runner.activeSessions.size).toBe(0)
    expect(interrupted).toContain("ses_scratch_1")
    await Bun.sleep(10)
    expect(env.removedSessions).toContain("ses_scratch_1")
  })

  test("DiscussRunner settles promptly and cleans up when session.create or session.prompt hangs", async () => {
    for (const hangOn of ["create", "prompt"] as const) {
      const queueDir = makeTempDir()
      const env = createMockContext({ queueDir, sessions: { ses_root: { id: "ses_root", title: "Main" } } })
      if (hangOn === "create") env.ctx.session.create = () => new Promise(() => {})
      else env.ctx.session.prompt = () => new Promise(() => {})
      const runner = new DiscussRunner(env.ctx)
      const result = await runner.run({
        item: { id: `hang-${hangOn}`, sessionID: "ses_root", rootSessionID: "ses_root", title: "T", plainSummary: "S", kind: "decision", urgency: "normal", options: ["Ok"], details: "", status: "open", createdAt: 0, updatedAt: 0 } as any,
        ownerMessageID: "m1",
        earlierThread: [],
        siblingTitles: [],
        message: "hello?",
        modelSpec: { providerID: "anthropic", id: "claude-haiku-4-5" },
        maxTurns: 5,
        timeoutMs: 80,
        onActivity: () => {},
      })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.aborted).toBe(false)
        expect(result.reason.toLowerCase()).toContain("timed out")
      }
      expect(runner.activeSessions.size).toBe(0)
      await Bun.sleep(10)
      if (hangOn === "prompt") expect(env.removedSessions).toContain("ses_scratch_1")
      else expect(env.removedSessions).toHaveLength(0)
    }
  })

  test("runDiscussForOwner unexpected throw transitions thinking to failed", async () => {
    const queueDir = makeTempDir()
    let armed = false
    const origGetItem = AttentionStore.prototype.getItem
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      onScratchPrompt: () => {
        armed = true
        return "A reply."
      },
    })
    const cleanup = await setupAttention(env.ctx)
    ;(AttentionStore.prototype as any).getItem = function (this: any, ...args: any[]) {
      if (armed) {
        armed = false
        throw new Error("store exploded")
      }
      return (origGetItem as any).apply(this, args)
    }
    try {
      await env.tools.get("attention_post").execute(
        { id: "throw-item", title: "Throw?", plainSummary: "Test.", options: ["Ok"] },
        { sessionID: "ses_root", agent: "build" },
      )
      // sendChat's own getItem runs before the scratch prompt arms the throw.
      await env.rpcHandlers.sendChat!({ sessionID: "ses_root", itemID: "throw-item", text: "Explode after reply?" }, {})
      await Bun.sleep(60)
    } finally {
      ;(AttentionStore.prototype as any).getItem = origGetItem
    }
    try {
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      const owner = snap.chat.find((m) => m.kind === "you" && m.itemID === "throw-item")
      expect(owner?.kind === "you" && owner.status).toBe("failed")
      expect(owner?.kind === "you" && owner.reason).toContain("DISCUSS failed: store exploded")
      expect(snap.chat.some((m) => m.kind === "assistant" && m.itemID === "throw-item")).toBe(false)
    } finally {
      await cleanup()
    }
  })

  test("rpc.snapshot sweeps orphaned thinking/queued after recovery but not fresh or legitimately queued entries", async () => {
    const queueDir = makeTempDir()
    let releaseGate: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (releaseGate = resolve))
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => (markStarted = resolve))
    let scratchCount = 0
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      onScratchPrompt: async () => {
        scratchCount += 1
        if (scratchCount === 1) {
          markStarted?.()
          await gate
        }
        return scratchCount === 1 ? "First reply." : "Second reply."
      },
    })
    const cleanup = await setupAttention(env.ctx)
    try {
      await env.tools.get("attention_post").execute(
        { id: "sweep-item", title: "Sweep?", plainSummary: "Test.", options: ["Ok"] },
        { sessionID: "ses_root", agent: "build" },
      )
      // First snapshot runs recoveredRoots recovery for this root.
      await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})

      const now = Date.now()
      writeExternalChat(queueDir, "ses_root", [
        { id: "orphan_thinking", kind: "you", itemID: "sweep-item", text: "orphan thinking", at: now - 10_000, status: "thinking", since: now - 10_000 },
        { id: "orphan_queued", kind: "you", itemID: "sweep-item", text: "orphan queued", at: now - 10_000, status: "queued", since: now - 10_000 },
        { id: "fresh_thinking", kind: "you", itemID: "sweep-item", text: "fresh", at: now, status: "thinking", since: now },
      ])

      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      const byId = (id: string) =>
        snap.chat.find(
          (m): m is Extract<(typeof snap.chat)[number], { kind: "you" }> => m.id === id && m.kind === "you",
        )
      expect(byId("orphan_thinking")?.status).toBe("failed")
      expect(byId("orphan_thinking")?.reason).toContain("DISCUSS stopped before replying")
      expect(byId("orphan_queued")?.status).toBe("failed")
      expect(byId("fresh_thinking")?.status).toBe("thinking")

      // Legitimately queued 2nd message behind a gated 1st run must not be swept.
      const first = await env.rpcHandlers.sendChat!({ sessionID: "ses_root", itemID: "sweep-item", text: "First question" }, {})
      await started
      const second = await env.rpcHandlers.sendChat!({ sessionID: "ses_root", itemID: "sweep-item", text: "Second question queued behind first" }, {})
      await Bun.sleep(20)
      // Age the queued row on disk past the grace window; queuedChat must still protect it.
      const aged = readExternalChat(queueDir, "ses_root").map((m: any) =>
        m.id === second.messageID ? { ...m, since: Date.now() - 10_000, at: Date.now() - 10_000 } : m,
      )
      writeExternalChat(queueDir, "ses_root", aged, Date.now() + 6_000)
      const queuedSnap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      const secondMsg = queuedSnap.chat.find((m) => m.id === second.messageID)
      expect(secondMsg?.kind === "you" && secondMsg.status).toBe("queued")
      expect(first.ok).toBe(true)
      releaseGate?.()
      await Bun.sleep(60)
    } finally {
      releaseGate?.()
      await cleanup()
    }
  })

  test("rpc.snapshot picks up external _chat.json writes from another location", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({ queueDir, sessions: { ses_root: { id: "ses_root", title: "Main" } } })
    const cleanup = await setupAttention(env.ctx)
    try {
      await env.tools.get("attention_post").execute(
        { id: "ext-item", title: "External?", plainSummary: "Test.", options: ["Ok"] },
        { sessionID: "ses_root", agent: "build" },
      )
      await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})

      const now = Date.now()
      writeExternalChat(queueDir, "ses_root", [
        { id: "ext_you_1", kind: "you", itemID: "ext-item", text: "Written elsewhere", at: now - 1_000, status: "answered" },
        { id: "ext_asst_1", kind: "assistant", itemID: "ext-item", text: "Reply from elsewhere", at: now - 500, replyTo: "ext_you_1" },
      ])

      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.chat.some((m) => m.id === "ext_you_1" && m.kind === "you" && m.text === "Written elsewhere")).toBe(true)
      expect(snap.chat.some((m) => m.id === "ext_asst_1" && m.kind === "assistant" && m.text === "Reply from elsewhere")).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("sendChat before first snapshot is not clobbered or double-run by reload recovery", async () => {
    const queueDir = makeTempDir()
    let releaseGate: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (releaseGate = resolve))
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => (markStarted = resolve))
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      onScratchPrompt: async () => {
        markStarted?.()
        await gate
        return "Only reply."
      },
    })
    const cleanup = await setupAttention(env.ctx)
    try {
      await env.tools.get("attention_post").execute(
        { id: "early-item", title: "Early?", plainSummary: "Test.", options: ["Ok"] },
        { sessionID: "ses_root", agent: "build" },
      )
      // sendChat BEFORE any snapshot: recoveredRoots is still empty for this root.
      const sent = await env.rpcHandlers.sendChat!({ sessionID: "ses_root", itemID: "early-item", text: "First question" }, {})
      await started
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      const owner = youById(snap.chat, sent.messageID)
      expect(owner?.status).toBe("thinking")
      expect(owner?.resent).toBeUndefined()
      expect(env.createdSessions).toHaveLength(1)
      releaseGate?.()
      await Bun.sleep(60)
      const settled = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(youById(settled.chat, sent.messageID)?.status).toBe("answered")
      expect(settled.chat.filter((m) => m.kind === "assistant" && m.itemID === "early-item")).toHaveLength(1)
      expect(env.createdSessions).toHaveLength(1)
    } finally {
      releaseGate?.()
      await cleanup()
    }
  })

  test("cancelChat on a queued 2nd message deletes only it and does not abort the thinking 1st", async () => {
    const queueDir = makeTempDir()
    let releaseGate: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (releaseGate = resolve))
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => (markStarted = resolve))
    let scratchCount = 0
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      onScratchPrompt: async () => {
        scratchCount += 1
        if (scratchCount === 1) {
          markStarted?.()
          await gate
          return "First reply."
        }
        return "Second reply must not happen."
      },
    })
    const cleanup = await setupAttention(env.ctx)
    try {
      await env.tools.get("attention_post").execute(
        { id: "cancel-q-item", title: "Cancel queued?", plainSummary: "Test.", options: ["Ok"] },
        { sessionID: "ses_root", agent: "build" },
      )
      await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})
      const first = await env.rpcHandlers.sendChat!({ sessionID: "ses_root", itemID: "cancel-q-item", text: "First question" }, {})
      await started
      const second = await env.rpcHandlers.sendChat!({ sessionID: "ses_root", itemID: "cancel-q-item", text: "Second question" }, {})
      await Bun.sleep(20)
      const cancelled = await env.rpcHandlers.cancelChat!(
        { sessionID: "ses_root", itemID: "cancel-q-item", messageID: second.messageID },
        {},
      )
      expect(cancelled.ok).toBe(true)
      const onDisk = readExternalChat(queueDir, "ses_root")
      expect(onDisk.some((m: any) => m.id === second.messageID)).toBe(false)
      expect(onDisk.some((m: any) => m.id === first.messageID && m.kind === "you" && m.status === "thinking")).toBe(true)
      releaseGate?.()
      await Bun.sleep(80)
      const settled = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(youById(settled.chat, first.messageID)?.status).toBe("answered")
      expect(youById(settled.chat, second.messageID)).toBeUndefined()
      expect(settled.chat.some((m) => m.kind === "assistant" && m.replyTo === first.messageID)).toBe(true)
      expect(settled.chat.some((m) => m.kind === "assistant" && m.replyTo === second.messageID)).toBe(false)
    } finally {
      releaseGate?.()
      await cleanup()
    }
  })

  test("retryChat on an old failed message is not falsely swept as past hard cap on next snapshot", async () => {
    const queueDir = makeTempDir()
    let releaseGate: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (releaseGate = resolve))
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => (markStarted = resolve))
    let scratchCount = 0
    const env = createMockContext({
      queueDir,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      onScratchPrompt: async () => {
        scratchCount += 1
        if (scratchCount === 1) {
          markStarted?.()
          await gate
          return "First reply."
        }
        return "Retried reply."
      },
    })
    const cleanup = await setupAttention(env.ctx)
    try {
      await env.tools.get("attention_post").execute(
        { id: "retry-item", title: "Retry?", plainSummary: "Test.", options: ["Ok"] },
        { sessionID: "ses_root", agent: "build" },
      )
      await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})
      const first = await env.rpcHandlers.sendChat!({ sessionID: "ses_root", itemID: "retry-item", text: "First question" }, {})
      await started
      // Old failed row (>200s old `at`; hard cap is timeoutMs 180s + 15s) written from another location.
      const now = Date.now()
      const withOld = [
        ...readExternalChat(queueDir, "ses_root"),
        { id: "old_failed", kind: "you", itemID: "retry-item", text: "Old question", at: now - 210_000, status: "failed", reason: "DISCUSS timed out after 180s. Press Retry." },
      ]
      writeExternalChat(queueDir, "ses_root", withOld)
      const retried = await env.rpcHandlers.retryChat!({ sessionID: "ses_root", messageID: "old_failed" }, {})
      expect(retried.ok).toBe(true)
      await Bun.sleep(20)
      // Retried row waits queued behind the gated first run; snapshot must not sweep it.
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(youById(snap.chat, "old_failed")?.status).toBe("queued")
      releaseGate?.()
      await Bun.sleep(80)
      const settled = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(youById(settled.chat, first.messageID)?.status).toBe("answered")
      expect(youById(settled.chat, "old_failed")?.status).toBe("answered")
    } finally {
      releaseGate?.()
      await cleanup()
    }
  })

  test("DiscussRunner removes a late-resolving session.create once and settles on hanging session.context", async () => {
    for (const hangOn of ["late-create", "context"] as const) {
      const queueDir = makeTempDir()
      const env = createMockContext({ queueDir, sessions: { ses_root: { id: "ses_root", title: "Main" } } })
      if (hangOn === "late-create") {
        env.ctx.session.create = async () => {
          await Bun.sleep(120)
          return { id: "ses_scratch_1" }
        }
      } else {
        const origContext = env.ctx.session.context
        env.ctx.session.context = async ({ sessionID }: { sessionID: string }) =>
          sessionID === "ses_scratch_1" ? new Promise(() => {}) : origContext({ sessionID })
      }
      const runner = new DiscussRunner(env.ctx)
      const result = await runner.run({
        item: { id: `hang-${hangOn}`, sessionID: "ses_root", rootSessionID: "ses_root", title: "T", plainSummary: "S", kind: "decision", urgency: "normal", options: ["Ok"], details: "", status: "open", createdAt: 0, updatedAt: 0 } as any,
        ownerMessageID: "m1",
        earlierThread: [],
        siblingTitles: [],
        message: "hello?",
        modelSpec: { providerID: "anthropic", id: "claude-haiku-4-5" },
        maxTurns: 5,
        timeoutMs: 80,
        onActivity: () => {},
      })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.aborted).toBe(false)
        expect(result.reason.toLowerCase()).toContain("timed out")
      }
      expect(runner.activeSessions.size).toBe(0)
      if (hangOn === "late-create") {
        // The create only resolves after the deadline; it must be removed exactly once, never activated.
        await Bun.sleep(200)
        expect(env.removedSessions.filter((id) => id === "ses_scratch_1")).toHaveLength(1)
        expect(runner.activeSessions.size).toBe(0)
      } else {
        await Bun.sleep(10)
        expect(env.removedSessions).toContain("ses_scratch_1")
        expect(runner.activeSessions.size).toBe(0)
      }
    }
  })

  test("deliverAnswer rollback does not clobber an external withdrawal written while prompt was in flight", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({ queueDir, sessions: { ses_root: { id: "ses_root", title: "Main" } } })
    // While the delivery prompt is in flight, another location withdraws the item on disk.
    env.ctx.session.prompt = async (input: MockPromptCall) => {
      if (!input.sessionID.startsWith("ses_scratch_")) {
        const itemPath = join(queueDir, "ses_root", "rollback-item.json")
        const onDisk = JSON.parse(readFileSync(itemPath, "utf8"))
        writeFileSync(
          itemPath,
          `${JSON.stringify({ ...onDisk, status: "withdrawn", withdrawnReason: "Withdrawn elsewhere", withdrawnAt: new Date().toISOString(), updatedAt: Date.now() + 5_000 }, null, 2)}\n`,
        )
        throw new Error("session unavailable")
      }
      return { id: "inbox_scratch" }
    }
    const cleanup = await setupAttention(env.ctx)
    try {
      await env.tools.get("attention_post").execute(
        { id: "rollback-item", title: "Rollback?", plainSummary: "Test.", options: ["Yes"] },
        { sessionID: "ses_root", agent: "build" },
      )
      const res = await env.rpcHandlers.answer!(
        { sessionID: "ses_root", itemID: "rollback-item", answer: "Yes", typed: false },
        {},
      )
      expect(res.ok).toBe(false)
      const snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.open.map((i) => i.id)).toEqual([])
      // listClosed only surfaces "answered" items; the withdrawal is verified on disk below.
      expect(snap.closed.some((i) => i.id === "rollback-item")).toBe(false)
      const onDisk = JSON.parse(readFileSync(join(queueDir, "ses_root", "rollback-item.json"), "utf8"))
      expect(onDisk.status).toBe("withdrawn")
    } finally {
      await cleanup()
    }
  })

  test("attention_pause: default 30, custom 90 with clipped reason, <30 clamps, <=0 errors, status, resume, rpc pause, auto-expiry", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({ queueDir, sessions: { ses_root: { id: "ses_root", title: "Main" } } })
    const cleanup = await setupAttention(env.ctx)
    try {
      const pauseTool = env.tools.get("attention_pause")
      expect(pauseTool).toBeDefined()
      expect(pauseTool.description).toBe(
        "Pause or resume the Attention queue globally across sessions (e.g. when the user is away from desktop or on phone UI where the Attention panel is not visible). Pausing routes all questions, decisions, approvals, actions, and acknowledgments to normal chat for at least 30 minutes (default 30), and can be stopped immediately at any time with action='resume'.",
      )
      const ctx = { sessionID: "ses_root", agent: "build" }

      // status before any pause
      const status0 = await pauseTool.execute({ action: "status" }, ctx)
      expect(status0.content).toBe("Attention is active (not paused).")

      // default 30
      const before = Date.now()
      const def = await pauseTool.execute({}, ctx)
      expect(def.content).toContain("30 minutes")
      expect(def.content).toContain("normal chat")
      let snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.pause?.durationMinutes).toBe(30)
      expect(snap.pause?.pausedAt).toBeGreaterThanOrEqual(before)
      expect(snap.pause?.until).toBe(snap.pause!.pausedAt + 30 * 60000)
      expect(env.rpcEvents.some((e) => e.data?.reason === "pause")).toBe(true)

      // status while paused
      const status1 = await pauseTool.execute({ action: "status" }, ctx)
      expect(status1.content).toContain("~30m remaining")
      expect(status1.content).toContain(new Date(snap.pause!.until).toISOString())

      // custom 90, reason clipped to 200 chars
      await pauseTool.execute({ action: "pause", minutes: 90, reason: "x".repeat(250) }, ctx)
      snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.pause?.durationMinutes).toBe(90)
      expect(snap.pause?.reason).toHaveLength(200)
      const status2 = await pauseTool.execute({ action: "status" }, ctx)
      expect(status2.content).toContain("reason:")
      expect(status2.content).toContain("x".repeat(50))

      // <30 clamps to 30
      const clamped = await pauseTool.execute({ action: "pause", minutes: 5 }, ctx)
      expect(clamped.content).toContain("Clamped to minimum 30 minutes")
      snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.pause?.durationMinutes).toBe(30)
      const untilBefore = snap.pause!.until

      // <=0 / non-finite errors change nothing
      for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const res = await pauseTool.execute({ action: "pause", minutes: bad }, ctx)
        expect(res.content).toContain("Invalid minutes")
      }
      snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.pause?.until).toBe(untilBefore)

      // rpc.pause unknown action errors, does not pause/resume
      const unknown = await env.rpcHandlers.pause!({ sessionID: "ses_root", action: "bogus" }, {})
      expect(unknown.ok).toBe(false)
      expect(unknown.pause?.until).toBe(untilBefore)
      expect(unknown.message).toContain("Unknown")

      // rpc.pause resume
      const resumed = await env.rpcHandlers.pause!({ sessionID: "ses_root", action: "resume" }, {})
      expect(resumed).toEqual({
        ok: true,
        pause: null,
        message: "Attention resumed. Decisions, approvals, actions, and acks can use the Attention panel again.",
      })
      snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.pause).toBeNull()

      // resume when not paused
      const resumeAgain = await pauseTool.execute({ action: "resume" }, ctx)
      expect(resumeAgain.content).toBe("Attention was not paused (already active).")

      // auto-expiry removes the file and snapshot reports no pause
      await pauseTool.execute({ action: "pause", minutes: 30 }, ctx)
      const expiredAt = Date.now() - 1000
      writeFileSync(
        join(queueDir, "_pause.json"),
        JSON.stringify({ until: expiredAt, pausedAt: expiredAt - 60000, durationMinutes: 30 }),
      )
      snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.pause).toBeNull()
      expect(existsSync(join(queueDir, "_pause.json"))).toBe(false)
    } finally {
      await cleanup()
    }
  })

  test("attention_post while paused writes no item and emits no posted event; works after resume and after expiry", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({ queueDir, sessions: { ses_root: { id: "ses_root", title: "Main" } } })
    const cleanup = await setupAttention(env.ctx)
    try {
      const ctx = { sessionID: "ses_root", agent: "build" }
      await env.tools.get("attention_pause").execute({ action: "pause", minutes: 30, reason: "away" }, ctx)
      const eventsBefore = env.rpcEvents.length
      const blocked = await env.tools.get("attention_post").execute(
        { id: "blocked-item", title: "Blocked?", plainSummary: "While paused.", options: ["Yes"] },
        ctx,
      )
      expect(blocked.content).toContain("Attention is PAUSED")
      expect(blocked.content).toContain("Do NOT use attention_post")
      expect(blocked.content).toContain("directly in normal chat")
      expect(blocked.content).toContain("away")
      expect(existsSync(join(queueDir, "ses_root", "blocked-item.json"))).toBe(false)
      expect(env.rpcEvents.slice(eventsBefore).some((e) => e.data?.reason === "posted")).toBe(false)
      let snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.open).toHaveLength(0)

      // works again after resume
      await env.tools.get("attention_pause").execute({ action: "resume" }, ctx)
      const ok1 = await env.tools.get("attention_post").execute(
        { id: "after-resume", title: "After resume?", plainSummary: "Works.", options: ["Yes"] },
        ctx,
      )
      expect(ok1.content).toContain("Posted to Attention panel")
      snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.open.map((i) => i.id)).toEqual(["after-resume"])

      // blocked again, then works after expiry
      await env.tools.get("attention_pause").execute({ action: "pause", minutes: 30 }, ctx)
      const blocked2 = await env.tools.get("attention_post").execute(
        { id: "blocked-2", title: "Blocked 2?", plainSummary: "Paused.", options: ["Yes"] },
        ctx,
      )
      expect(blocked2.content).toContain("Attention is PAUSED")
      const expiredAt = Date.now() - 1000
      writeFileSync(
        join(queueDir, "_pause.json"),
        JSON.stringify({ until: expiredAt, pausedAt: expiredAt - 60000, durationMinutes: 30 }),
      )
      const ok2 = await env.tools.get("attention_post").execute(
        { id: "after-expiry", title: "After expiry?", plainSummary: "Works.", options: ["Yes"] },
        ctx,
      )
      expect(ok2.content).toContain("Posted to Attention panel")
      snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.open.map((i) => i.id)).toContain("after-expiry")
      expect(snap.pause ?? null).toBeNull()
    } finally {
      await cleanup()
    }
  })

  test("context hook switches to PAUSED text and back after resume and expiry, keeping pre-existing open items", async () => {
    const queueDir = makeTempDir()
    const env = createMockContext({ queueDir, sessions: { ses_root: { id: "ses_root", title: "Main" } } })
    const cleanup = await setupAttention(env.ctx)
    try {
      const ctx = { sessionID: "ses_root", agent: "build" }
      const runContext = async (): Promise<string> => {
        const event: any = { sessionID: "ses_root", system: [], tools: {} }
        for (const fn of env.hooks["session.context"] ?? []) await fn(event)
        return event.system.map((s: any) => s.text).join("\n")
      }
      await env.tools.get("attention_post").execute(
        { id: "pre-existing", title: "Pre-existing question?", plainSummary: "Posted before pause.", options: ["A", "B"] },
        ctx,
      )
      let text = await runContext()
      expect(text).toContain("ATTENTION QUEUE:")
      expect(text).toContain("post it with `attention_post`")
      expect(text).not.toContain("PAUSED — CHAT ONLY")

      await env.tools.get("attention_pause").execute({ action: "pause", minutes: 60, reason: "phone only" }, ctx)
      text = await runContext()
      expect(text).toContain("ATTENTION QUEUE (PAUSED — CHAT ONLY):")
      expect(text).toContain("phone only")
      expect(text).toContain("Do NOT call attention_post")
      expect(text).toContain("directly in normal chat")
      expect(text).toContain('attention_pause({ action: "resume" })')
      expect(text).not.toContain("post it with `attention_post`")
      expect(text).toContain("- [normal/decision] pre-existing: Pre-existing question?")

      await env.tools.get("attention_pause").execute({ action: "resume" }, ctx)
      text = await runContext()
      expect(text).toContain("ATTENTION QUEUE:")
      expect(text).not.toContain("PAUSED — CHAT ONLY")
      expect(text).toContain("post it with `attention_post`")

      // expiry also restores normal text
      await env.tools.get("attention_pause").execute({ action: "pause", minutes: 30 }, ctx)
      const expiredAt = Date.now() - 1000
      writeFileSync(
        join(queueDir, "_pause.json"),
        JSON.stringify({ until: expiredAt, pausedAt: expiredAt - 60000, durationMinutes: 30 }),
      )
      text = await runContext()
      expect(text).not.toContain("PAUSED — CHAT ONLY")
      expect(text).toContain("post it with `attention_post`")
    } finally {
      await cleanup()
    }
  })

  test("experimental.idle while paused: no LLM call with no open items; withdraws pre-existing but captures nothing new", async () => {
    const queueDir = makeTempDir()
    let genCalls = 0
    const env = createMockContext({
      queueDir,
      idleCatcherEnabled: true,
      sessions: { ses_root: { id: "ses_root", title: "Main" } },
      sessionContexts: {
        ses_root: [
          {
            id: "msg_paused_1",
            type: "assistant",
            content: [{ type: "text", text: "I finished the work. However, should I drop the legacy table or keep it as a backup for a week before deciding?" }],
          },
        ],
      },
      catcherOutput: JSON.stringify({
        withdraw: [{ id: "old-item", reason: "Resolved in chat" }],
        capture: {
          kind: "decision",
          id: "should-not-capture",
          title: "Should not capture while paused",
          plainSummary: "Suppressed while paused.",
          options: ["Yes"],
        },
      }),
    })
    const origGenerate = env.ctx.experimental.generate.text
    env.ctx.experimental.generate.text = async (...args: any[]) => {
      genCalls += 1
      return origGenerate(...args)
    }
    const cleanup = await setupAttention(env.ctx)
    try {
      const ctx = { sessionID: "ses_root", agent: "build" }
      const idleHook = env.hooks["session.experimental.idle"]![0]!

      await env.tools.get("attention_pause").execute({ action: "pause", minutes: 30 }, ctx)
      await idleHook({ sessionID: "ses_root", background: [] })
      expect(genCalls).toBe(0)
      let snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.open).toHaveLength(0)

      // Pre-existing open item: idle may still withdraw it, but must capture nothing new.
      await env.tools.get("attention_pause").execute({ action: "resume" }, ctx)
      await env.tools.get("attention_post").execute(
        { id: "old-item", title: "Old question?", plainSummary: "Resolved later in chat.", options: ["A", "B"] },
        ctx,
      )
      // Flush posted-in-turn tracking for the earlier turn.
      env.sessionContexts.ses_root = []
      await idleHook({ sessionID: "ses_root", background: [] })
      expect(genCalls).toBe(0)
      await env.tools.get("attention_pause").execute({ action: "pause", minutes: 30 }, ctx)
      env.sessionContexts.ses_root = [
        { id: "msg_u_paused", type: "user", text: "Use A for the old question." },
        {
          id: "msg_paused_2",
          type: "assistant",
          content: [{ type: "text", text: "Using A as requested. Also, should I do the new thing or keep the old thing?" }],
        },
      ]
      await idleHook({ sessionID: "ses_root", background: [] })
      expect(genCalls).toBe(1)
      snap = (await env.rpcHandlers.snapshot!({ sessionID: "ses_root" }, {})) as SessionSnapshot
      expect(snap.open).toHaveLength(0)
      expect(JSON.parse(readFileSync(join(queueDir, "ses_root", "old-item.json"), "utf8")).status).toBe("withdrawn")
      expect(existsSync(join(queueDir, "ses_root", "should-not-capture.json"))).toBe(false)
    } finally {
      await cleanup()
    }
  })

  test("pause is global across workspaces: pause in workspace-a blocks workspace-b, resume in b unblocks a", async () => {
    const queueDir = makeTempDir()
    const wsRoot = makeTempDir()
    const workspaceA = join(wsRoot, "workspace-a")
    const workspaceB = join(wsRoot, "workspace-b")
    mkdirSync(workspaceA, { recursive: true })
    mkdirSync(workspaceB, { recursive: true })

    const envA = createMockContext({
      queueDir,
      idleCatcherEnabled: true,
      sessions: { ses_a: { id: "ses_a", title: "Session A" } },
    })
    envA.ctx.location.directory = workspaceA
    envA.ctx.location.project = { id: "proj_a", directory: workspaceA, canonical: workspaceA }

    let genCallsB = 0
    const envB = createMockContext({
      queueDir,
      idleCatcherEnabled: true,
      sessions: { ses_b: { id: "ses_b", title: "Session B" } },
      sessionContexts: {
        ses_b: [
          {
            id: "msg_b_1",
            type: "assistant",
            content: [{ type: "text", text: "Work is done. However, before I deploy, should I use the blue environment or stay on green for this release?" }],
          },
        ],
      },
      catcherOutput: JSON.stringify({
        needsAttention: true,
        kind: "decision",
        id: "b-capture",
        title: "Blue or green?",
        plainSummary: "Pick an environment.",
        options: ["Blue", "Green"],
      }),
    })
    envB.ctx.location.directory = workspaceB
    envB.ctx.location.project = { id: "proj_b", directory: workspaceB, canonical: workspaceB }
    const origGenerateB = envB.ctx.experimental.generate.text
    envB.ctx.experimental.generate.text = async (...args: any[]) => {
      genCallsB += 1
      return origGenerateB(...args)
    }

    const cleanupA = await setupAttention(envA.ctx)
    const cleanupB = await setupAttention(envB.ctx)
    try {
      const ctxA = { sessionID: "ses_a", agent: "build" }
      const ctxB = { sessionID: "ses_b", agent: "build" }

      await envA.tools.get("attention_pause").execute({ action: "pause", minutes: 45, reason: "away from desk" }, ctxA)

      // b blocks attention_post immediately
      const blocked = await envB.tools.get("attention_post").execute(
        { id: "b-item", title: "B question?", plainSummary: "From workspace b.", options: ["Yes"] },
        ctxB,
      )
      expect(blocked.content).toContain("Attention is PAUSED")
      expect(blocked.content).not.toContain("Posted to Attention panel")
      let snapB = (await envB.rpcHandlers.snapshot!({ sessionID: "ses_b" }, {})) as SessionSnapshot
      expect(snapB.open).toHaveLength(0)
      expect(snapB.pause?.durationMinutes).toBe(45)

      // b emits PAUSED context text
      const eventB: any = { sessionID: "ses_b", system: [], tools: {} }
      for (const fn of envB.hooks["session.context"] ?? []) await fn(eventB)
      const textB = eventB.system.map((s: any) => s.text).join("\n")
      expect(textB).toContain("ATTENTION QUEUE (PAUSED — CHAT ONLY):")
      expect(textB).toContain("away from desk")
      expect(textB).not.toContain("post it with `attention_post`")

      // b skips idle capture with zero LLM calls
      await envB.hooks["session.experimental.idle"]![0]!({ sessionID: "ses_b", background: [] })
      expect(genCallsB).toBe(0)
      snapB = (await envB.rpcHandlers.snapshot!({ sessionID: "ses_b" }, {})) as SessionSnapshot
      expect(snapB.open).toHaveLength(0)

      // resume in b via rpc.pause
      const resumed = await envB.rpcHandlers.pause!({ sessionID: "ses_b", action: "resume" }, {})
      expect(resumed.ok).toBe(true)
      expect(resumed.pause).toBeNull()

      // a immediately accepts attention_post and has normal context text
      const posted = await envA.tools.get("attention_post").execute(
        { id: "a-item", title: "A question?", plainSummary: "From workspace a.", options: ["Yes"] },
        ctxA,
      )
      expect(posted.content).toContain("Posted to Attention panel")
      const snapA = (await envA.rpcHandlers.snapshot!({ sessionID: "ses_a" }, {})) as SessionSnapshot
      expect(snapA.open.map((i) => i.id)).toEqual(["a-item"])
      expect(snapA.pause ?? null).toBeNull()
      const eventA: any = { sessionID: "ses_a", system: [], tools: {} }
      for (const fn of envA.hooks["session.context"] ?? []) await fn(eventA)
      const textA = eventA.system.map((s: any) => s.text).join("\n")
      expect(textA).toContain("ATTENTION QUEUE:")
      expect(textA).not.toContain("PAUSED — CHAT ONLY")
    } finally {
      await cleanupB()
      await cleanupA()
    }
  })
})
