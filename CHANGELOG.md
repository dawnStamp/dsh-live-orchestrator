# 更新日志（Changelog）

本文档记录 `dsh-live-orchestrator` 每个版本的可见变更。版本号遵循语义化版本规范（Semantic Versioning）。

## [1.0.13] - 2026-12-24

### 修复
- **适配 DSH `0.4.0-alpha.1` 移除 `Workspace.path` 的破坏性变更并保持向下兼容**：新增 `readWorkspaceDirectories` / `toWorkspaceSummary` 优先经 `ctx.workspaceRegistry.environments`（`mainDirectory` / `get().resources`）读取工作区主目录与多目录列表，在无 `environments` 的 `0.2.2 ~ 0.3.x` 宿主自动回退 `ws.path`；同步更新 `resolveWorkspaceForCwd`（主目录优先、附加目录兜底）、`listWorkspaces`、`filterWorkspacesByCwd`、`turn-executor`、`task-service`、`mcp-server/server.mjs` 与 `mcp-server/shared.mjs`，修复 `dsh_status` 工作区路径显示为 `undefined` 及按 `cwd` 过滤匹配 0 条的问题。

### 新增
- **补齐内置 `chat`（聊天模式）预设**：`lib/dsh-adapter.js` 与设置页 `BUILTIN_PRESETS` 补充第 5 个内置模式 `chat` 并校准顺序为 `standard` / `chat` / `ptc` / `minimal` / `cordis`；设置页宿主返回实时预设列表时仅按实时列表渲染，避免旧版 DSH 出现宿主不存在的选项。
- **支持新版 `ctx.mcpManager` MCP 发现**：`discoverConfiguredMcpServers()` 补充读取 `ctx.mcpManager.list()`（仅非敏感元信息，自动跳过 `configured === false` 与 `disabled` 条目），并兼容 `manager+runtime` / `config+manager+runtime` 来源合并；`dsh_status` 同步展示 `, 已激活` 状态。
- **CUA 工具归因防范**：在 `OPAQUE_TARGET_TOOL_NAMES` 中新增 `cua_run_code`，避免 CUA 操作触发的文件修改被误归因。

### 文档
- 更新 `README.md` 与 `README.zh.md` 的 DSH 版本兼容表，增加「工作区目录」列，补录 `0.3.0-rc.1 ~ rc.5` 与 `0.4.0-alpha.1` 适配说明。

## [1.0.12] - 2026-12-18

### 新增
- **任务级管理与防重复执行（`taskId` / `idempotencyKey`）**：新增共享任务服务 `lib/task-service.js`，每轮派发与续聊生成独立 `taskId` 并维护内存任务注册表（上限 200 条），同一会话的新一轮不再覆盖旧任务结果；`dsh_status`、`dsh_cancel`、`wait.mjs --task-id` 与 `codex-notify.mjs` 支持按任务维度查询、等待与精准取消（旧任务已结束时不误停新一轮）。新增 `idempotencyKey`（30 分钟 TTL，冲突返回 `409`，命中返回原任务并标 `DEDUPLICATED: true`），MCP 端缺省自动生成并在端口发现重发时复用；应急兜底重试计入同一任务的 `attempts`（>1 时输出 `ATTEMPTS:`）。
- **写任务与只读任务统一基线审计，区分工作区已有修改与本轮变更**：新增 `lib/workspace-baseline.js`，派单前对 Git 脏文件采集内容指纹（≤2MB 用 SHA1，超限或超出 500 文件退化为 `size+mtime`），收尾归类为 `added` / `modifiedAgain` / `reverted` / `stagingChanged`，基线未触碰的已有改动仅显示数量不再混入本轮变更；`reverted` 独立输出 `WARNING`；同目录并发写任务标 `uncertain`，可解析结构化编辑路径且未调用不可知工具时未命中文件标 `possible-external`；有基线时 `diffStat` 仅统计本轮变更文件。
- **离线会话状态恢复与只读全量上下文**：`GET /status` 内存未命中时通过 `resolveAgent` 自动从本地只读恢复历史会话并返回最后一轮状态（标注 `SESSION_SOURCE: restored-offline`，不再 404）；新增 `extractSessionHistory` 只读提取全部轮次的完整提问与回复（过滤 reasoning 与工具明细，兼容压缩事件），超长复用“超长回复自动存盘”落盘并在文本报告标出 `HISTORY_REPORT`；新增 `includeSessionHistoryDefault`（默认开启）配置项，全链路接入 `lib/config-store.js`、能力查询与设置页「超时与报告落盘」；`GET /status` 与 `dsh_status` 支持 `includeHistory` 布尔参数，离线/非活跃会话默认附带 `sessionHistory`，运行中轮询与内存 tracker 查询默认不重复附带。

