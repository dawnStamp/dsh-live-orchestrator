<h1 align="center">dsh-live-orchestrator</h1>

<p align="center">
  Turn <strong>Antigravity</strong>, <strong>Codex</strong>, or any standard <code>stdio</code> MCP client into an orchestrator for <a href="https://github.com/deepseek-ai/deepseek-harness"><strong>DeepSeek Harness (DSH)</strong></a> Desktop —<br />
  with native workspace routing, persistent session reuse, concurrency write locks, zero-polling background wait, and hot-reload settings.
</p>

<p align="center">
  <strong>English</strong> &nbsp;·&nbsp;
  <a href="README.zh.md">简体中文</a>
</p>

<p align="center">
  <a href="https://nodejs.org/"><img src="assets/badges/node.svg" height="20" alt="Node.js >= 22" /></a>
  <img src="assets/badges/dsh.svg" height="20" alt="DSH >= 0.2.2-rc.2" />
  <img src="assets/badges/mcp.svg" height="20" alt="MCP stdio" />
  <a href="LICENSE"><img src="assets/badges/license.svg" height="20" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> &nbsp;·&nbsp;
  <a href="#core-capabilities">Core Capabilities</a> &nbsp;·&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;·&nbsp;
  <a href="#workflows">Workflows</a> &nbsp;·&nbsp;
  <a href="#reference">Reference</a> &nbsp;·&nbsp;
  <a href="#troubleshooting">Troubleshooting</a> &nbsp;·&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

---

> **In one sentence:** Use Antigravity, Codex, or any MCP host as the orchestrator brain while offloading coding, codebase search, and troubleshooting to your local DeepSeek Harness (DSH) Desktop — live in your project workspace and ready for instant manual takeover.

## Quick Start

The minimum DSH version is `0.2.2-rc.2`, with no upper limit. The plugin selects APIs by availability. The table documents previously reviewed releases. The desktop baseline in `dsh_status` is for diagnostics only. Future API changes may still require a plugin update.

| DSH version | Settings authorization | Model catalog | Workspace directories |
| --- | --- | --- | --- |
| `0.2.2-rc.2` through `rc.5` | `connection.requestRejection` | `sessionController.modelCatalog` | `workspace.path` |
| `0.2.3-alpha.1` through `alpha.3` | Host authentication and owner check | `sessionController.modelCatalog` | `workspace.path` |
| `0.2.3-alpha.4`, `0.3.0-alpha.1`, `0.3.0-rc.1` through `rc.5` | Host authentication and owner check | `modelController.catalog` | `workspace.path` |
| `0.4.0-alpha.1` | Host authentication and owner check | `modelController.catalog` | `workspaceRegistry.environments` (fallback to `workspace.path` on older hosts) |

### 1. Install into DeepSeek Harness

Search for **`dsh-live-orchestrator`** in the **DSH Plugin Market (`dsh-market`)** and install it with one click, or run:

```bash
# Install prebuilt tarball from GitHub Releases (Desktop or Web profile)
dsh plugin --profile desktop add https://github.com/dawnStamp/dsh-live-orchestrator/releases/latest/download/dsh-live-orchestrator.tgz
# or for DSH Web:
dsh plugin --profile web add https://github.com/dawnStamp/dsh-live-orchestrator/releases/latest/download/dsh-live-orchestrator.tgz

# Or install directly from GitHub source
dsh plugin --profile desktop add github:dawnStamp/dsh-live-orchestrator
```

Restart DSH Desktop once — the bundled [`cordis.patch.yml`](cordis.patch.yml) mounts the plugin automatically with no manual profile editing required.

### 2. One-Click Host Integration

Open **Settings → 协同编排** inside DSH Desktop:

