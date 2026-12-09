---
name: dsh-live-orchestrator
description: 当用户希望由当前 Antigravity 主模型担任编排大脑、把实际的代码搜索/编写/重构/批量修改以及重型环境排查（如 SSH/数据库/接口联调）外包给本机 DSH 桌面端执行模型（默认模型以 `dsh_status` 显示的 DSH 当前默认模型为准，也可按需切换 DSH 内其他已配模型）时使用。采用“可续聊持久父子模式”，同一 Antigravity 会话优先原地续写同一 DSH 会话保留上下文，并在 DSH 桌面端对应工作区实时可见、随时可接管。
---

# DSH 实时协同编排技能（Stateful Lead-Worker）

本技能用于将 **Antigravity 当前主模型（编排大脑）** 与 **本机 DSH 桌面端（执行手脚）** 通过标准本地 MCP `dsh-executor` 串联起来，实现：
* **节省主模型额度**：主模型只做极简边界确认、派单与最终 Diff/结论验收；大量读文件、改代码、修小报错、环境排查与工具调用全部在 DSH 桌面端完成；
* **实时可见 & 随时接管**：每次派发都会在 DSH 桌面端对应项目工作区顶部实时出现会话，主模型额度不足时可直接切去 DSH 无缝续写；
* **同会话原地续写防丢上下文**：同一任务跨轮次继续处理、答疑或微调时，默认沿用同一 DSH `sessionId` 原地续写，完整保留前序代码与排查记忆。

---

## 核心触发边界与执行铁律（必读）

1. **带了 `/dsh-live-orchestrator` 即代表必须交给 DSH 执行**：只要用户显式触发本技能（含首轮、同会话「继续处理」、跨天续做），主模型**必须**将实际执行派发给 DSH，**严禁以“先自己全面排查再看要不要派 DSH”为借口，把大量查日志、查库、调接口或读改代码全部由主模型自己包办完**。
2. **重型环境排查同样必须外包 DSH**：不只是写代码/改代码——凡涉及 SSH 查服务器日志、数据库多表查询、接口联调、跨文件根因定位，先看 `dsh_status` 返回的「DSH 已配置 MCP 服务」清单，只要 DSH 具备对应 MCP（或属本地文件/命令排查），一律直接通过 `dsh_resume` 或 `dsh_run(..., accessMode: "read-only")` 委派给 DSH 执行。
3. **同一会话继续处理优先原地续写，禁止无故新开会话**：
   * 同一 Antigravity 会话内，只要是同一项目的延续轮次（如“继续处理”“接着排查”“补修一下”“把代码提交并推送”），**优先调用 `dsh_resume(sessionId, ...)` 沿用前序 DSH 会话续写**以保留完整上下文；
   * 若上下文丢失了前序 `sessionId`（如被压缩或上轮超时），先调用 `dsh_status(sourceConversationId="<当前会话ID>")` 查回已关联的历史 DSH `sessionId` 再续写；
   * 即使调 `dsh_run`（带上 `sourceConversationId` 与 `cwd`），桥接端默认也会自动原地复用同目录最近的空闲关联会话；**仅当用户明确要求“新开一个 DSH 会话 / 不要沿用旧上下文”时，才传 `forceNewSession: true`**。
4. **并行只用一个 DSH 会话，内部再拉子代理**：需要并行排查/处理多个方向时，**只开或续写【一个】DSH 会话**，并在任务单里要求该会话在会话内自己拉起 N 个子代理并行（各自限定范围、显式传 `provider`/`model`，由父会话汇总）。除用户明确要求外，**禁止传 `forceNewSession`，禁止按接口/模块拆成多个顶层 DSH 会话**。已实测：单个 DSH 会话可在 `run_code` 内用 `Promise.all` 调用 `subagent` 并行拉起多个子代理。
5. **当前模型无法继续时按配置兜底，禁止自作主张换模型**：遇到 429、rate_limit、额度/余额不足、鉴权失败、服务过载等【当前模型无法继续执行】的错误时，以 DSH 桌面端设置页配置的「应急兜底模型」为准（可先用 `dsh_status` 查看是否已配置）。桥接端已自动兜底时（返回里带 `FALLBACK:` 标注）以桥接端结果为准，不要重复触发；若桥接端返回“跳过兜底”或兜底后仍失败，如实告知用户并请用户决定，禁止主模型自行挑选模型、禁止新开会话。仅当 `dsh_status` 显示已配置兜底、而桥接端版本较旧没有自动兜底时，才手动对同一个会话 `dsh_resume`，传 `dsh_status` 显示的兜底 provider / model / reasoningEffort 重试一次。

---