### 变更
- **抽取共享任务服务**：`lib/http-routes.js` 仅保留 HTTP 解析与响应分发，将参数解析、权限模式、写锁、基线采集、提示词组装、来源映射与 tracker 启动收口到 `lib/task-service.js`；自动复用来源会话时同步核对 `sourceHost` 与 `cwdKey`，防止跨编排端串用，同时保持旧客户端完全兼容。
- **修正离线/在线状态查询工具计数范围**：`findLastTurnStartSeq` 定位最后一轮起始序号，避免旧会话历史轮次工具调用混入最后一轮统计。
- 同步更新 `skill/dsh-live-orchestrator/SKILL.md`、`mcp-server/README.md` 与 `TODO.md`。

## [1.0.11] - 2026-12-17

### 修复
- **修复长思维链/流式输出期间误报 `STALLED`**：桥接层接入 DSH 进程内 `agent/assistant-stream` 流式事件，采用插件级单监听并按 `streamHeartbeatSec` 节流刷新 tracker 活跃时间戳；覆盖主会话与子代理，不读取/缓存任何流式文本，回调开销接近零。`buildRunningSnapshot` 新增轻量流式状态字段，`wait.mjs`/`dsh_status` 的 `RUNNING` 报告显示流式活跃提示，`STALLED` 报告明确区分无流式输出与事件进展。
- **新增流式保活配置 `streamHeartbeatSec`**：默认 `null` 自动跟随卡死熔断阈值对半计算（180s → 90s），手动设置 `1~1800` 秒后固定为自定义值、不再随卡死阈值联动，`0` 为手动关闭；设置页「超时与报告落盘」新增纯滑块「流式输出保活」（5~450 秒，支持禁用开关），保存后热生效。
- **拆分匿名探活与鉴权能力查询**：无 `Authorization` 头的 `GET /health` 仅返回在线状态、基础版本与 `authRequired: true`，不执行任何目录扫描、模型加载或 tracker 刷新；携带无效 Bearer token 访问 `/health` 或 `/capabilities` 统一返回 `401 Unauthorized`。

### 变更
- **新增 `GET /capabilities`（需有效 Bearer token）**：支持 `detail=compact|standard|full`、`fields=...`、`cwd`、`sourceConversationId`、`includeSkills` 查询参数；默认 `standard` 不扫描 Skill、不加载模型列表，`cwd` 可按目录过滤工作区/关联会话/写锁，报告目录与落盘配置仅在 `full` 或请求 `reports` 段时返回。携带有效 token 的 `GET /health` 兼容复用同一响应。
- **精简 MCP 工具描述与 `dsh_status` 输出**：`TOOLS` 描述压缩约 50%，`dsh_status` 新增 `detail` 与 `fields` 参数，默认按需查询并仅在请求模型时加载模型目录；支持旧版 Bridge 无 `/capabilities` 时回退 `/health`/`/models`。同步更新 `SKILL.md` 与 README 文档。
- 补齐 `dsh_status` 的 `detail` 三档含义与 `dsh_answer.delegateToDesktop` 参数契约说明；`dsh_status` 输出按配置展示 `流式保活心跳: 90s（跟随卡死阈值对半）` / `30s（自定义）` / `关闭`。

## [1.0.10] - 2026-12-15

### 修复
- 修复「协同编排」设置页选择默认执行模型或应急兜底模型时插件白屏的问题：适配 DSH 0.3.0-rc.2 起模型目录徽标由字符串变为 `{ text, tone }` 对象（`text` 可为多语言映射）的结构，渲染前统一解析为纯文本，并继续兼容旧版字符串徽标。