1. Under **One-Click Host Integration**, select **Antigravity** or **Codex** from the dropdown and click **One-Click Connect** to register the MCP server and install the skill. You can connect multiple clients independently. The dropdown only selects which client to manage. Session titles automatically identify the client that dispatched the task.
2. Restart the target Antigravity / Codex client and open a **new conversation**.
3. Ask the host model to run `dsh_status` — once you see the bridge online and your workspace list, you are ready to go; request models or skills on demand with `detail: "full"` or `fields`.

You can also run the same setup from the CLI in your installed plugin directory (or local source directory):

```bash
node "<path-to-installed-plugin>/bin/cli.mjs" install all          # Connect both Antigravity and Codex
node "<path-to-installed-plugin>/bin/cli.mjs" install antigravity  # Connect Antigravity only
node "<path-to-installed-plugin>/bin/cli.mjs" install codex        # Connect Codex only
```

<details>
<summary>Alternative: Local source development &amp; custom MCP hosts</summary>

**Local source build:**

```bash
git clone https://github.com/dawnStamp/dsh-live-orchestrator.git dsh-live-orchestrator
cd dsh-live-orchestrator
npm install
npm run build
dsh plugin --profile desktop add link:/path/to/dsh-live-orchestrator
```

**Any other standard `stdio` MCP client:**

The DSH Settings panel displays the exact local path to `mcp-server/server.mjs`. Register it in your client's MCP config (port discovery is automatic via `$DSH_HOME/.live-bridge-runtime.json`, compatible with both DSH Desktop and DSH Web) and optionally set `DSH_ORCHESTRATOR_HOST` to distinguish the host prefix in DSH session titles:

```json
"dsh-executor": {
  "command": "node",
  "args": ["<path-to-package>/mcp-server/server.mjs"],
  "env": {
    "DSH_ORCHESTRATOR_HOST": "CustomHost",
    "DSH_EXECUTOR_HOST_TIMEOUT_MS": "620000"
  },
  "timeoutMs": 620000
}
```

</details>

---

## Core Capabilities

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Native Workspace Routing &amp; Live Takeover</strong><br />
      Dispatches tasks directly via DSH's native <code>sessionController</code> and <code>workspaceRegistry</code>. Sessions appear immediately at the top of the matching project workspace in DSH Desktop so you can watch progress or take over manually at any time.
    </td>
    <td width="50%" valign="top">
      <strong>Persistent Session Reuse &amp; Traceability</strong><br />
      Pass <code>sourceConversationId</code> to normalize DSH titles as <code>&lt;title&gt; &lt;host&gt;:&lt;id&gt;</code> and automatically reuse the latest idle session in the same workspace directory, preserving full multi-turn context without re-reading the codebase.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Directory Write Lock &amp; Read-Only Concurrency</strong><br />
      Enforces an exclusive write lock per workspace directory in <code>write</code> mode (returning HTTP 409 on conflicts) while allowing parallel read-only inspection across the same directory with <code>accessMode: "read-only"</code>.
    </td>
    <td width="50%" valign="top">
      <strong>Background waiting</strong><br />
      Dispatch with <code>wait: false</code> to receive <code>sessionId</code> and <code>WAIT_SCRIPT</code>. The script handles 30-second long polls locally so the orchestrator can collect the report without repeatedly requesting status.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Stall Detection &amp; Report Offload</strong><br />
      Monitors active session progress (including LLM streaming with a configurable heartbeat) and returns <code>STATUS: STALLED</code> without killing the DSH session when idle exceeds the threshold with no streaming output or new events. Oversized outputs automatically offload to <code>$DSH_HOME/live-bridge-reports/</code> with head/tail previews.
    </td>
    <td width="50%" valign="top">
      <strong>Hot-Reload Settings UI &amp; Loopback Security</strong><br />
      Configure default model, reasoning effort, agent preset, session reuse, timeouts, and report directories in DSH Settings with instant hot reload. Binds strictly to <code>127.0.0.1</code> with a local bearer token; zero external runtime dependencies.
    </td>
  </tr>
</table>

---

## Architecture

