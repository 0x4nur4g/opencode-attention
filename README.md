# opencode-attention

An attention filter, decision desk, and isolated read-only **DISCUSS** side-chat plugin for **OpenCode V2** (Server + TUI + Desktop GUI).

In long or autonomous sessions, routine tool output buries the 5% of things that genuinely need human judgment, approval, action, or acknowledgment. `opencode-attention` pulls those items into a dedicated, non-blocking side panel — while letting the agent keep working on independent tasks and giving you a safe read-only partner to verify facts before deciding.

## Features

- **Four structured item kinds + urgency triage** (`blocking` → `normal` → `low`, then oldest-first):
  - `decision` — tradeoffs/choices with an explicit recommended option and optional default while waiting.
  - `approval` — destructive, external, or irreversible gates (`reversible: false`, highlighted impact, risky `(!)` markers).
  - `action` — steps only you can perform (browser login, manual check, secret placement).
  - `ack` — important FYIs/caveats that must be explicitly acknowledged.
- **Truly silent acknowledgments:** Clicking or pressing `a` on a plain `ack` item records it in `answers-log.jsonl` and injects it into the session's next turn context without enqueuing a prompt or waking the agent. Typing a comment/override or discussing first wakes and steers the session normally.
- **Native tools + live open-queue awareness:** Exposes `attention_post`, `attention_update`, `attention_withdraw`, and `attention_list`, and injects currently open and silently acknowledged items into model context so the agent avoids duplicates and withdraws moot items.
- **Subagent rollup & cross-session awareness:** Items posted by subagents automatically surface in the root session's panel (tagged with the subagent) and route answers back to the originating session. Cross-session badges let you jump straight to other sessions in the same project needing attention.
- **Idle Reconciler & Catcher** (on by default): When a session goes idle and no background work is running, a lightweight check automatically withdraws open items already answered or superseded in chat, and captures missed questions, approval requests, or critical caveats as `[auto]` cards (skipping report contents and polite closers).
- **Isolated read-only DISCUSS partner:**
  - One-key **`Explain simply` (`e`)** translates jargon-heavy cards into plain English after checking referenced files, commits, and issues.
  - Runs inside an isolated, archived scratch session (removed immediately after replying — never leaks into or wakes the main session) enforced by both session permissions and a strict read-only tool/shell/secret-file/Cypher guard (blocks reading OpenCode/auth/hosts/service configs in DISCUSS).
  - **Quote-verified auto-close + 5s Undo:** When your own words in chat give a decision, the plugin verifies the closing quote verbatim against your messages and starts a 5-second countdown with `Undo` (`u`) before sending `[attention:<id>] <decision>` + `[PANE MODEL] RELEVANT CONTEXT` + the full attributed chat (`[OWNER]` lines are never truncated).
- **Fast triage ergonomics:** Focus view (`1`–`9`, `a`, `t`, `e`, `s` snooze, `d` details, `Shift+D` / `[Dismiss]` to silently dismiss any stale/obsolete item without messaging the main session, `c` chat) + Inbox view (`i`) with urgency groups, `Batch-Ack` (`Shift+A`) for safe FYIs, auto-advance to next open item, and closed-item history; the panel auto-closes when the last open item is cleared (configurable via `autoCloseWhenEmpty`).
- **Durable audit log & redaction:** Every answer and rollback is appended to `<queueDir>/answers-log.jsonl` (`0600`) with credential tokens redacted from persisted logs while still delivering pasted tokens to the live session.

## Attention Pause

The Attention queue can be paused globally (all sessions and workspaces) for at least 30 minutes — for example when away or on a phone. While paused, everything goes to normal chat instead of the Attention queue; already-open items stay queued. The pause can be stopped at any time and expires automatically.

- Tool `attention_pause`: `action` is `pause`, `resume`, or `status`; `minutes` defaults to 30 (minimum 30, maximum 1440); an optional `reason` records why the queue was paused.
- TUI slash commands: `/attention-pause` pauses for 30 minutes; `/attention-resume` resumes immediately.
- The TUI panel and footer badge (and the GUI panel) show `⏸ Paused` with the remaining time and a Resume control while a pause is active.

## Install

