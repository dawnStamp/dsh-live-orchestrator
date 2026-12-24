# 编排功能候选清单

以下事项待评估，未排期。保留 Skill 作为用户选择委派的入口，普通对话不自动派单。保留 MCP 跨客户端通信和 DSH 桌面插件的实时可见、人工接管能力。

## 近期重点

- [ ] **DSH 内部编排（DSH 调用 DSH）**。用户在 DSH 内启用技能后，由主会话的强力模型拆解任务，委派给 DSH 内的快速模型执行，再由主会话验收结果。重点设计父子会话关联、模型选择、同目录写锁防自死锁，以及递归派单熔断机制。
- [x] **无需打开 DSH 桌面端即可执行任务（方案 A 已落地并完成流式保活/审批回传/零 Token 等待/工作区对齐）**。已完成 `sdk-preset` 实机可行性探测与无界面执行架构：新增 `lib/sdk-patch-projector.js`（白名单投影非 UI/非密钥渠道、预设与纯后端第三方插件）、`lib/sdk-stream-heartbeat-plugin.js`（轻量 stderr 流式保活心跳插件，绝不读取正文）、`lib/headless-handoff.js`（单写者租约与桌面官方 `workspace.attachSession` 安全交接队列）、`lib/headless-storage.js`（只读 `workspace.json` 解析与 Node 22 原生多帧 zstd 离线历史恢复）、`mcp-server/sdk-runner.mjs`（零依赖 JSON-RPC 2.0 `sdk-preset` 引擎，含按需 127.0.0.1 只读 `/status` 微端点供 `wait.mjs` 零 Token 等待、权限审批与原生提问经 `dsh_answer` 回传编排端、同会话应急兜底与空闲自动回收）、`mcp-server/bridge-router.mjs`（桌面在线优先、确认离线且启用策略再降级、通信超时绝不跨端重发、保留 `desktop-silent` 备选），以及设置页无界面策略配置与全链路契约测试。以下实机端到端验收项仍可在关闭桌面端后逐项复核：

## 官方 SDK 可行性与验收

2026-12-14 对照 DSH `0.3.0-rc.1` 发布源码与本机配置结构完成静态核对。以下项目仍需实机验证。旧版 DSH 按能力启用 SDK，缺少相应能力时保留桌面执行路径。

- [ ] **对齐模型与预设**。使用同版本运行时、相同的 `DSH_HOME`、用户环境和项目绝对路径。SDK 加载自身 profile 和全局补丁，不自动加载 Desktop 专属补丁。按需映射渠道注册、模型、推理强度和 PTC 预设，验证默认及兜底模型。复用凭据引用，不复制密钥或整份桌面配置，不改全局配置。
- [ ] **核对 MCP 与 Skill**。区分全局、Desktop 专属和插件注册的服务。比较实际连接状态和首轮工具可用性，验证用户级、项目级、预设及插件技能的发现与同名优先级。将审批和提问回传给编排端，无应答时不自动授权。
- [ ] **验证历史可见性**。用 SDK 在已有项目中创建非空的普通根会话，记录 `sessionId`、`cwd`、标题和任务映射。正常退出后打开桌面，检查历史、未分组及目标项目。区分 SDK 的默认标题和插件生成的来源标题。
- [ ] **验证工作区归属**。已经初始化的工作区不会每次启动都按目录重建会话归属。仅对本插件记录的待交接会话，在校验路径和已有归属后通过宿主接口关联，避免重复挂载、恢复已移除的分组或直接改写存储文件。
- [ ] **验证单写者交接**。等任务与子代理收尾，正常关闭 SDK 并释放写锁，再从桌面用同一 ID 续聊并回忆校验词。反向验证桌面释放后 SDK 恢复会话。覆盖中途打开桌面、会话被占用、异常退出和待审批，禁止双写或静默另建会话。记录冷启动耗时和模型、预设是否一致。

参考 [SDK 应用](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/bundle/sdk-app/README.zh.md)、[SDK 预设](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/bundle/sdk-preset/README.zh.md)、[会话控制器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/api/session-controller/README.zh.md)和[工作区注册表](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/workspace/workspace/README.zh.md)。

## 中期功能增强

- [ ] **按任务难度调整汇报详略**。支持简短、标准、详细三档结构化摘要，包含变更文件、验证情况、风险和需复核位置；各档均保留阻塞、错误和告警。
- [ ] **设置页最近任务历史与「用量」页**。优先提供最近任务历史列表，支持一键复制 `sessionId`、`taskId` 与直达落盘报告文件；「用量」页（展示主模型节省估算与 DSH 实际用量，不折算金额）延后按需补齐。
- [ ] **委派后的任务分级与角色预设**。优先复用 DSH Agent Preset，评估检索、开发、审查和排障角色。按任务难度调整拆分、汇报和验收力度，保留用户对模型、推理强度和并行策略的控制。
- [ ] **原生只读权限**。分别核对 Desktop 与 SDK 的权限预设、工具与文件限制。保留提示约束及 Git 变更审计，说明仓库外、忽略文件与外部系统的覆盖边界。宿主无法强制只读时明确告知。
- [ ] **执行预算**。评估工具次数、子代理数、运行时长和输出 Token 上限；区分桥接层可硬性强制执行的中止阈值与提示性预算，明确超限后的回报与接管方式。
## 长期 / 暂缓评估