```text
[External Orchestrator (Antigravity / Codex / Any stdio MCP Client)]
        │  Standard local stdio MCP (dsh-executor)
        ▼
[mcp-server/server.mjs] (Zero-dependency Node.js ESM)
        │  HTTP 127.0.0.1:24810 (Bearer local random token)
        ▼
[lib/index.js] (DSH Desktop Cordis Plugin)
        ├── workspaceRegistry.resolveByPath(cwd)  → Match & attach to DSH workspace
        ├── sessionController.create / prompt     → Live session streaming to sidebar
        ├── agent.model.select(...)               → Per-dispatch model override
        └── webServer + connection                → Same-origin UI API /api/dsh-live-bridge/*
```

### Package Layout

| Path | Responsibility |
| --- | --- |
| [`lib/`](lib/index.js) · [`src/`](src/client/SettingsSection.tsx) | DSH loopback bridge service, host installer, and hot-reload Settings UI |
| [`mcp-server/`](mcp-server/README.md) | Zero-dependency Node.js `stdio` MCP Server (`server.mjs`) and background waiter (`wait.mjs`) |
| [`skill/dsh-live-orchestrator/`](skill/dsh-live-orchestrator/SKILL.md) | 4-phase orchestration skill guiding scope confirmation, dispatch, `NEED_INPUT` resume, and diff review |
| [`bin/cli.mjs`](bin/cli.mjs) | CLI entry point (`status` / `install` / `uninstall` / `mcp`) |
| [`cordis.patch.yml`](cordis.patch.yml) | Automatic DSH bundle patch for zero-config plugin mounting |

---

## Workflows

Invoke `/dsh-live-orchestrator` to delegate on demand. Antigravity uses the Conversation ID from context. In Codex, pass the current thread's `CODEX_THREAD_ID` explicitly. If omitted, `dsh_run` and `dsh_status` try the Codex MCP process environment. Always pass the ID when sharing a process across threads. Without a valid ID, dispatch uses `unknown` and disables automatic reuse.

### 1. Multi-Turn Feature Implementation &amp; Resume

Keep architecture decisions in the orchestrator while delegating multi-file edits and iterative fixes to a persistent DSH session:

```jsonc
// Turn 1 — dsh_run: dispatch task with workspace cwd and sourceConversationId
{
  "task": "Implement input validation for the login form and list changed files.",
  "cwd": "/path/to/your-project",
  "sourceConversationId": "<conversation-id>",
  "title": "Add login validation"
}

// Turn 2 — dsh_resume: answer NEED_INPUT or apply follow-up diff tweaks in the same session
{
  "sessionId": "<session-id>",
  "message": "Also return field-level error codes on HTTP 422 responses."
}
```

### 2. Concurrent Read-Only Code &amp; Environment Audits

Run multiple inspection tasks against the same repository without blocking on directory write locks:

> **Parallel execution advice:** when work must fan out, use **a single DSH session** and have that session spawn its own subagents in parallel (`Promise.all` inside `run_code`). Do not split the work into multiple top-level DSH sessions unless the user explicitly asks for it.

```jsonc
{
  "task": "Audit src/auth for token refresh edge cases without modifying any files.",
  "cwd": "/path/to/your-project",
  "accessMode": "read-only",
  "wait": true
}
```

The bridge adds a read-only instruction based on the effective mode. Resume inherits the previous mode while the turn is tracked, then falls back to the configured default. Specify read-only explicitly on each read-only turn. The instruction does not provide filesystem isolation.

### 3. Non-Blocking Dispatch and Result Collection

Antigravity can use background completion notifications. Codex waits for the same script process and collects its output before ending the turn.

Avoid MCP call timeouts and polling token burn on multi-minute tasks:

```jsonc
// 1. Dispatch with wait: false to receive SESSION_ID and WAIT_SCRIPT immediately
{
  "task": "Refactor service layer error handling across modules.",
  "cwd": "/path/to/your-project",
  "wait": false
}
```

