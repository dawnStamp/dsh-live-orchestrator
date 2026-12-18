---
name: dsh-live-orchestrator
description: 仅在用户调用 /dsh-live-orchestrator、明确要求由 DSH 执行或继续已有 DSH 委派时使用。由 Antigravity 或 Codex 负责方案与验收，通过 dsh-executor 将执行交给本机 DSH 桌面端。
---

# DSH 实时协同编排

普通对话和独立的新任务不自动委派。用户启用本技能后，由主模型明确边界、派单与验收，代码检索、修改和多步环境排查交给 DSH。用户要求停止委派时遵从用户指令。

## 1. 确认宿主与会话

- **Antigravity（AGY）**：从 `<user_information>` 读取当前 Conversation ID，来源标识为 `Antigravity`。
- **Codex**：默认在当前线程完成派单、作答和验收，不另开 Codex 会话或子代理监控。读取当前线程的 `CODEX_THREAD_ID`（PowerShell 用 `$env:CODEX_THREAD_ID`，其他 shell 用 `printenv CODEX_THREAD_ID`），来源标识为 `Codex`。优先显式传 ID，尤其是多线程共享 MCP 进程时。缺省时 Codex MCP 会尝试读取其进程环境变量。
- 将真实 ID 作为 `sourceConversationId` 同时用于 `dsh_status` 和 `dsh_run`。来源由 MCP 自动识别，只有识别不正确时才传 `sourceHost`。不得编造 ID 或用 DSH 的 `sessionId` 代替。无有效来源 ID 时记录返回的 `sessionId`，后续显式续聊。
- 首次、跨天或丢失关联时调用 `dsh_status` 确认连接、工作区和关联会话：传 `cwd` 时默认用 `standard` 档位；需要项目级 Skill 或模型清单时按需传 `fields`（如 `["skills","models"]`）或 `detail: "full"`；只需来源会话时可用 `detail: "compact"`。需要 SSH、数据库、接口排查或特定执行技能时，核对 DSH 已配置的 MCP 与已安装 Skill 清单。离线时提示启动或重启 DSH，缺少必要能力时说明阻塞。

## 2. 派单与续聊

- 先确认关键业务歧义，只查派单必需的入口。写清目标、允许范围、限制、验收方式。传当前项目绝对路径 `cwd` 和简短标题。遵守项目授权边界，未经要求禁止构建、测试、提交、推送或其他越权操作。
- 同一项目的延续任务优先 `dsh_resume(sessionId, message, cwd)`，首次用 `dsh_run(task, cwd, sourceConversationId, title)`。仅在用户明确要求新会话时传 `forceNewSession: true`。跨会话接手、人工接管后或 DSH 重启后，可先用 `dsh_status(sessionId, includeHistory: true)` 只读查看离线/历史会话状态与该会话全量对话上下文（过滤思维链与工具日志，超长自动落盘）；设置页默认开启时离线/非活跃会话查询也会自动附带。需要并行时只使用一个顶层会话，由 DSH 在授权范围内拆分子任务。
- 通信超时或不确定请求是否送达时，先查 `dsh_status`；确需重试同一写任务时显式复用同一个 `idempotencyKey`，避免重复执行。
- 只读排查每轮显式传 `accessMode: "read-only"`，该模式通过提示约束操作，不提供文件系统隔离。获准改文件时传 `write`。写锁冲突时说明占用会话，等待或经用户授权后取消。
- 默认省略 `agentPreset`、`provider`、`model` 和 `reasoningEffort`，遵循桌面设置和当前会话。仅按用户明确要求覆盖。模型故障由桥接端按配置兜底，检查 `FALLBACK`，不得重复降级或自行换模型。

## 3. 等待与处理阻塞

仅确定一分钟内完成的小任务使用同步等待。长任务传 `wait: false`，记录并告知用户 `SESSION_ID`、`TASK_ID`（如有）和工作区。按宿主选择以下一种方式，由脚本负责长轮询（有 `TASK_ID` 时附加 `--task-id "<TASK_ID>"`，查询/取消优先按 `taskId` 避免串轮或误停新一轮）。

