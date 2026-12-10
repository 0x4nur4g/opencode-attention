import type { Plugin } from "@opencode/plugin"
import type { ItemKind, ItemUrgency, ModelSpec, QueueItem } from "./types.js"
import { clip, slugifyId, VALID_KINDS, VALID_URGENCIES } from "./queue.js"
import { resolveFastModel } from "./discuss.js"

type ServerContext = Parameters<Plugin.Plugin["setup"]>[0]

export interface CaughtAttention {
  id: string
  kind: ItemKind
  urgency: ItemUrgency
  title: string
  plainSummary: string
  impact?: string
  reversible?: boolean
  options: string[]
  recommended?: number
}

export interface WithdrawInstruction {
  id: string
  reason: string
}

export interface ReconcileResult {
  withdraw: WithdrawInstruction[]
  capture?: CaughtAttention
}

const RECONCILE_PROMPT = (input: {
  userText: string
  assistantText: string
  openItems: readonly QueueItem[]
  canCapture: boolean
}): string => {
  const openSection =
    input.openItems.length > 0
      ? input.openItems.map((i) => `- id: ${i.id} | ${i.urgency}/${i.kind} | ${i.title} — ${i.plainSummary}`).join("\n")
      : "none"
  const captureRule = input.canCapture
    ? [
        'Capture rule: set "capture" to {"kind": "decision"|"approval"|"action"|"ack", "urgency": "blocking"|"normal"|"low", "id": "short-kebab-slug", "title": "crisp one-line headline", "plainSummary": "1-2 plain English sentences explaining what is needed and why", "impact": "optional short consequence", "reversible": true|false, "options": ["short option", ...], "recommended": 0} ONLY when the latest assistant message genuinely requires human action, a decision, an approval, or explicit acknowledgment of a critical caveat/fallback/blocker.',
        "For kind 'ack', always use options: [\"Acknowledge\"].",
        "Return capture: null (needsAttention: false) for:",
        "- Findings, vulnerabilities, recommendations, or remediations inside third-party advisories, client reports, or forensic audits that the user asked the agent to produce (those are report contents, NOT operator actions for the user).",
        "- Notes saying 'no action needed now', 'will ask later', or deferring action to later.",
        "- Polite closers ('let me know if you want to commit/push/test', 'ready whenever you want', 'let me know if you need anything else').",
        "- Plain status summaries of work the user just requested.",
        "- Anything already covered by a still-open Attention item.",
      ].join("\n")
    : "Capture rule: Do NOT capture any new item; always return capture: null and only evaluate withdraw."

  return [
    "You are an ultra-conservative idle reconciler for a coding agent's Attention queue.",
    'Return JSON ONLY (no markdown fence, no extra prose): {"withdraw": [{"id": "<open-id>", "reason": "<short reason>"}], "capture": null | {...}}.',
    "Withdrawal rule: list an open item in withdraw ONLY when the latest user message or assistant response clearly answered, resolved, completed, or superseded/made obsolete that open item; only use exact open item IDs.",
    captureRule,
    `Currently open Attention items:\n${openSection}`,
    `--- LATEST USER MESSAGE ---\n${input.userText.trim() ? clip(input.userText, 1500) : "(none)"}`,
    `--- LATEST ASSISTANT MESSAGE ---\n${input.assistantText.trim() ? clip(input.assistantText, 6000) : "(none)"}`,
  ].join("\n\n")
}

function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed)
  const jsonText = (fenceMatch?.[1] ?? trimmed).trim()
  const start = jsonText.indexOf("{")
  const end = jsonText.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText.slice(start, end + 1))
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  return parsed as Record<string, unknown>
}