```bash
# 2. Run the returned WAIT_SCRIPT in background; exits with formatted summary when settled
node "<WAIT_SCRIPT>" "<sessionId>"
```

**Codex (1.0.9)** — In the dispatching thread, use `node "<WAIT_SCRIPT>" "<sessionId>" --codex` instead of the command above. After `CODEX_WAIT: STARTED` or `ACTIVE`, end the turn. A detached worker polls locally and queues a notice when the task settles or needs attention. Codex Desktop consumes the queue and starts the next turn whether the worker uses its bundled CLI or the CLI on PATH. Outside Codex Desktop, the worker uses `queue --resume`. Check the printed `RECEIPT` and use `dsh_status(sessionId)` if no notification arrives. If registration fails, use the ordinary waiter.

---

## Reference

### 5 MCP Tools

| Tool | Required Args | Optional Args | Description |
| --- | --- | --- | --- |
| `dsh_status` | *none* | `sessionId`, `sourceConversationId`, `cwd`, `includeSkills`, `detail`, `fields`, `waitMs` | Omit `sessionId` to query bridge capabilities on demand (default `standard`; no Skill scan or model load unless requested; `detail` is `compact`/`standard`/`full`, `fields` selects sections, `cwd` filters workspaces/sessions/locks). Pass `sessionId` to query task progress or final report (`waitMs` supports `0–60000` long polling). |
| `dsh_run` | `task`, `cwd` | `sourceConversationId`, `sourceHost`, `title`, `forceNewSession`, `accessMode`, `agentPreset`, `provider`, `model`, `reasoningEffort`, `wait`, `stallTimeoutSec`, `inlineSummaryLimit`, `autoCreateWorkspace`, `enforceProtocol`, `timeoutMs` | Dispatch a write or read-only task to DSH, automatically routing to the matching workspace and reusing the latest idle session for the same `sourceConversationId + cwd` unless `forceNewSession: true`. |
| `dsh_resume` | `sessionId`, `message` | `cwd`, `accessMode`, `provider`, `model`, `reasoningEffort`, `wait`, `stallTimeoutSec`, `inlineSummaryLimit`, `timeoutMs` | Continue an existing DSH session in place for follow-ups, answering `NEED_INPUT`, or applying diff review fixes. |
| `dsh_answer` | `sessionId`, `sourceConversationId`, `requestId` | `answers`, `delegateToDesktop` | Answer the current native question or hand it to DSH Desktop. |
| `dsh_cancel` | `sessionId` | *none* | Cancel an active turn in DSH Desktop and release its directory write lock. |

**Bridge endpoints:** anonymous `GET /health` returns only online status and basic versions; token-authenticated `GET /capabilities` (and `GET /health` with a valid token) supports `detail`, `fields`, `cwd`, `sourceConversationId`, and `includeSkills` for on-demand capability responses.

### Background Waiter (`mcp-server/wait.mjs`)

```bash
node "<path-to-package>/mcp-server/wait.mjs" "<sessionId>" [maxMinutes]
```

For `WAITING_INPUT` with `CAN_ANSWER: true`, send answers for `QUESTIONS` via `dsh_answer`. The Codex worker keeps listening. In Antigravity, run `node "<WAIT_SCRIPT>" "<sessionId>" --after-input "<INPUT_ID>"` to wait for the next question or the final result. Approvals, plan reviews and timed prompts stay on DSH Desktop. Use `dsh_resume` for text-based `NEED_INPUT` replies.

Polls `GET /status?waitMs=30000` until the task reaches `DONE`, `WAITING_INPUT`, `NEED_INPUT`, `STALLED`, or `ERROR` (up to `maxMinutes`, default `30`, max `180`). Exit codes: `0` settled or wait timeout reached (session remains intact in DSH), `1` execution error or unreachable bridge, `2` missing arguments.