## [1.0.9] - 2026-12-14

### 变更
- Codex 长任务派单和续聊改用 `wait.mjs --codex` 独立等待。脚本注册成功后 Codex 可结束本轮，减少反复检查后台进程产生的模型 Token 消耗。Antigravity 和普通等待方式保持兼容。
- DSH 完成、失败、取消、阻塞、需要输入或连续查询失败时，将通知投递到原 Codex 线程。桌面端使用内置 CLI 或 PATH 中的 CLI 时均直接消费队列，避免主动恢复线程产生的告警。非桌面场景保留 `queue --resume`，注册失败时可回退到普通等待。

### 修复
- 修复 Codex 与 Antigravity 遇到普通原生提问只能提示用户去桌面作答的问题。新增 `dsh_answer`，支持按请求 ID 提交选项或自定义答案，并保留文本 `NEED_INPUT` 续聊。权限审批、计划审阅和计时请求仍交给桌面。
- 修复提问通知后遗漏最终结果的问题。Codex 后台进程按交互 ID 去重并持续监听，Antigravity 支持 `--after-input` 续等。Codex 回执补充退出码及截断的警告摘要。
- 续聊说明独立成行，避免按行提取 `SESSION_ID` 时将说明文字传给等待脚本。

## [1.0.8] - 2026-12-13

### 新增
- **`dsh_status` 透传 DSH 已安装 Skill 清单**：仿照已配置 MCP 清单透传机制，桥接层 `GET /health` 与设置页状态接口新增 `skills` 字段，MCP 端 `dsh_status` 新增可选参数 `cwd`（探测项目级技能）与 `includeSkills`（默认 `true`，传 `false` 可精简跳过）。优先读取 DSH 原生 `skills` 服务（含默认预设 scope 视角），并在旧版宿主无该服务时自动回退扫描 `~/.dsh/skills`、`~/.agents/skills` 及工作区级 `.dsh/skills`、`.agents/skills`，仅透出技能名称、来源与裁剪后的单行一句话简介（内置 `bundled` 技能折叠展示），让编排端无需重复安装执行类技能即可准确指挥 DSH 调用。

### 变更
- **拆分 `lib/index.js` 为模块化架构**：将原 3700+ 行单文件按职责拆分为独立 DSH 宿主适配层（`lib/dsh-adapter.js`）、会话与写锁管理（`lib/session-manager.js`）、报告落盘与 Git 审计（`lib/report-store.js`）、轮次追踪与应急兜底（`lib/turn-executor.js`）及 loopback HTTP 路由（`lib/http-routes.js`），`lib/index.js` 收敛为薄入口装配层，全程保持零第三方依赖与现有接口协议完全兼容。
- 同步补充 `src/shared/types.ts` 中 `UiState.skills` 类型定义，并更新 `skill/dsh-live-orchestrator/SKILL.md` 说明在 `dsh_status` 中核对 DSH 已安装技能清单。

## [1.0.7] - 2026-12-12

### 新增
- **待审批 / 提问弹窗快速唤醒**：新增可热生效配置项 `pendingInputNotifySec`（默认 `10s`，设置页支持开关与 `5 秒 ~ 2 分钟` 逐秒滑块调节，关闭即沿用卡死阈值）。检测到 DSH 桌面端持续挂起权限审批或 `ask_user` 提问弹窗达到阈值时，无需等待 180s 卡死超时，立即返回 `WAITING_INPUT` 并透出 `PENDING_INPUTS` / `BLOCK_REASON`，第一时间提醒用户前往桌面端处理。
- **`read-only` 模式结项硬审计**：只读任务启动前自动记录轻量 Git 工作区文件状态基线，结算时对比增删改；一旦发现只读模式越界写入，报告顶部显式输出 `READ_ONLY_VIOLATION` 与变更文件清单（存在并发写任务时标明需核对归属）。
- **设置页交互与超长落盘优化**：编排端下拉框默认优先选中已接入或已检测到目录的客户端，并在卡片底部展示一行接入概览；「同步等待上限（1 ~ 30 分钟）」「待审批快速唤醒（5 秒 ~ 2 分钟）」「卡死熔断保护（1 ~ 15 分钟）」升级为带进度填充的细轨滑块；「内联摘要上限」升级为「超长回复自动存盘」档位下拉（4千 / 8千推荐 / 1.2万 / 1.6万），落盘首尾预览长度默认随所选上限等比例缩放（如 1.2万 档自动回传头 4,500 + 尾 5,000 共 9,500 字符）。
- **GitHub Release 自动同步中文更新日志**：发版流水线自动从 `CHANGELOG.md` 提取对应版本说明写入 Release 正文，缺失时再回退自动生成。