function parseCaughtObject(obj: Record<string, unknown>, requireNeedsAttentionFlag: boolean): CaughtAttention | undefined {
  if (requireNeedsAttentionFlag && obj.needsAttention !== true) return undefined
  const title = typeof obj.title === "string" ? obj.title.trim() : ""
  const plainSummary = typeof obj.plainSummary === "string" ? obj.plainSummary.trim() : ""
  if (!title) return undefined
  const kind: ItemKind = VALID_KINDS.includes(obj.kind as ItemKind) ? (obj.kind as ItemKind) : "decision"
  const urgency: ItemUrgency = VALID_URGENCIES.includes(obj.urgency as ItemUrgency)
    ? (obj.urgency as ItemUrgency)
    : kind === "ack"
      ? "normal"
      : "blocking"
  const options =
    kind === "ack"
      ? ["Acknowledge"]
      : Array.isArray(obj.options)
        ? obj.options.filter((x): x is string => typeof x === "string" && x.trim() !== "").slice(0, 6)
        : []
  const recommended =
    kind === "ack"
      ? undefined
      : typeof obj.recommended === "number" && Number.isInteger(obj.recommended) && obj.recommended >= 0 && obj.recommended < options.length
        ? obj.recommended
        : undefined
  return {
    id: slugifyId(typeof obj.id === "string" && obj.id.trim() ? obj.id : title.slice(0, 40)),
    kind,
    urgency,
    title,
    plainSummary: plainSummary || title,
    ...(typeof obj.impact === "string" && obj.impact.trim() ? { impact: obj.impact.trim() } : {}),
    ...(typeof obj.reversible === "boolean" ? { reversible: obj.reversible } : {}),
    options,
    ...(recommended !== undefined ? { recommended } : {}),
  }
}

export function parseReconcileResponse(
  raw: string,
  openIds: ReadonlySet<string>,
  allowNewCapture: boolean,
): ReconcileResult {
  const obj = extractJsonObject(raw)
  if (!obj) return { withdraw: [] }

  const withdraw: WithdrawInstruction[] = []
  const seen = new Set<string>()
  if (Array.isArray(obj.withdraw)) {
    for (const entry of obj.withdraw) {
      if (typeof entry !== "object" || entry === null) continue
      const rec = entry as Record<string, unknown>
      const id = typeof rec.id === "string" ? rec.id.trim() : ""
      if (!id || !openIds.has(id) || seen.has(id)) continue
      seen.add(id)
      const rawReason = typeof rec.reason === "string" ? rec.reason.trim() : ""
      withdraw.push({ id, reason: rawReason ? clip(rawReason, 200) : "Resolved in chat" })
    }
  }

  let capture: CaughtAttention | undefined
  if (allowNewCapture) {
    if (obj.capture && typeof obj.capture === "object" && obj.capture !== null && obj.needsAttention !== false) {
      capture = parseCaughtObject(obj.capture as Record<string, unknown>, false)
    } else if (obj.needsAttention === true) {
      capture = parseCaughtObject(obj, true)
    }
  }

  return capture ? { withdraw, capture } : { withdraw }
}

export function parseCatcherResponse(raw: string): CaughtAttention | undefined {
  return parseReconcileResponse(raw, new Set(), true).capture
}

export function shouldInspectMessage(text: string, minChars: number): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (trimmed.length >= minChars) return true
  // Short messages that explicitly end with a question mark may still be direct questions
  return trimmed.endsWith("?") && trimmed.length >= 20
}

export async function reconcileOnIdle(input: {
  ctx: ServerContext
  sessionID: string
  userText: string
  assistantText: string
  openItems: readonly QueueItem[]
  allowNewCapture: boolean
  modelSpec?: ModelSpec
  minChars: number
}): Promise<ReconcileResult> {
  const canCapture = input.allowNewCapture && shouldInspectMessage(input.assistantText, input.minChars)
  if (!canCapture && input.openItems.length === 0) return { withdraw: [] }
  if (!input.userText.trim() && !input.assistantText.trim()) return { withdraw: [] }
  const model = await resolveFastModel(input.ctx, input.modelSpec, input.sessionID)
  try {
    const res = await input.ctx.experimental.generate.text({
      ...(model ? { model } : {}),
      prompt: RECONCILE_PROMPT({
        userText: input.userText,
        assistantText: input.assistantText,
        openItems: input.openItems,
        canCapture,
      }),
    })
    const text = typeof (res as { text?: unknown })?.text === "string" ? (res as { text: string }).text : ""
    return parseReconcileResponse(text, new Set(input.openItems.map((i) => i.id)), canCapture)
  } catch {
    return { withdraw: [] }
  }
}

export async function detectMissedAttention(input: {
  ctx: ServerContext
  sessionID: string
  assistantText: string
  openItems: readonly QueueItem[]
  modelSpec?: ModelSpec
  minChars: number
}): Promise<CaughtAttention | undefined> {
  const res = await reconcileOnIdle({
    ...input,
    userText: "",
    allowNewCapture: true,
  })
  return res.capture
}