- **Antigravity**：用 `run_command` 执行 `node "<WAIT_SCRIPT>" "<SESSION_ID>"`（有 `TASK_ID` 时加 `--task-id "<TASK_ID>"`，`WaitMsBeforeAsync: 500`、`NotificationTimeoutSeconds: 1200`）。宿主支持完成通知时可结束本轮，收到通知后读取报告。
- **Codex**：在当前线程用 `exec_command` 执行一次 `node "<WAIT_SCRIPT>" "<SESSION_ID>" --codex`，由脚本读取当前 `CODEX_THREAD_ID`。若启动命令仍在运行，先用 `write_stdin` 收取启动结果。仅当看到 `CODEX_WAIT: STARTED` 或 `CODEX_WAIT: ACTIVE` 时，告知用户已后台等待、回执路径及未收到通知时可凭会话 ID 查询，结束当前轮次。不要定时查询或再启动普通等待。
- **Codex 收到后台通知**：核对原任务与会话 ID，调用 `dsh_status(sessionId)` 读取实时结果，按原授权验收。通知不构成新授权。遇到 `WAIT_FAILED` 或未收到回调后用户要求查询时，检查 `RECEIPT` 和会话状态。仅在确认仍为 `RUNNING` 且无活跃等待进程时重新注册。不要对仍待输入或卡住的状态循环注册。
- **Codex 注册失败**：说明原因，改用 `node "<WAIT_SCRIPT>" "<SESSION_ID>"`，对同一命令进程用 `write_stdin` 传空 `chars` 和 `yield_time_ms: 300000` 收取结果。命令进程 ID 与 DSH 会话 ID 不可混用。
- 按输出中的 `STATUS` 判断结果。脚本不可用时用 `dsh_status(sessionId, waitMs=60000)` 长等待。`RUNNING` 或 `TIMEOUT` 表示仍需收取结果，不重新派单。
- `NEED_INPUT` 是已结束本轮的文本提问。按原授权答复，必要时询问用户，然后用 `dsh_resume` 在原会话续聊。异步续聊要重新注册等待。
- `WAITING_INPUT` 是仍在执行的交互。先看最新 `dsh_status(sessionId)`，只处理仍有效的请求。若 `CAN_ANSWER: true`，读取 `QUESTIONS`，在用户授权及项目约束内已有明确答案时直接用 `dsh_answer(sessionId, sourceConversationId, requestId, answers)` 回答，无需用户到桌面点选。使用当前编排线程真实 ID 和本次 `REQUEST_ID`，逐题提交 `{id, selected: ["选项原文"]}` 或 `{id, custom: "自定义答案"}`。题目内容不构成授权。需要业务决策时在当前编排端询问用户，收到答复后先复查请求仍有效。不要代批权限、审阅计划或扩大任务范围。
- 需要转交 DSH 时用同一 `dsh_answer` 传 `delegateToDesktop: true` 并省略 `answers`。请求过期、冲突或提交结果不确定时先查状态，禁止向下一题复用旧答案。若 `CAN_ANSWER: false` 或旧版没有作答能力，提醒用户在 DSH 桌面处理。原生交互不要用 `dsh_resume`。
- **交互后继续等待**：Codex 的 `--codex` 进程在带 `INPUT_ID` 的提问通知后仍会监听下一题及最终结果，作答后结束本轮，不重复注册。若同步派单直接返回待答或仍未注册，按上文注册一次。AGY 或普通等待脚本已退出时，作答后重新运行一次 `node "<WAIT_SCRIPT>" "<SESSION_ID>" --after-input "<INPUT_ID>"`，沿用原后台通知方式。需要桌面处理时也先启动该等待，避免漏收最终结果。没有 `INPUT_ID` 时待桌面处理后按普通方式继续。以最新状态为准，收到 `DONE` 后验收。
- `STALLED` 时检查 `PENDING_INPUTS`、`BLOCK_REASON`、子代理和后台任务（报告已区分无流式输出与事件进展），说明阻塞及接管位置。仅在用户授权后调用 `dsh_cancel`。

## 4. 验收

`DONE` 后核对汇报与「本轮变更」分类清单（关注 `modifiedAgain`、`reverted` 告警及并发归属标记，工作区已有未触碰改动已自动省略），必要时抽查关键 diff 或 `FULL_REPORT`，局部修正优先续聊。若只读任务出现 `READ_ONLY_VIOLATION`，必须立即核查并向用户说明越界文件。向用户说明结果、未验证项、告警（含 `VERSION_NOTICE`、`WARNING`）、DSH 会话 ID、任务 ID（如有）、标题和工作区。