### 变更
- 抽离 `mcp-server/shared.mjs`，统一 `server.mjs` 与 `wait.mjs` 的桥接端口发现、令牌读取、兜底标注与报告格式化逻辑。
- `dsh_status` 新增待审批快速唤醒阈值与来源会话 ID 来源展示；同步等待超时告警按当前编排端（Codex / Antigravity / 通用）分别给出对应配置文件指引。

### 修复
- 解除 DSH 宿主冗余服务硬依赖：设置页路由仅按需注入 `webServer`（0.2.2 鉴权回退改为安全按需读 `connection`），移除顶层未使用的 `sessions` 注入；模型目录按需注入收敛为仅依赖 `modelController` 并加兜底读取，避免因无关服务变更拖垮目录与应急兜底。
- 收紧 `lib/ui-routes.js` 新版鉴权边界判定（`peer != null`），避免极端空值误判。
- 修复 `lib/host-installer.js` 重写 Codex `config.toml` 时覆盖用户自定义环境变量、以及无法识别带引号表头（如 `[mcp_servers."dsh-executor"]`）导致重复写入的问题。
- Codex 未显式传 `sourceConversationId` 而回退读取 MCP 进程环境变量 `CODEX_THREAD_ID` 时，显式输出 `SOURCE_CONV_WARNING` 提醒，避免多线程共享 MCP 进程时静默串台。

## [1.0.6] - 2026-12-12

### 变更
- 最低支持版本保持 DSH `0.2.2-rc.2`，不设版本上限。仅在低于最低要求时提示，`dsh_status` 保留实机基线供诊断。
- 编排端接入改用下拉框，一次只展示所选客户端的状态、配置路径和操作。各客户端可同时接入。
- 移除设置页的「默认来源标识」，新会话标题与 MCP 状态按发起调用的编排端自动显示来源。
- Antigravity 与 Codex 共用一份按需启用的编排技能，分别说明来源会话 ID 的获取和长任务结果回收方式。
- `dsh_status` 与 `dsh_run` 优先使用显式来源会话 ID。Codex 未传值时尝试读取 MCP 进程的 `CODEX_THREAD_ID`。

### 修复
- 自动创建工作区时按需获取宿主服务，服务不可用时仍可按项目目录派单。
- 适配 DSH 0.2.3 和 0.3.0-rc.1 的设置页路由鉴权，保留 0.2.2 的请求校验。首次加载失败时显示错误并提供重试按钮。
- 兼容 0.2.3-alpha.4 起迁移的模型目录接口，修复设置页、MCP 模型列表、配置校验与应急兜底无法读取模型目录的问题。
- 实时桥按最终访问模式补齐只读提示，覆盖设置页默认只读、续聊继承只读与兜底重试，并避免重复追加已有提示。

## [1.0.5] - 2026-12-10

### 修复
- 修复设置页「保存设置」按钮在无任何修改时常亮、保存后也不会变灰禁用的 Bug：将 `dirty` 判定从依赖属性顺序的 `JSON.stringify` 替换为与键序无关的逐键浅比较 `isSameConfig()`，并同步对齐 `fromForm()` 字段顺序。
- 将设置页保存成功与错误提示横幅移入吸顶页头（`.lb-header`）内，避免位于页底被多屏内容遮挡，点击顶部保存或底部维护操作均可即时看到反馈。

## [1.0.4] - 2026-12-10