<details>
<summary><strong>Settings UI Options (<code>live-bridge-config.json</code>) &amp; Environment Variables</strong></summary>

#### Configuration Priority

`Per-call MCP args` > `Settings UI ($DSH_HOME/live-bridge-config.json)` > `cordis.patch.yml` > `Built-in defaults`

**Emergency fallback model.** `fallbackEnabled` / `fallbackProvider` / `fallbackModel` / `fallbackReasoningEffort` are an independent group from `defaultProvider` / `defaultModel` / `defaultReasoningEffort`: the latter still define the default model for newly created sessions, while the former take effect **only** when a call fails in a fallbackable way (rate limit / quota / auth / overloaded / network / model unavailable). On such errors the bridge degrades automatically **within the same session** (never creating a new session), retries at most **once** with the fallback model, and prefixes the returned report with a `FALLBACK:` line so the host can tell a degraded run from a normal one.

`fallbackProvider` and `fallbackModel` both default to `null` (not configured). **Nothing degrades automatically until you fill them in** on the DSH Settings page or in `$DSH_HOME/live-bridge-config.json`, and the chosen provider / model must exist in your local DSH model catalog — the bridge refuses the retry (and reports `FALLBACK: 跳过兜底重试` with the reason) when it does not.

> Example only — replace the placeholders with models from your own DSH model catalog:
>
> ```json
> { "fallbackEnabled": true, "fallbackProvider": "<provider>", "fallbackModel": "<model>", "fallbackReasoningEffort": "high" }
> ```

**Settings selectors (v1.0.4 onward).** The Settings page merges "default provider + model + reasoning effort" and "fallback provider + model + reasoning effort" into **one selector each** — a single trigger (button / input) opens a dialog with two-level drill-down: pick the model first, then pick a thinking level that model actually supports. The available levels come from the DSH live model catalog's `reasoning.efforts` and are **no longer hardcoded**, so the options follow the selected model; when the selected model does not support thinking levels, the effort is stored as `null`, meaning follow that model's default level.

**Which errors trigger the fallback**