Add to `~/.config/opencode/opencode.json` (or `.opencode/opencode.json`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-attention"]
}
```

Or install directly from GitHub:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:0x4nur4g/opencode-attention"]
}
```

## Configuration & Model Selection

All options are optional:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-attention",
      "options": {
        "queueDir": "~/.local/share/opencode/attention",
        "autoOpenPanel": true,
        "autoCloseWhenEmpty": true,
        "notifyOnArrival": true,
        "composerPillScope": "repo",
        "discuss": {
          "model": "openai/gpt-6-luna-fast#max",
          "maxTurns": 6,
          "timeoutMs": 180000
        },
        "idleCatcher": {
          "enabled": true,
          "model": "openai/gpt-6-luna-fast#low",
          "minChars": 120
        }
      }
    }
  ]
}
```

`composerPillScope` scopes the desktop composer pill: `"repo"` (default) counts open items across the current project, `"session"` counts only the current session.

### How the model is chosen (for DISCUSS and Idle Attention Catcher)

Model specs use `"provider/model"` or `"provider/model#variant"`. When `discuss.model` or `idleCatcher.model` is not set, `opencode-attention` resolves automatically in this order:

1. Explicit `discuss.model` / `idleCatcher.model` in plugin `options`
2. Your configured `explore` agent model in OpenCode (already authenticated and tuned for fast read-only checks)
3. The current session's active model
4. OpenCode's default model

When inheriting from `explore`, the current session, or OpenCode's default model (no explicit model configured), heavy reasoning variants (`#max`, `#xhigh`, `#high`) are stripped automatically so DISCUSS and the Idle Reconciler stay fast. An explicit `discuss.model` or `idleCatcher.model` (including any `#variant`) is used verbatim.

## Controls

### TUI (`./tui`)
- **`/attention`** (or `/attn`, or `<leader>d` / `ctrl+x d`): open, focus, or close the side panel.
- Click anywhere in the panel to focus it; click the DISCUSS input bar to type; hover any button/option/row for visual feedback; drag-select card or chat text freely without accidentally triggering buttons.
- Inside the panel (when DISCUSS input is not focused):
  - `1`–`9`: pick an option (risky `(!)` / irreversible approval choices ask a quick confirmation)
  - `a` or `Enter` (on `ack` items): silent Acknowledge
  - `t`: custom answer / override comment (wakes agent)
  - `e`: Explain simply (read-only DISCUSS)
  - `s`: Snooze / defer to back of queue
  - `p` / `n` or `←` / `→`: Previous / Next open item
  - `j` / `k` or `↑` / `↓` (and `PageUp` / `PageDown`): scroll card & DISCUSS thread (in Inbox view: move selection cursor + `Enter` to open)
  - `i`: toggle Inbox / Focus view
  - `Shift+A`: Batch-Ack all safe `ack` items
  - `Shift+D`: Dismiss current open item silently (no prompt sent to session)
  - `d`: toggle full details
  - `c` or `Tab`: focus DISCUSS chat input (`Esc` or `Tab` exits back to hotkeys without interrupting the main session)
  - `u`: Undo pending chat close
  - `r`: Retry failed DISCUSS reply
  - `x`: Cancel in-flight DISCUSS run
  - `f`: toggle fullscreen
  - `Esc`: step back (DISCUSS input → closed view → Inbox → close panel)

### Desktop GUI (`./gui-experimental` → `gui/plugin.toml`)
- Native Rune (Psychoscript) plugin: manifest at `gui/plugin.toml`, committed bundle at `gui/init.js` (rebuilt with `bun run build`); the package `exports` key `./gui-experimental` points at the manifest.
- **Attention** side panel (Focus/Inbox, Decision/Discuss tabs, pause banner, pending-close Undo) + floating **ComposerPill** badge above the prompt whenever items are waiting.
- Live arrivals toast, notify, and auto-open the panel per the configured options.
- `/attention` or `mod+alt+a` toggles the panel; `/attention-pause` / `/attention-resume` control the global pause.
- `ctx.options` and live behaviour are as configured in the plugin entry's `options` object (`notifyOnArrival`, `autoOpenPanel`, `autoCloseWhenEmpty`).

## Development

```bash
bun install
bun run typecheck
bun run build   # rebuilds the committed gui/init.js bundle
bun test
```

## License

MIT