### 新增
- **设置页合一模型选择器（`ModelPicker`）**：将「默认执行模型」与「应急兜底模型」原先共 6 行的渠道/模型/推理强度下拉框收敛为 2 行单触发器，采用仿 DSH 原生两级下钻弹窗（主入口「模型 / 推理等级」→ 按渠道分组列表 → 推理档位）。
- **模型列表顶部实时搜索**：支持按模型名、模型 ID 与供应商名过滤，输入时自动收起重置项并支持键盘上下选择与回车确认。
- **动态推理档位与后端能力审计**：推理等级按模型目录 `reasoning.efforts` 动态渲染，不再写死全量档位；后端审计同步检查已保存的思考等级是否被当前模型支持。

### 变更
- `fallbackReasoningEffort` 校验放开为可空枚举（默认仍为 `high`），选中不支持思考等级的模型时自动保存 `null`，消除运行期 `UNSUPPORTED_REASONING_EFFORT` 静默回退问题；`dsh_status` 兼容无档位兜底模型的展示。
- 统一设置页与浮层视觉语言：改为系统无衬线字体栈、实心浮层底色（消除背景分隔线透出）、左缘齐平与右侧 SVG 勾选、紧凑 32px 单行高度、精简供应商分组名与 5px 细滚动条。
- 新增项目级规则 `AGENTS.md`，明确版本更新同步维护 `CHANGELOG.md` 及推送 `vX.Y.Z` tag 触发 GitHub Release 打包流程。

### 修复
- 修复模型列表供应商分组标题在 flex 容器下因 `overflow: hidden` 被压缩成 1~2px 残影的问题。
- 修复模型列表渲染冗长英文 `description` 的问题（改为仅作悬浮提示）。
- 修复「推理等级」视图中键盘回车选择「跟随模型默认」时误清空整个模型配置的 Bug。

## [1.0.3] - 2026-12-09

### 新增
- **可配置应急兜底模型**：新增 `fallbackEnabled`、`fallbackProvider`、`fallbackModel`、`fallbackReasoningEffort` 四项独立配置（默认 `provider/model` 为 `null`，未配置时不降级）及设置页独立分区。
- **结构化错误分类自动降级**：基于 DSH `LlmFailure`（`code`/`status` 优先，文案正则兜底）识别限流、额度、鉴权、服务过载、网络超时与模型不可用等失败，在同一会话内切到兜底模型续写重试最多 1 次，绝不新建会话；用户取消、上下文超长、内容安全拒绝、工具失败明确不降级。
- `dsh_run`、`dsh_resume`、`wait.mjs` 与 `dsh_status` 贯通 `FALLBACK:` 标注与应急兜底配置展示。
- `SKILL.md` 新增两条执行铁律：并行任务只用单个 DSH 会话内部拉子代理；模型限流/额度类错误严格遵循设置页兜底配置，禁止主模型自行挑模型或新开会话。

## [1.0.2] - 2026-12-07

### 修复与优化
- 升级心跳追踪：联合监控父会话、整棵子代理树（含多级后代）及运行中后台 Job 的输出字节进展，消除并行子代理或长耗时命令期间的 `STALLED` 误报。
- 接入 `typertGateway` 待审批 / 提问弹窗阻塞检测，触发 `STALLED` 时精准透出阻塞原因与具体会话，并在结算阶段联动等待后台子代理收尾。
- 放宽默认卡死熔断阈值 `defaultStallTimeoutSec` 至 `180s`，并修复 `findConvSessions` 兜底扫描兼容 `ctx.agents.list()`。

## [1.0.1] - 2026-12-07

### 修复
- 修复 Antigravity 技能目录在 Windows / macOS 下的注册兼容性：改用无 BOM UTF-8 读写 `~/.gemini/config/skills.json` 直接注册包内 `skill/` 目录，避免子级软链被扫描跳过，并支持卸载清理。

## [1.0.0] - 2026-12-07

### 新增
- 初始化 `dsh-live-orchestrator` 开源仓库：支持 DSH 桌面端本地桥接服务、标准 MCP 工具集（`dsh_status`、`dsh_run`、`dsh_resume`、`dsh_cancel`）、非阻塞等待脚本 `wait.mjs`、DSH 设置页配置界面及 GitHub Actions 自动打包发布流水线。