- [ ] **DSH 宿主能力自检面板**。在状态查询与设置页展示会话恢复、原生只读、内部委派与 SDK 等实际能力，便于版本升级快速排障。
- [ ] **多编排端扩展与 MCP 实时进度推送**。扩展 `host-installer.js` 支持 Claude Code、Cursor 等客户端和通用配置复制。继续优先显式传来源会话 ID。支持 `notifications/progress`、断线重连与按任务收取结果，保留 `wait.mjs` 兼容路径。

## 已完成

- [x] **自动化契约测试（零依赖 `node --test`）并接入 CI**。抽离前端 `ModelPicker` 纯解析逻辑至 `src/shared/model-picker-helpers.js`，新增 8 份零第三方依赖契约测试（`tests/*.test.mjs`，共 40 项，覆盖 `session-manager`、`turn-executor`、`/health` 与 `/capabilities` 鉴权及按需裁剪、报告落盘与 Git 基线审计、`ModelPicker` 徽标/过滤解析、DSH `0.2.2` / `0.2.3` / `0.3.0` / `0.4.0+` 宿主契约兼容、桌面配置安全投影与单写者交接，以及无界面路由、审批回传、流式保活与零 Token `wait.mjs` 等待全链路）；新增 `npm test`、Linux/Windows 双平台 `.github/workflows/ci.yml` 并在 `.github/workflows/release.yml` 打包前加入测试门禁。
- [x] **提取共享任务服务并区分会话与任务，避免重复执行**。新增 `lib/task-service.js` 统一管理 `/run`、`/resume`、`/status`、`/cancel` 的参数解析、写锁、基线挂点、提示词组装、来源映射与报告参数；每轮任务生成独立 `taskId` 并维护内存任务注册表，支持按 `taskId` 查询、长轮询等待（`wait.mjs --task-id`）与精准取消；引入 `idempotencyKey`（含冲突 409 检测与 MCP 自动生成复用）防重试重复执行；兜底模型重试记入同任务 `attempts`；自动复用会话时核对 `sourceHost` 与 `cwdKey` 避免跨端串用，同时保持旧客户端兼容。
- [x] **区分工作区已有修改与本轮变更**。新增 `lib/workspace-baseline.js`，写任务与只读任务派单前均采集 Git 脏文件基线（≤2MB 小文件 SHA1，超限或超数量退化为 size+mtime），收尾归类为 `added` / `modifiedAgain` / `reverted` / `stagingChanged`，基线未触碰文件仅输出数量；`reverted` 独立告警；同目录并发写任务标 `uncertain`，可解析结构化编辑路径时未命中文件标 `possible-external`；有基线时 `diffStat` 仅统计本轮变更文件。
- [x] **读取指定会话全量上下文与离线会话状态**。`GET /status` 在内存未命中时通过 `dshAdapter.resolveAgent` 只读恢复离线历史会话并返回最后一轮状态（标注 `sessionSource: 'restored-offline'`，不再 404）；新增 `extractSessionHistory` 只读提取全部轮次的完整提问与回复（过滤 reasoning 与工具明细，兼容压缩事件），超长复用“超长回复自动存盘”落盘；新增 `includeSessionHistoryDefault`（默认开启）配置与 `dsh_status(sessionId, includeHistory)` 布尔参数，离线/非活跃查询默认附带 `sessionHistory`，运行中轮询或内存 tracker 查询默认不重复附带。
- [x] **【需紧急处理】修复长思维链/流式输出期间误报 `STALLED` 卡死熔断（高影响）**。
  - **问题影响**：在 `reasoningEffort: high` 或单步生成长思考/长代码时，单次 LLM 请求耗时极易超过默认 `defaultStallTimeoutSec = 180s`（3 分钟）。此时 DSH 桌面端实际仍在持续流式输出，但插件会稳定误判为 `STATUS: STALLED`，导致 `wait.mjs` 提前中断等待、编排端误报任务卡死并打断协作流（容易诱发用户误操作取消仍在正常运行的写任务）。
  - **根因定位**：`lib/turn-executor.js`（`refreshTrackerActivity`，L226-L295）每 5 秒轮询活跃度时，**仅监测三类已落盘/离散状态**：主会话事件序号 `agent.session.seq`、子代理树状态/序号、后台命令 Job 输出字节数；**未监听 LLM 流式 chunk / reasoning delta 增量事件**。而在 DSH 中，单步流式推理/生成必须等到整条 `assistant/message` 结束后才会落盘并递增 `session.seq`，流式生成超过 180s 即触发 L341-L353 置 `stalled = true`，`mcp-server/wait.mjs`（L92）收到非 `RUNNING` 后直接退出。
  - **2026-12-16 实机排查实录**：
    - 环境：`bridge v1.0.10` / `mcp v1.0.10` / `DSH 0.3.0-rc.2` / `agentPreset: ptc` / `model: <provider>/<model> (high)` / `defaultStallTimeoutSec: 180`。
    - 会话：`<session-id>`（工作区 `<workspace>`）。
    - 日志路径：`~/.dsh/sessions/<workspace-slug>/<session-id>/session.v4.jsonl.zstd`（说明：DSH v4 会话日志为多帧拼接 zstd，查询时需按 zstd 帧魔数 `28 B5 2F FD` 分帧解压后再逐行解析 JSON 事件的 `seq`/`time`/`type`/`data`）。
    - 时间线证据：
      1. `10:38:03`（`seq=884`）：触发 `step/start`，进入单步深度推理；
      2. `10:41:04`（`ELAPSED: 283.04s`、`TOOL_CALLS: 4`、`IDLE: 181s`）：模型仍在流式输出，`session.seq` 未增 → 触发插件 180s 卡死判定，`wait.mjs` 退出并回报 `STALLED`；`10:41` 立即复查 `dsh_status` 仍报 `STALLED`（`IDLE: 190s`），无 `PENDING_INPUTS`/`BLOCK_REASON`；
      3. `10:42:22`（`seq=885`，单步间隔 **`259.1s`**）：`assistant/message` 落盘，单步 `usage` 为 `inputTokens: 5918, outputTokens: 44870, cacheReadTokens: 341248, totalTokens: 392036`，其中 `reasoning` 思维链长达 **`164,331` 字符** + `tool-call` `1,272` 字符；
      4. `10:42:22` 之后：`session.seq` 恢复推进，插件自动清掉 `stalled`；`10:44` 查询 `dsh_status` 已恢复 `STATUS: RUNNING`（`ELAPSED: 503.75s`、`TOOL_CALLS: 17`），证实 DSH 全程正常执行未曾卡死。
  - **根治方案方向**：
    1. 在 `lib/turn-executor.js` 中接入 DSH 宿主/Agent 的 **LLM 流式输出增量事件**（reasoning/text/tool-call delta 或流式活跃时间戳），旁路监听仅刷新 `tracker.lastActivityAt` 并清除 `stalled`；
    2. **流式心跳更新频率可配置**：流式增量刷新/探测时间戳按间隔节流，**默认跟随卡死阈值对半（180s 时为 90s），手动设置后固定为自定义值**，并纳入协同编排配置项（`config-store.js`、设置页 UI 及能力查询配置展示，支持按需调整）；
    3. 在 `lib/dsh-adapter.js` 中封装流式事件订阅与版本兼容（不支持流式订阅的旧版宿主需安全降级并在状态中提示，避免静默误报）；
    4. 排查 `buildRunningSnapshot` / `wait.mjs`：区分「真卡死（无流式也无事件）」与「长推理活跃中」，并评估是否同步调整 `defaultStallTimeoutSec` 默认值。
  - **实现约束（性能与 0 Token 保障）**：
    - **节流防高频开销**：流式 chunk 每秒可能触发几十次，回调里必须做轻量节流（按配置间隔，默认自动取卡死阈值一半；例如 180s → 90s），**不缓存、不拼接任何 chunk 文本**，确保 CPU 和内存开销几乎为零；
    - **不把流式正文塞进 `dsh_status`**：如需在 `dsh_status` 中展示“长推理活跃中”，**只返回一个布尔标记或最近活跃秒数**，严禁把 reasoning / 流式文本带回给编排端，保证编排端与执行端 **0 额外 Token 成本**。
- [x] **精简工具描述，分离探活与能力查询**。精简 MCP `TOOLS` 描述与 `SKILL.md` 重复说明，降低每轮对话上下文开销；匿名 `/health` 只返回在线状态和基础版本，工作区、会话、模型、MCP、Skill、报告目录及详细配置需鉴权。为 `dsh_status` 增加 `compact`、`standard`、`full` 和按需字段，按 `cwd` 过滤，未请求的目录不扫描，未请求的模型不加载，保留 `includeSkills` 兼容性。
- [x] **拆分 `lib/index.js`**。按会话管理、执行与兜底、报告、HTTP 路由及独立 DSH 宿主适配层（`lib/dsh-adapter.js`）逐步拆分，保持现有协议兼容，为后续内部编排与用量统计铺路。
- [x] **`dsh_status` 透传 DSH 已安装 Skill 清单**。仿照已配置 MCP 清单透传机制，在 `dsh_status` 中按需返回 DSH 本机已挂载技能的名称与一句话简介（如 `app-deploy`、`addTableFields` 等），使编排端无需自行安装执行类技能也能准确识别并指挥 DSH 调用。