| Category | Meaning | Triggers fallback |
| --- | --- | --- |
| `rate_limit` | Rate limited (429 / too many requests) | Yes |
| `quota` | Quota exhausted (402 / insufficient_quota / balance due) | Yes |
| `auth` | Credentials or auth failure (401 / 403 / invalid api key / expired key) | Yes |
| `overloaded` | Service overloaded (500/502/503/504/529 / overloaded / model busy) | Yes |
| `network` | Network & upstream failure (ECONNRESET / ETIMEDOUT / ENOTFOUND / socket hang up / fetch failed) | Yes |
| `model_unavailable` | Model unavailable (model not found / retired / channel offline) | Yes |
| `cancelled` | Cancelled by the user | No |
| `context_overflow` | Context too long (context length exceeded) | No |
| `content_refused` | Refused by content safety | No |
| `tool_failure` | Tool execution failed | No |
| `unknown` | Unclassified (incl. empty response / broken stream / task's own business error) | No |

Classification prefers DSH's structured error fields (`reason.error.code` / `status` in `turn/end`); message-pattern matching is only a fallback. In every case the bridge retries at most **once**, **only within the same session**, and **never creates a new session**.

| Key | Default | Description |
| --- | --- | --- |
| `defaultProvider` / `defaultModel` | `null` | Default provider &amp; model ID for newly created sessions (`null` follows DSH Desktop default) |
| `defaultReasoningEffort` | `null` | `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max` |
| `defaultAgentPreset` | `standard` | Default DSH agent preset |
| `autoReuseSession` | `true` | Reuse the latest idle session matching `sourceConversationId + cwd` |
| `reuseMaxIdleMinutes` | `0` | Max idle minutes before creating a fresh session (`0` = unlimited) |
| `autoCreateWorkspace` | `false` | Automatically register `cwd` as a DSH workspace when unmatched |
| `defaultTimeoutSec` | `600` | Sync wait timeout in seconds (`30–3600`) |
| `defaultStallTimeoutSec` | `180` | Idle seconds across LLM streaming, the session tree (including subagents &amp; active jobs) before reporting `STATUS: STALLED` (`0–3600`, `0` disables) |
| `streamHeartbeatSec` | `null` | LLM streaming keepalive heartbeat throttle in seconds; `null` follows half of the stall threshold (`180s` → `90s`), a manual value (`1–1800`) stops auto-follow, `0` disables stream keepalive; settings slider range `5–450` |
| `inlineSummaryLimit` | `8000` | Max inline characters (`1000–200000`) before offloading to disk |
| `defaultAccessMode` | `write` | `write` (exclusive lock) or `read-only` (concurrent reads) |
| `reportDir` | `""` | Custom report directory (empty defaults to `$DSH_HOME/live-bridge-reports`) |
| `reportFileNameTemplate` | `{sessionId}-{timestamp}.md` | Filename template (`{sessionId}`, `{timestamp}`, `{date}`, `{title}`) |
| `reportGroupByWorkspace` | `true` | Group offloaded reports into workspace subdirectories |
| `maxReportFiles` | `100` | Max retained report files (`10–2000`) |
| `maxConvMapEntries` | `200` | Max persisted session mapping entries (`20–2000`) |
| `fallbackEnabled` | `true` | Emergency fallback: auto-retry once on fallbackable model failures (rate limit / quota / auth / overloaded / network / model unavailable) |
| `fallbackProvider` | `null` | Fallback provider ID used only for the emergency retry (`null` = not configured, nothing degrades; must be picked from your local DSH model catalog) |
| `fallbackModel` | `null` | Fallback model ID used only for the emergency retry (`null` = not configured, nothing degrades; must exist in your local DSH model catalog) |
| `fallbackReasoningEffort` | `high` | Reasoning effort for the emergency retry; may be `null` to follow the target model's default level (for fallback models that do not support thinking levels) |

#### Environment Variables

- `DSH_LIVE_BRIDGE_URL` — Optional explicit bridge URL override (when omitted, auto-discovers the active loopback port from `$DSH_HOME/.live-bridge-runtime.json`, falling back to `http://127.0.0.1:24810`).
- `DSH_HOME` — Override DSH home directory (default `~/.dsh`) for token, config, and report paths.
- `DSH_ORCHESTRATOR_HOST` — Host label override in session titles (lower priority than `dsh_run.sourceHost`).
- `DSH_EXECUTOR_HOST_TIMEOUT_MS` — Declare the host MCP wrapper timeout ceiling (default `620000`) for `TIMEOUT_WARNING` hints.

</details>

---

## Troubleshooting

| Symptom | Resolution |
| --- | --- |
| Cannot connect to `127.0.0.1:24810` | Ensure DSH Desktop is running and `dsh-live-orchestrator` is enabled, then check `dsh_status`. |
| `dsh-executor` tools missing after One-Click Connect | Restart Antigravity / Codex and start a **new conversation** to reload MCP tools and skills. |
| **协同编排** missing in DSH Settings | Restart DSH Desktop once after installing the plugin. |
| Settings keep loading or the model list reports `modelCatalog is not a function` | Update the plugin to 1.0.6 and restart DSH. The plugin retains the 0.2.2 APIs and supports host authentication from 0.2.3 and the new model catalog from 0.2.3-alpha.4. If access is denied, open settings as the host owner. |
| Session appears under Ungrouped in DSH | Add the project directory as a workspace in DSH, or enable `autoCreateWorkspace`. |
| Host reports MCP call timeout on long sync runs | Increase sync timeout in DSH Settings and re-click One-Click Connect, or switch to `wait: false` + `wait.mjs`. |
| Verify MCP server manually from terminal | Run `echo '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' \| node <path-to-package>/mcp-server/server.mjs`. |

---

## License

Released under the [MIT License](LICENSE).
