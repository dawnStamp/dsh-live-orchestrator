# dsh-executor MCP Server

面向外部编排客户端（以 Antigravity 桌面端 / IDE / `agy` CLI 与 Codex 为主，兼容其他标准本地 `stdio` MCP 客户端）的轻量本地 `stdio` MCP Server（纯 Node.js ESM，零外部依赖），通过本机 `http://127.0.0.1:24810` 与 DSH 桌面端的 `dsh-live-orchestrator` 插件联动。

> 推荐使用 DSH 设置页「协同编排 → 编排端一键接入」或在已安装的插件目录运行 `node bin/cli.mjs install all` 自动完成注册，无需手写下方配置。

## 文件说明

- `server.mjs`：MCP Server 主入口（JSON-RPC 2.0 over stdio）。
- `wait.mjs`：长任务后台静默等待脚本，配合 `dsh_run(..., wait: false)` 或 `dsh_resume(..., wait: false)` 使用，在本地进程内以 30 秒长轮询等待结果并退出。

## 暴露工具

- `dsh_status`：
  - 不传 `sessionId`：按需探测实时桥能力（默认 `standard`，不扫描 Skill、不加载模型；支持 `detail=compact|standard|full`、`fields`、`cwd`、`sourceConversationId`、`includeSkills`），返回版本、配置摘要、工作区、写锁、MCP、关联会话及按需的 Skill/模型/报告信息；并展示流式保活心跳 `streamHeartbeatSec`（`null` 自动跟随卡死阈值对半，手动设置后固定）与流式监听状态。
  - 传入 `sessionId`：查询异步任务的实时进度、`STALLED` 状态或最终完成报告（支持 `waitMs` 0~60000ms 长轮询）。
- `dsh_run`：向 DSH 桌面端派发开发、修改或只读排查任务，按 `<任务标题> <来源标识>:<sourceConversationId>` 命名并归入 `cwd` 对应工作区；默认在同 `sourceConversationId + cwd` 下自动复用最近空闲会话（传 `forceNewSession: true` 强开新会话）；支持 `accessMode`（`write` / `read-only`）、`agentPreset`、`provider` / `model`、`reasoningEffort`、`wait`、`stallTimeoutSec`、`inlineSummaryLimit`、`autoCreateWorkspace` 等参数。
- `dsh_resume`：沿用已有 `sessionId` 原地续聊，用于继续跟进同一任务、回答 `NEED_INPUT` 疑问或按 Diff 意见修正。
- **应急兜底模型**：`dsh_run` / `dsh_resume` 遇到使**当前模型无法继续执行**的错误时，桥接端按 DSH 设置页「协同编排 → 应急兜底模型」配置的渠道与模型，在**同一会话**内自动降级（绝不新建会话）重试**一次**；**未配置兜底则不会降级**（`fallbackProvider` / `fallbackModel` 默认均为 `null`，且所选模型须存在于本机 DSH 模型目录中，否则跳过重试并说明原因）。覆盖范围：限流（429）、额度不足（402）、鉴权失效（401/403）、服务过载（5xx/529）、网络与上游异常、模型不可用；用户取消、上下文超长、内容安全拒绝、工具执行失败与未分类错误均不触发。返回文本中的 `FALLBACK:` 标注会带出具体分类（如 `FALLBACK: [rate_limit] ...`），编排端看到该标注即代表本次为降级执行，不要再重复触发兜底。
- **并行建议**：需要并行排查/处理多个方向时，请**只用一个 DSH 会话**，在会话内部拉起子代理并行，不要按接口/模块拆成多个顶层 DSH 会话。
- `dsh_answer`：提交普通原生问题的答案，或转交桌面处理。
- `dsh_cancel`：取消 DSH 桌面端中运行中的指定会话轮次并释放写锁。

## 原生提问

新版 MCP 派单时启用普通原生问题接管。实时桥只接管已关联来源 ID、开启快速唤醒且由本插件跟踪的主会话。等待达到插件设置的阈值后，`dsh_status` 返回 `WAITING_INPUT`。当 `CAN_ANSWER: true` 时，根据 `QUESTIONS` 中的题目 ID 和选项原文调用 `dsh_answer`。例如：

```json
{
  "sessionId": "<SESSION_ID>",
  "sourceConversationId": "<当前编排线程 ID>",
  "requestId": "<REQUEST_ID>",
  "answers": [
    { "id": "q1", "selected": ["结束测试"] },
    { "id": "q2", "custom": "补充说明" }
  ]
}
```

一次回答全部题目。多选可传多个标签，单选只能选一个标签或自定义文本。需要用户判断时在当前编排端询问，再复查请求 ID。转交桌面时省略 `answers` 并传 `delegateToDesktop: true`。达到通知阈值后再等五分钟未作答，问题会自动转交桌面，原请求失效。权限审批、计划审阅、计时请求、未接管的事件和关闭快速唤醒的会话由 DSH 桌面处理。文本 `NEED_INPUT` 使用 `dsh_resume`。

收到带 `INPUT_ID` 的提问后，Codex 的独立等待进程继续运行。Antigravity 或普通脚本已退出时，用 `node "<WAIT_SCRIPT>" "<sessionId>" --after-input "<INPUT_ID>"` 重新等待。该参数仅跳过同一次待答，不影响下一题或最终结果。更新后需让 DSH 重新加载插件，并重新连接 MCP 以发现新工具。调用不带会话 ID 的 `dsh_status` 检查“原生提问监听”是否已注册，单次问题能否作答以 `CAN_ANSWER` 为准。

