import { Rpc } from "@opencode/plugin/rpc"

// Shared RPC contract between the server plugin (src/index.ts) and the TUI/Desktop UIs.
// Uses JSON Schema so no extra runtime validator dependency is needed.
export const AttentionRpc = Rpc.define({
  id: "attention",
  methods: {
    snapshot: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    clearStale: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          maxAgeMs: { type: "number" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { cleared: { type: "number" } },
        required: ["cleared"],
      },
    },
    answer: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          itemID: { type: "string" },
          answer: { type: "string" },
          typed: { type: "boolean" },
        },
        required: ["sessionID", "itemID", "answer"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          silent: { type: "boolean" },
          error: { type: "string" },
        },
        required: ["ok"],
      },
    },
    batchAck: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          acked: { type: "number" },
          errors: { type: "array", items: { type: "string" } },
        },
        required: ["acked", "errors"],
      },
    },
    snooze: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          itemID: { type: "string" },
        },
        required: ["sessionID", "itemID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    },
    dismiss: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          itemID: { type: "string" },
          reason: { type: "string" },
        },
        required: ["sessionID", "itemID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    },
    sendChat: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          itemID: { type: "string" },
          text: { type: "string" },
          explainSimply: { type: "boolean" },
        },
        required: ["sessionID", "itemID", "text"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          messageID: { type: "string" },
          error: { type: "string" },
        },
        required: ["ok"],
      },
    },
    retryChat: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          messageID: { type: "string" },
        },
        required: ["sessionID", "messageID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    },
    cancelChat: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          itemID: { type: "string" },
          messageID: { type: "string" },
        },
        required: ["sessionID", "itemID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    },
    pause: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          action: { type: "string" },
          minutes: { type: "number" },
          reason: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          pause: { type: ["object", "null"] },
          message: { type: "string" },
        },
        required: ["ok", "message"],
      },
    },
    undoClose: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          reason: { type: "string" },
          itemID: { type: "string" },
          title: { type: "string" },
          urgency: { type: "string" },
          kind: { type: "string" },
        },
        required: ["sessionID", "reason"],
      },
    },
  },
})

// ponytail: bounded reconnect loop; falls back to .on for clients/mocks without subscribe.
export function subscribeChanged<E>(
  events: {
    subscribe?: (name: "changed", options: { signal: AbortSignal }) => AsyncIterable<E>
    on: (name: "changed", handler: (event: E) => void) => () => void
  },
  handler: (event: E) => void,
  onReconnect?: () => void,
): () => void {
  if (typeof events.subscribe !== "function") return events.on("changed", handler)
  const controller = new AbortController()
  let cancelSleep: (() => void) | undefined
  let activeIter: AsyncIterator<unknown> | undefined
  const sleep = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        cancelSleep = undefined
        resolve()
      }, ms)
      cancelSleep = () => {
        clearTimeout(timer)
        cancelSleep = undefined
        resolve()
      }
    })
  void (async () => {
    let attempt = 0
    let delay = 500
    while (!controller.signal.aborted) {
      const started = Date.now()
      try {
        const stream = events.subscribe!("changed", { signal: controller.signal })
        const iter = stream[Symbol.asyncIterator]() as AsyncIterator<unknown>
        activeIter = iter
        let nextPromise = iter.next() as Promise<IteratorResult<E>>
        try {
          if (attempt > 0 && !controller.signal.aborted) onReconnect?.()
        } catch {
          // ponytail: catch-up failure must not skip awaiting the pending stream event.
        }
        try {
          for (;;) {
            let onAbort: (() => void) | undefined
            const abortPromise = new Promise<IteratorResult<E>>((resolve) => {
              onAbort = () => resolve({ done: true, value: undefined as E })
              if (controller.signal.aborted) onAbort()
              else controller.signal.addEventListener("abort", onAbort, { once: true })
            })
            const cleanupAbort = () => {
              if (onAbort) controller.signal.removeEventListener("abort", onAbort)
            }
            // Clean up the abort listener when nextPromise settles; swallow a losing nextPromise rejection.
            void nextPromise.then(cleanupAbort, cleanupAbort)
            void nextPromise.catch(() => undefined)
            const result = await Promise.race([nextPromise, abortPromise])
            cleanupAbort()
            if (result.done || controller.signal.aborted) break
            delay = 500
            nextPromise = iter.next() as Promise<IteratorResult<E>>
            try {
              handler(result.value)
            } catch {
              // ponytail: handler failure must never tear down a healthy stream.
            }
          }
        } finally {
          void iter.return?.().catch(() => undefined)
          if (activeIter === iter) activeIter = undefined
        }
      } catch {
        // ponytail: stream errors (overflow/reset, sync subscribe throw) fall through to bounded backoff + reconnect.
      }
      if (controller.signal.aborted) break
      if (Date.now() - started >= 5000) delay = 500
      await sleep(delay)
      delay = Math.min(delay * 2, 5000)
      attempt += 1
    }
  })().catch(() => undefined)
  return () => {
    controller.abort()
    cancelSleep?.()
    void activeIter?.return?.().catch(() => undefined)
  }
}