## 前置检查

1. 首次使用、跨天续聊或不确定 DSH 桌面端状态/已配 MCP/历史关联会话时，先调用 `dsh_status(sourceConversationId="<当前会话ID>")`。
2. 若返回“无法连接”，提示用户先启动或重启 DSH 桌面端（使 `dsh-live-bridge` 插件生效），不要擅自降级为破坏工作区归属的方式或由主模型硬扛全部执行。
3. 跨天续聊若发现 `dsh_status` 显示 `bridge/mcp` 版本高于本会话初次读取时的版本，顺手核对最新工具参数定义，避免沿用旧 Schema。

---

## 标准 4 阶段工作流

### 阶段 1：最小化探索 + 先锁清需求（主模型主导）
* 主模型**严禁地毯式读文件或包办多步环境排查**；最多只看 1~2 个关键入口或整理用户已给的线索（服务器/数据库/接口/目标路径），足够定出任务单边界后立刻派给 DSH。
* 如果用户需求存在关键业务歧义、边界不清或方案分叉，**先直接向用户确认**，确认后再派单。

### 阶段 2：派发结构化任务单（优先 `dsh_resume` 续写，首次用 `dsh_run`）
调用 `dsh_run` / `dsh_resume` 时必须做到：
* **有前序关联 `sessionId` 优先 `dsh_resume`**；首次派发或需新任务时调 `dsh_run`（未传 `forceNewSession: true` 时桥接端也会在同 `sourceConversationId + cwd` 下自动复用最近空闲会话防丢上下文）；
* **`cwd` 必传当前工作区绝对路径**（例如 `/path/to/your-project` 或 `D:\projects\my-app`），以便 DSH 实时归入对应工作区并作为写锁与同会话复用作用域；
* **`sourceConversationId` 强烈建议必传当前 Antigravity 会话 ID**（见 `<user_information>` 中的 `Conversation ID`），`title` 建议传简短中文标题（如 `修复登录校验逻辑`）；插件会自动规范化为 **`<任务标题> <来源标识>:<会话ID>`**（标题在前，DSH 侧边栏能直接看到任务名；来源标识默认 `Antigravity`，可用 `sourceHost` 或 `DSH_ORCHESTRATOR_HOST` 覆盖），并持久化映射；兼容历史 `<来源标识>:<会话ID> <标题>` 旧格式，老会话漏传时会兼容降级为 `<任务标题> Antigravity:unknown` 并附带告警，不会中断；
* **按需区分 `accessMode`（同目录并发写锁）**：
  * 涉及修改文件的任务保持默认 `accessMode: "write"`（同目录强互斥写锁，防双写互踩；不同目录天然允许并发）；
  * 仅做代码检索、日志排查、查库分析、审计不改文件的任务传 `accessMode: "read-only"`，允许同目录并发执行且自动附加只读约束；
* **新建会话的 Preset 默认是 `standard`**，仅当用户指定时传 `agentPreset`。**严禁在用户未明确要求时私自传 `reasoningEffort` 修改思考等级，默认必须留空以完全遵循 DSH 自身配置**；仅当用户明确指定某档位时才传 `reasoningEffort`（常见值包括 `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`，以目标模型目录为准）。桥接配置 `defaultReasoningEffort` 非空时可作为覆盖默认值，否则新会话继承桌面端默认，自动复用和显式续聊保留当前设置。
* **模型默认留空**，新建时沿用桌面端默认模型（见 `dsh_status`），续聊时沿用会话当前模型。需要换模型时才传 `provider` / `model`（先用 `dsh_status` 查准确 ID）。未指定推理强度且桥接配置也未指定时，切换模型路由使用目标模型的默认档位。
* **卡死熔断与超长输出自动落盘**：
  * 默认连续 `180s` 整棵会话树（含子代理与运行中后台任务）均无新事件推进且仍在运行时返回 `STATUS: STALLED` 提前唤醒（不强杀 DSH 会话；若检测到桌面端待审批或提问弹窗会在 `PENDING_INPUTS` / `BLOCK_REASON` 中标明），可按次传 `stallTimeoutSec` 调整或传 `0` 关闭；
  * 默认 `<= 8000` 字符直接返回完整摘要，超限时完整原文自动落盘至 `~/.dsh/live-bridge-reports/` 并回传首尾关键结论与 `FULL_REPORT` 路径（按需再 `read_file` 精读）；