## 同步超时与宿主提醒

同步调用（`wait !== false`）且未显式传入 `timeoutMs` 时，客户端按以下优先级解析同步等待上限：

1. 读取桥端 `GET /capabilities?detail=compact&fields=config` 的 `config.defaultTimeoutSec`（旧版 Bridge 无该端点时回退 `GET /health`）；
2. 失败时回退读取本地 `~/.dsh/live-bridge-config.json` 中的 `defaultTimeoutSec`；
3. 均不可用时回退 `600` 秒。

客户端随后按 `effectiveTimeoutSec * 1000 + 20_000`（上限 `3_630_000`）规划 HTTP 等待超时，不按宿主基线截断请求。可通过环境变量 `DSH_EXECUTOR_HOST_TIMEOUT_MS` 声明宿主外层 `timeoutMs` 天花板（未声明时默认以 `620000` 作为参考基线）；当所需同步超时超过天花板时，`dsh_status` 与同步调用结果末尾会附带 `TIMEOUT_WARNING` 提示调大宿主超时或改用异步等待模式。

## 后台等待脚本（`wait.mjs`）

当 `dsh_run` 或 `dsh_resume` 以 `wait: false` 派发时，响应会包含 `SESSION_ID` 与 `WAIT_SCRIPT` 绝对路径。在后台运行：

```bash
node "<WAIT_SCRIPT>" "<sessionId>" [maxMinutes]
```

脚本每 30 秒长轮询一次 `GET /status`（等待期间不占用主模型额度）；任务完成、需要输入（`NEED_INPUT`）或触发卡死检测（`STALLED`）时打印精简汇报并退出。

### Codex 原线程通知

在派单线程中执行 `node "<WAIT_SCRIPT>" "<sessionId>" --codex`。脚本读取 `CODEX_THREAD_ID`，优先使用 `CODEX_APP_RUNTIME_CLI_PATH` 选择 CLI，否则从 PATH 查找 `codex`。检测到桌面 CLI 路径或 `CODEX_INTERNAL_ORIGINATOR_OVERRIDE=Codex Desktop` 时只执行 `queue`，由桌面端消费并开启新一轮。非桌面场景通过 `queue --resume` 尝试恢复线程。看到 `CODEX_WAIT: STARTED` 或 `ACTIVE` 后即可结束本轮。注册失败时使用普通等待命令，不重新派单。

独立进程每次最多长轮询 30 秒，持续到任务结束、文本提问、卡顿或连续三次查询失败，不受普通模式的 30 分钟上限影响。脚本只向原线程发送会话 ID、状态和固定取回提示，不转发报告正文。带交互 ID 的待答事件每次只通知一次，后台继续等待。其他阻塞或旧版桥接没有交互 ID 时，处理完后若仍在运行需重新注册。

启动输出的 `RECEIPT` 指向 `$DSH_HOME/codex-wait/` 下的 JSON 文件。`WAITING` 表示正在等待，`QUEUED` 表示 CLI 已接受消息，`QUEUE_WARNING` 表示命令成功但有警告，`QUEUE_FAILED` 表示命令未成功完成。入队不保证桌面端已恢复。若未收到消息，使用 `dsh_status(sessionId)` 核对结果，避免重复派单。

## 环境变量与 MCP 注册示例

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `DSH_LIVE_BRIDGE_URL` | 自动发现（回退 `http://127.0.0.1:24810`） | 可选显式覆盖实时桥地址；留空时自动读取 `$DSH_HOME/.live-bridge-runtime.json` 发现实际监听端口 |
| `DSH_HOME` | `~/.dsh` | DSH 配置根目录（用于读取鉴权令牌 `.live-bridge-token`、运行时端口发现与配置回退） |
| `DSH_LIVE_BRIDGE_TOKEN_FILE` | `$DSH_HOME/.live-bridge-token` | 显式覆盖令牌文件路径 |
| `DSH_LIVE_BRIDGE_RUNTIME_FILE` | `$DSH_HOME/.live-bridge-runtime.json` | 显式覆盖运行时端口发现文件路径 |
| `DSH_LIVE_BRIDGE_CONFIG_FILE` | `$DSH_HOME/live-bridge-config.json` | 显式覆盖本地配置回退文件路径 |
| `DSH_ORCHESTRATOR_HOST` | 随客户端接入写入 | 会话来源优先使用单次 `sourceHost`，其次用该变量，再尝试 MCP 握手中的客户端名称。无法识别时显示 `MCP`。 |
| `CODEX_THREAD_ID` | 空 | 仅 Codex 来源的派单与历史查询在缺少显式 `sourceConversationId` 时读取。由宿主提供，勿在全局配置中写死线程 ID。 |
| `DSH_EXECUTOR_HOST_TIMEOUT_MS` | `620000` | 宿主 `mcp_config.json` 的外层 `timeoutMs` 参考值 |

在 `~/.gemini/config/mcp_config.json` 中注册示例：

```json
"dsh-executor": {
  "command": "node",
  "args": [
    "<path-to-repo>/mcp-server/server.mjs"
  ],
  "env": {
    "DSH_ORCHESTRATOR_HOST": "Antigravity",
    "DSH_EXECUTOR_HOST_TIMEOUT_MS": "620000"
  },
  "timeoutMs": 620000
}
```
