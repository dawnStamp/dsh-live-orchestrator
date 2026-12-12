---
name: dsh-live-orchestrator
description: 仅在用户调用 /dsh-live-orchestrator、明确要求由 DSH 执行或继续已有 DSH 委派时使用。由 Antigravity 或 Codex 负责方案与验收，通过 dsh-executor 将执行交给本机 DSH 桌面端。
---

# DSH 实时协同编排

普通对话和独立的新任务不自动委派。用户启用本技能后，由主模型明确边界、派单与验收，代码检索、修改和多步环境排查交给 DSH。用户要求停止委派时遵从用户指令。

## 1. 确认宿主与会话

- **Antigravity（AGY）**：从 `<user_information>` 读取当前 Conversation ID，来源标识为 `Antigravity`。
- **Codex**：读取当前线程的 `CODEX_THREAD_ID`（PowerShell 用 `$env:CODEX_THREAD_ID`，其他 shell 用 `printenv CODEX_THREAD_ID`），来源标识为 `Codex`。优先显式传 ID，尤其是多线程共享 MCP 进程时。缺省时 Codex MCP 会尝试读取其进程环境变量。
- 将真实 ID 作为 `sourceConversationId` 同时用于 `dsh_status` 和 `dsh_run`。来源由 MCP 自动识别，只有识别不正确时才传 `sourceHost`。不得编造 ID 或用 DSH 的 `sessionId` 代替。无有效来源 ID 时记录返回的 `sessionId`，后续显式续聊。
- 首次、跨天或丢失关联时调用 `dsh_status` 确认连接、工作区和关联会话（可传 `cwd` 一并发现项目级技能）。需要 SSH、数据库、接口排查或特定执行技能时，核对 DSH 已配置的 MCP 与已安装 Skill 清单。离线时提示启动或重启 DSH，缺少必要能力时说明阻塞。

## 2. 派单与续聊

- 先确认关键业务歧义，只查派单必需的入口。写清目标、允许范围、限制、验收方式。传当前项目绝对路径 `cwd` 和简短标题。遵守项目授权边界，未经要求禁止构建、测试、提交、推送或其他越权操作。
- 同一项目的延续任务优先 `dsh_resume(sessionId, message, cwd)`，首次用 `dsh_run(task, cwd, sourceConversationId, title)`。仅在用户明确要求新会话时传 `forceNewSession: true`。需要并行时只使用一个顶层会话，由 DSH 在授权范围内拆分子任务。
- 只读排查每轮显式传 `accessMode: "read-only"`，该模式通过提示约束操作，不提供文件系统隔离。获准改文件时传 `write`。写锁冲突时说明占用会话，等待或经用户授权后取消。
- 默认省略 `agentPreset`、`provider`、`model` 和 `reasoningEffort`，遵循桌面设置和当前会话。仅按用户明确要求覆盖。模型故障由桥接端按配置兜底，检查 `FALLBACK`，不得重复降级或自行换模型。

## 3. 等待与处理阻塞

仅确定一分钟内完成的小任务使用同步等待。长任务传 `wait: false`，记录并告知用户 `SESSION_ID` 和工作区。用返回的路径执行一次 `node "<WAIT_SCRIPT>" "<SESSION_ID>"`，让脚本负责长轮询。

- **Antigravity**：使用 `run_command`（`WaitMsBeforeAsync: 500`、`NotificationTimeoutSeconds: 1200`）。宿主支持完成通知时可结束本轮，收到通知后读取报告。
- **Codex**：使用 `exec_command` 启动脚本。若返回命令进程的 `session_id`，用 `write_stdin` 传空 `chars` 和较长的 `yield_time_ms` 等待同一进程退出。不要混用命令进程 ID 与 DSH 会话 ID，不提前结束回复，不反复启动脚本或短轮询。
- 按输出中的 `STATUS` 判断结果。脚本不可用时用 `dsh_status(sessionId, waitMs=60000)` 长等待。`RUNNING` 或 `TIMEOUT` 表示仍需收取结果，不重新派单。
- `NEED_INPUT` 时从已有上下文答复，需业务决策时询问用户，再原会话续聊。`WAITING_INPUT` 表示 DSH 桌面端有待审批权限弹窗或提问确认，立刻提醒用户到桌面端处理，处理后继续等待结果。`STALLED` 时检查 `PENDING_INPUTS`、`BLOCK_REASON`、子代理和后台任务，说明阻塞及接管位置。仅在用户授权后调用 `dsh_cancel`。

## 4. 验收

`DONE` 后核对汇报和实际变更，必要时抽查关键 diff 或 `FULL_REPORT`，局部修正优先续聊。若只读任务出现 `READ_ONLY_VIOLATION`，必须立即核查并向用户说明越界文件。向用户说明结果、未验证项、告警（含 `VERSION_NOTICE`、`WARNING`）、DSH 会话 ID、标题和工作区。