* **长任务采用“非阻塞 + 后台自动唤醒”模式（0 轮询额度消耗且防丢 `sessionId`）**：
  * 仅确定 **1 分钟内**能结束的极小任务可用默认 `wait: true` 同步取结果；
  * 任何多文件开发/重构或多步环境排查任务（预计 > 1 分钟），**一律走非阻塞避免同步超时丢失 `sessionId`**：
    1. 先调 `dsh_run(..., wait: false)` 或 `dsh_resume(..., wait: false)` 立即拿到 `sessionId` 与返回的 `WAIT_SCRIPT` 路径（`STATUS: RUNNING`）；
    2. 紧接着用 `run_command`（`WaitMsBeforeAsync: 500` 立即转入后台，`NotificationTimeoutSeconds: 1200` 避免短超时中途拍醒消耗额度；卡死已由 `STALLED` 兜底）运行该等待脚本（即仓库 `mcp-server/wait.mjs`）：
       `node "<WAIT_SCRIPT>" "<sessionId>"`
    3. 简短告知用户任务已派发/续写至 DSH 对应工作区及 `sessionId`，然后**立刻结束本轮回复进入休眠等待**——**禁止主模型自己反复循环调 `dsh_status` 轮询浪费额度**；
    4. 等 DSH 执行完成或触发 `STALLED`，`wait.mjs` 自动打印结果退出并由 Antigravity 宿主自动拍醒主模型，主模型直接进入阶段 3/4 处理；期间若用户主动问进度或要求取消，才按需调用 `dsh_status(sessionId)` 或 `dsh_cancel(sessionId)`；
* **`task` 按下面结构写清，不留模糊假设**：
  1. **任务目标**：要解决什么问题 / 实现什么功能；
  2. **涉及范围**：明确文件路径、类名/方法名（禁止改动范围外文件）；
  3. **实现约束**：代码风格、注释规范等项目要求；
  4. **禁止越权操作**：除非用户明确要求，禁止 DSH 擅自执行构建/打包/测试、`git commit`、`git push` 等带副作用的操作。

### 阶段 3：遇歧义回流、卡顿处理与同会话续聊（`dsh_resume`）
* 若 `dsh_run` / `dsh_status` / `wait.mjs` 返回 **`STATUS: NEED_INPUT`**：
  * 问题能直接从当前主对话上下文回答的 → 立刻调用 `dsh_resume(sessionId, 补充说明)` 喂回给同一个 DSH 会话继续执行（长续聊同样可传 `wait: false`）；
  * 涉及业务拍板、主模型也拿不准的 → 先把问题整理出来问用户，拿到答复后再调 `dsh_resume(sessionId, 用户确认结果)` 接着做。
* 若返回 **`STATUS: STALLED`**：表示会话及全部子代理/后台任务已超过空闲阈值均无新事件推进，桥接端**未强杀会话**；优先查看返回的 `PENDING_INPUTS` / `BLOCK_REASON` / `ACTIVE_SUBAGENTS` / `ACTIVE_JOBS` 并告知用户前往 DSH 桌面端对应工作区检查（附 `sessionId`、标题与具体阻塞原因），解除阻塞后可重跑 `wait.mjs` 继续等待，或按用户指令调 `dsh_cancel(sessionId)` 中止并释放同目录写锁。
* 若返回 **`STATUS: RUNNING`** 或 **`STATUS: TIMEOUT`**：该 `sessionId` 仍在 DSH 桌面端运行，后续继续调 `dsh_status(sessionId, waitMs=15000)` 或 `wait.mjs` 收取结果，或告知用户直接在 DSH 桌面端对应工作区观看/接管。
* 若遇到**同目录写锁冲突（HTTP 409）**：向用户说明当前持有写锁的 `sessionId` 与状态，选择等待其完成、对只读任务改传 `accessMode: "read-only"`，或在用户确认后 `dsh_cancel` 旧会话。
* 若返回包含 **`VERSION_NOTICE`** 或 **`WARNING`**：务必在汇报中如实转告用户（提示 DSH 已升级到高于已验证基线的新版本，或事件摘要提取异常需核查）。

### 阶段 4：审查真实变更与定点收口
* 当执行器返回 **`STATUS: DONE`** 后：
  * 核对返回的汇报摘要与 `git diff --stat`（若触发超长落盘含 `FULL_REPORT` 路径且首尾预览不足以验收，再按需 `read_file` 局部查看）；对核心改动可按需用 `read_file` 或 `git diff` 抽检关键代码行；
  * 若发现局部瑕疵或漏改，**优先调用 `dsh_resume(sessionId, 具体修正指令)`** 让同一个 DSH 会话原地修完，不要把整份代码拉回主模型重写；
  * 最终向用户汇报时，**务必附带本次的 DSH `sessionId`、标题与所属 DSH 工作区名称**，方便用户随时去 DSH 桌面端复盘或无缝接管续写。
