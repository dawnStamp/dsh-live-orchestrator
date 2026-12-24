<h1 align="center">dsh-live-orchestrator</h1>

<p align="center">
  将 <strong>Antigravity</strong>、<strong>Codex</strong> 或任意标准 <code>stdio</code> MCP 客户端变成 <a href="https://github.com/deepseek-ai/deepseek-harness"><strong>DeepSeek Harness (DSH)</strong></a> 桌面端的实时编排大脑 ——<br />
  内置工作区自动归属、同会话原地续写、目录写锁与只读并发、后台静默等待与设置页热生效控制面板。
</p>

<p align="center">
  <a href="README.md">English</a> &nbsp;·&nbsp;
  <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://nodejs.org/"><img src="assets/badges/node.svg" height="20" alt="Node.js >= 22" /></a>
  <img src="assets/badges/dsh.svg" height="20" alt="DSH >= 0.2.2-rc.2" />
  <img src="assets/badges/mcp.svg" height="20" alt="MCP stdio" />
  <a href="LICENSE"><img src="assets/badges/license.svg" height="20" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="#快速上手">快速上手</a> &nbsp;·&nbsp;
  <a href="#核心能力">核心能力</a> &nbsp;·&nbsp;
  <a href="#架构总览">架构总览</a> &nbsp;·&nbsp;
  <a href="#实战工作流">实战工作流</a> &nbsp;·&nbsp;
  <a href="#参考手册">参考手册</a> &nbsp;·&nbsp;
  <a href="#常见问题">常见问题</a> &nbsp;·&nbsp;
  <a href="CHANGELOG.md">更新日志</a>
</p>

---

> **一句话总结**：让 Antigravity、Codex 等外部主模型当「编排大脑」，把写代码、搜仓库、查环境等重活实时外包给本机 DeepSeek Harness（DSH）桌面端执行——精准归属项目工作区、实时可见、随时人工接管续写。

## 快速上手

最低支持 DSH `0.2.2-rc.2`，不设版本上限。插件按宿主提供的接口选择适配方式。下表记录已核对的历史版本，`dsh_status` 显示的实机基线仅供诊断。后续版本若变更接口，仍可能需要更新插件。

| DSH 版本 | 设置页鉴权 | 模型目录 | 工作区目录 |
| --- | --- | --- | --- |
| `0.2.2-rc.2` 至 `rc.5` | `connection.requestRejection` | `sessionController.modelCatalog` | `workspace.path` |
| `0.2.3-alpha.1` 至 `alpha.3` | 宿主认证并校验所有者身份 | `sessionController.modelCatalog` | `workspace.path` |
| `0.2.3-alpha.4`、`0.3.0-alpha.1`、`0.3.0-rc.1` 至 `rc.5` | 宿主认证并校验所有者身份 | `modelController.catalog` | `workspace.path` |
| `0.4.0-alpha.1` | 宿主认证并校验所有者身份 | `modelController.catalog` | `workspaceRegistry.environments`（旧版自动回退 `workspace.path`） |

### 1. 安装插件到 DeepSeek Harness

在 **DSH 插件市场（`dsh-market`）** 中搜索 **`dsh-live-orchestrator`** 点击安装，或执行命令行：

```bash
# 从 GitHub Releases 预构建包安装（兼容 Desktop 与 Web profile）
dsh plugin --profile desktop add https://github.com/dawnStamp/dsh-live-orchestrator/releases/latest/download/dsh-live-orchestrator.tgz
# 若使用 DSH Web 端：
dsh plugin --profile web add https://github.com/dawnStamp/dsh-live-orchestrator/releases/latest/download/dsh-live-orchestrator.tgz

# 或直接从 GitHub 源码仓库安装
dsh plugin --profile desktop add github:dawnStamp/dsh-live-orchestrator
```

重启一次 DSH 桌面端即可生效——插件内嵌的 [`cordis.patch.yml`](cordis.patch.yml) 会自动完成挂载，无需手动编辑 profile 配置。

### 2. 一键接入编排端

打开 DSH 桌面端 **「设置 → 协同编排」**：

1. 在 **「编排端一键接入」** 下拉框选择 **Antigravity** 或 **Codex**，点击 **「一键接入」** 写入 MCP 配置并安装编排技能。切换选项只改变当前管理对象，可分别接入多个客户端。会话标题自动使用发起任务的编排端名称。
2. 重启对应的 Antigravity / Codex 客户端并**新开一个会话**。
3. 在新会话中让主模型调用 `dsh_status`，看到 `DSH 桌面端实时桥状态: 在线` 及工作区信息即可开始使用；需要模型或 Skill 清单时按需传 `detail: "full"` 或 `fields`。

也可以在已安装的插件目录（或本地源码目录）中通过命令行一键完成接入：

```bash
node "<path-to-installed-plugin>/bin/cli.mjs" install all          # 一键接入 Antigravity 与 Codex
node "<path-to-installed-plugin>/bin/cli.mjs" install antigravity  # 仅接入 Antigravity
node "<path-to-installed-plugin>/bin/cli.mjs" install codex        # 仅接入 Codex
```

<details>
<summary>备选：源码开发构建与自定义 MCP 客户端接入</summary>

**本地源码开发构建：**

```bash
git clone https://github.com/dawnStamp/dsh-live-orchestrator.git dsh-live-orchestrator
cd dsh-live-orchestrator
npm install
npm run build
dsh plugin --profile desktop add link:/path/to/dsh-live-orchestrator
```

**其他标准 `stdio` MCP 客户端：**

设置页「编排端一键接入」底部会展示本机 `mcp-server/server.mjs` 的绝对路径，按如下模板注册到客户端 MCP 配置即可（端口通过 `$DSH_HOME/.live-bridge-runtime.json` 自动发现，无需写死，兼容 DSH Desktop 与 Web 双端；可通过 `DSH_ORCHESTRATOR_HOST` 区分会话标题来源标识）：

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

## 核心能力

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>原生工作区归属与实时接管</strong><br />
      直接调用 DSH 原生 <code>sessionController</code> 与 <code>workspaceRegistry</code>。任务派发后立即出现在 DSH 桌面端对应项目工作区顶部，主模型额度不足或需人工干预时可随时切到 DSH 无缝续写。
    </td>
    <td width="50%" valign="top">
      <strong>同会话原地续写与双向溯源</strong><br />
      传入 <code>sourceConversationId</code> 后自动将标题规范化为 <code>&lt;任务标题&gt; &lt;来源标识&gt;:&lt;会话ID&gt;</code>，并在同目录下自动复用最近空闲 DSH 会话保留上下文，避免多轮重复读库。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>目录写锁与只读并发</strong><br />
      <code>write</code> 模式按工作区目录强制互斥写锁（冲突返回 HTTP 409 并提示占用会话），防止多任务改写冲突；只读排查任务传入 <code>accessMode: "read-only"</code> 即可同目录并发执行。
    </td>
    <td width="50%" valign="top">
      <strong>后台等待（<code>wait.mjs</code>）</strong><br />
      长任务使用 <code>wait: false</code> 派发后立即拿到 <code>sessionId</code> 与 <code>WAIT_SCRIPT</code> 路径。脚本在本地按 30 秒分段长轮询，编排端收取报告即可，无需反复查询任务状态。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>卡死熔断与超长报告落盘</strong><br />
      持续监控会话活跃度（含可配置心跳的 LLM 流式输出），超出阈值且无流式输出与新事件推进时返回 <code>STATUS: STALLED</code> 提示排查而不强杀 DSH 会话；超长报告自动落盘至 <code>$DSH_HOME/live-bridge-reports/</code> 并回传首尾预览与路径。
    </td>
    <td width="50%" valign="top">
      <strong>设置页热生效与本机安全鉴权</strong><br />
      在 DSH「设置 → 协同编排」可视配置默认模型、推理强度、Agent 预设、复用策略、超时与报告目录，保存即热生效。强制仅绑定 <code>127.0.0.1</code> 并校验随机令牌，运行时零第三方依赖。
    </td>
  </tr>
</table>

---

## 架构总览

```text
[外部编排端（Antigravity / Codex / 任意 stdio MCP 客户端）]
        │  标准本地 stdio MCP（dsh-executor）
        ▼
[mcp-server/server.mjs]（零依赖 Node.js ESM）
        │  HTTP 127.0.0.1:24810（Bearer 本机随机令牌鉴权）
        ▼
[lib/index.js]（DSH 桌面端内嵌 Cordis 插件）
        ├── workspaceRegistry.resolveByPath(cwd)  → 匹配并归入对应 DSH 工作区
        ├── sessionController.create / prompt     → 实时创建并推流到 DSH 侧边栏
        ├── agent.model.select(...)               → 支持按次切换模型而不改桌面默认
        └── webServer + connection                → DSH 设置页同源接口 /api/dsh-live-bridge/*
```

### 包结构说明

| 路径 | 职责 |
| --- | --- |
| [`lib/`](lib/index.js) · [`src/`](src/client/SettingsSection.tsx) | DSH 本机实时桥服务、宿主一键接入模块与设置页热生效控制面板 |
| [`mcp-server/`](mcp-server/README.md) | 零依赖 Node.js `stdio` MCP Server（`server.mjs`）与后台静默等待脚本（`wait.mjs`） |
| [`skill/dsh-live-orchestrator/`](skill/dsh-live-orchestrator/SKILL.md) | 四阶段编排技能（边界确认 → 派单 → `NEED_INPUT` 续聊 → 审 Diff 收口） |
| [`bin/cli.mjs`](bin/cli.mjs) | 命令行入口（支持 `status` / `install` / `uninstall` / `mcp`） |
| [`cordis.patch.yml`](cordis.patch.yml) | DSH 自动挂载声明，随包安装即刻启用 |

---

## 实战工作流

按需调用 `/dsh-live-orchestrator` 启用委派。Antigravity 使用上下文中的 Conversation ID。Codex 优先显式传入当前线程的 `CODEX_THREAD_ID`，省略时 `dsh_run` 和 `dsh_status` 尝试读取 Codex MCP 进程中的同名变量。共享进程应始终显式传值。无法取得有效 ID 时，新派单标记为 `unknown`，不自动复用会话。

### 1. 多轮编码外包与原地续聊

由主模型把控方案与验收边界，具体多文件编写与后续微调交由同一 DSH 会话原地续写：

```jsonc
// 第 1 轮 — dsh_run：携带项目 cwd 与 sourceConversationId 派发任务
{
  "task": "为登录表单补充字段校验逻辑，并汇总变更文件清单。",
  "cwd": "/path/to/your-project",
  "sourceConversationId": "<conversation-id>",
  "title": "补充登录表单校验"
}

// 第 2 轮 — dsh_resume：回答 NEED_INPUT 疑问或按 Diff 意见定点修正
{
  "sessionId": "<session-id>",
  "message": "HTTP 422 响应体需要一并返回字段级错误码。"
}
```

### 2. 同目录并发只读审计

实时桥按最终访问模式附加只读提示。续聊省略 `accessMode` 时优先继承仍在跟踪的上一轮模式，否则使用设置页默认值。只读提示不提供文件系统隔离，建议每轮只读任务都显式指定模式。

仅做代码梳理、安全审查或环境只读排查时，使用 `read-only` 模式并发执行且不占写锁：

> **并行执行建议**：确需并行时，**只用一个 DSH 会话**，由该会话在内部拉起子代理并行（在 `run_code` 内用 `Promise.all` 调 `subagent`）；除用户明确要求外，不要按接口/模块拆成多个顶层 DSH 会话。

```jsonc
{
  "task": "排查 src/auth 下令牌刷新的边界条件，禁止修改任何文件。",
  "cwd": "/path/to/your-project",
  "accessMode": "read-only",
  "wait": true
}
```

### 3. 长任务非阻塞派发与结果回收

Antigravity 可使用后台完成通知。Codex 在当前轮次等待同一脚本进程并读取输出，避免提前结束回复。

针对多文件重构等耗时任务，避免 MCP 同步调用超时或轮询消耗主模型额度：

```jsonc
// 1. 传 wait: false 立即拿回 SESSION_ID 与 WAIT_SCRIPT 路径
{
  "task": "按新错误码规范重构各模块的服务层异常处理。",
  "cwd": "/path/to/your-project",
  "wait": false
}
```

```bash
# 2. 在后台运行返回的 WAIT_SCRIPT，任务结算或卡死时自动输出汇报并退出
node "<WAIT_SCRIPT>" "<sessionId>"
```

**Codex（1.0.9）** 在派单线程中改用 `node "<WAIT_SCRIPT>" "<sessionId>" --codex`。看到 `CODEX_WAIT: STARTED` 或 `ACTIVE` 即可结束本轮。独立进程在本地等待，任务结束或需要处理时将通知入队。桌面端使用内置 CLI 或 PATH 中的 CLI 时，都由桌面端消费队列并开启新一轮。非桌面场景沿用 `queue --resume`。未收到通知时可查看启动时输出的 `RECEIPT` 文件并用 `dsh_status(sessionId)` 取回结果。注册失败时沿用普通等待。

---

## 参考手册

### 5 个 MCP 工具一览

| 工具名 | 必填参数 | 可选参数 | 说明 |
| --- | --- | --- | --- |
| `dsh_status` | *无* | `sessionId`, `sourceConversationId`, `cwd`, `includeSkills`, `detail`, `fields`, `waitMs` | 不传 `sessionId` 时按需查询桥接能力（默认 `standard`，不扫描 Skill、不加载模型；`detail` 可选 `compact`/`standard`/`full`，`fields` 可按段选择，`cwd` 可过滤工作区/关联会话/写锁）；传 `sessionId` 时查询任务实时进度或结果（`waitMs` 支持 `0–60000` 长轮询）。 |
| `dsh_run` | `task`, `cwd` | `sourceConversationId`, `sourceHost`, `title`, `forceNewSession`, `accessMode`, `agentPreset`, `provider`, `model`, `reasoningEffort`, `wait`, `stallTimeoutSec`, `inlineSummaryLimit`, `autoCreateWorkspace`, `enforceProtocol`, `timeoutMs` | 派发编码或只读排查任务到 DSH，自动归入匹配工作区，并默认复用同 `sourceConversationId + cwd` 下最近的空闲会话（传 `forceNewSession: true` 强开新会话）。 |
| `dsh_resume` | `sessionId`, `message` | `cwd`, `accessMode`, `provider`, `model`, `reasoningEffort`, `wait`, `stallTimeoutSec`, `inlineSummaryLimit`, `timeoutMs` | 沿用已有 DSH `sessionId` 原地续聊，用于多轮继续处理、回答 `NEED_INPUT` 疑问或按 Diff 微调。 |
| `dsh_answer` | `sessionId`, `sourceConversationId`, `requestId` | `answers`, `delegateToDesktop` | 回答当前普通原生提问，或转交 DSH 桌面。 |
| `dsh_cancel` | `sessionId` | *无* | 取消 DSH 桌面端中运行中的指定会话轮次并释放目录写锁。 |

**桥接端点**：匿名 `GET /health` 仅返回在线状态与基础版本；携带有效 Bearer token 的 `GET /capabilities`（以及带 token 的 `GET /health`）支持 `detail`、`fields`、`cwd`、`sourceConversationId`、`includeSkills` 按需返回能力信息。

### 后台等待脚本（`mcp-server/wait.mjs`）

```bash
node "<path-to-package>/mcp-server/wait.mjs" "<sessionId>" [maxMinutes]
```

出现 `WAITING_INPUT` 且 `CAN_ANSWER: true` 时，使用 `dsh_answer` 回答 `QUESTIONS`。Codex 后台进程会继续监听。Antigravity 可用 `node "<WAIT_SCRIPT>" "<sessionId>" --after-input "<INPUT_ID>"` 等待新问题或最终结果。权限审批、计划审阅和计时请求由 DSH 桌面处理。文本 `NEED_INPUT` 仍使用 `dsh_resume`。详见 [原生提问说明](mcp-server/README.md#原生提问)。

以 `GET /status?waitMs=30000` 长轮询等待任务进入 `DONE`、`WAITING_INPUT`、`NEED_INPUT`、`STALLED` 或 `ERROR`（最长等待 `maxMinutes`，默认 `30`、上限 `180`）。退出码：`0` 任务已结算或达到脚本等待上限（不会中止 DSH 会话），`1` 执行出错或无法连接桥接服务，`2` 参数缺失。

<details>
<summary><strong>设置页配置项（<code>live-bridge-config.json</code>）与环境变量</strong></summary>

#### 配置生效优先级

`单次 MCP 显式传参` > `设置页持久化配置（$DSH_HOME/live-bridge-config.json）` > `cordis.patch.yml` > `内置默认值`

**应急兜底模型**：`fallbackEnabled` / `fallbackProvider` / `fallbackModel` / `fallbackReasoningEffort` 与 `defaultProvider` / `defaultModel` / `defaultReasoningEffort` 是两类**相互独立**的配置——后者仍是新建会话的默认模型，前者**只在**调用因额度/用量/余额不足或 `429` 限流失败时生效。触发后桥接端会在**同一会话内**自动降级（绝不新建会话），用兜底模型**最多重试 1 次**，并在返回报告中附加 `FALLBACK:` 标注，便于编排端识别本次为降级执行。

`fallbackProvider` 与 `fallbackModel` 默认值均为 `null`（未配置），**未配置时不会自动降级**，需在 DSH 设置页「协同编排 → 应急兜底模型」或配置文件 `$DSH_HOME/live-bridge-config.json` 里自行填写，且所选渠道与模型**必须存在于本机 DSH 模型目录中**——不在目录中时桥接端会放弃重试，并在返回中标注 `FALLBACK: 跳过兜底重试` 及具体原因。

> 以下仅为填写**示例**，请替换为你本机 DSH 模型目录中的实际模型：
>
> ```json
> { "fallbackEnabled": true, "fallbackProvider": "<provider>", "fallbackModel": "<model>", "fallbackReasoningEffort": "high" }
> ```

**设置页选择器（v1.0.4 起）**：设置页把「默认模型渠道 + 模型 + 推理强度」与「兜底渠道 + 模型 + 推理强度」各合并为**一个选择器**——单触发器（一个按钮/输入框）打开弹窗后在弹窗内两级下钻：先选模型，再选该模型实际支持的思考等级。可选等级来自 DSH 实时模型目录的 `reasoning.efforts`，**不再写死档位**，切换模型后档位选项随之变化；所选模型若不支持思考等级，则保存 `null`，表示跟随该模型默认档位。

**哪些错误会触发 / 不会触发兜底**

| 分类 (category) | 含义 (label) | 是否触发降级 |
| --- | --- | --- |
| `rate_limit` | 限流（429 / too many requests） | 触发 |
| `quota` | 额度不足（402 / insufficient_quota / 余额不足 / 欠费） | 触发 |
| `auth` | 凭证或鉴权失效（401 / 403 / invalid api key / 密钥过期） | 触发 |
| `overloaded` | 服务过载（500/502/503/504/529 / overloaded / 模型繁忙） | 触发 |
| `network` | 网络与上游异常（ECONNRESET / ETIMEDOUT / ENOTFOUND / socket hang up / fetch failed） | 触发 |
| `model_unavailable` | 模型不可用（model not found / 已下线 / 渠道不可用） | 触发 |
| `cancelled` | 用户取消 | 不触发 |
| `context_overflow` | 上下文超长（context length exceeded） | 不触发 |
| `content_refused` | 内容安全拒绝 | 不触发 |
| `tool_failure` | 工具执行失败 | 不触发 |
| `unknown` | 未分类错误（含空响应 / 流中断 / 任务自身业务错误） | 不触发 |

判定以 DSH 结构化错误字段（`turn/end` 的 `reason.error.code` / `status`）优先，文案正则仅作兜底；无论哪一类，最多只重试 1 次、只在同一会话内、绝不新建会话。

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `defaultProvider` / `defaultModel` | `null` | 新建外包会话默认模型渠道与模型 ID（`null` 跟随 DSH 桌面端默认） |
| `defaultReasoningEffort` | `null` | 默认推理强度（`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`） |
| `defaultAgentPreset` | `standard` | 默认 Agent 预设 |
| `autoReuseSession` | `true` | 同一来源会话在同目录下是否自动复用最近空闲会话 |
| `reuseMaxIdleMinutes` | `0` | 会话自动复用的空闲有效期（分钟，`0` 表示不限） |
| `autoCreateWorkspace` | `false` | `cwd` 未匹配到 DSH 工作区时是否自动创建 |
| `defaultTimeoutSec` | `600` | 同步等待超时上限（`30–3600` 秒） |
| `defaultStallTimeoutSec` | `180` | 主会话、LLM 流式输出、子代理树及活跃后台任务均无新进展时的卡死判定阈值（`0–3600` 秒，`0` 为关闭） |
| `streamHeartbeatSec` | `null` | LLM 流式输出保活心跳节流秒数；`null` 自动跟随卡死阈值对半（`180s` → `90s`），手动设置（`1–1800`）后不再联动，`0` 为手动关闭；设置页滑块范围 `5–450` 秒 |
| `inlineSummaryLimit` | `8000` | 内联摘要最大字符数（`1000–200000`），超出自动落盘 |
| `defaultAccessMode` | `write` | `write`（同目录独占写锁）或 `read-only`（同目录并发只读） |
| `reportDir` | `""` | 自定义超长报告保存目录（留空使用 `$DSH_HOME/live-bridge-reports`） |
| `reportFileNameTemplate` | `{sessionId}-{timestamp}.md` | 报告文件名模板（支持 `{sessionId}`、`{timestamp}`、`{date}`、`{title}`） |
| `reportGroupByWorkspace` | `true` | 是否按工作区名称分子目录存放报告 |
| `maxReportFiles` | `100` | 报告目录最多保留文件数（`10–2000`） |
| `maxConvMapEntries` | `200` | 会话复用映射最多保留条数（`20–2000`） |
| `fallbackEnabled` | `true` | 应急兜底开关：遇可降级的模型错误（限流/额度/鉴权/过载/网络/模型不可用）时自动降级重试一次 |
| `fallbackProvider` | `null` | 兜底模型渠道 ID（仅应急降级时使用；`null` 表示未配置、不会降级，须从本机 DSH 模型目录中选择） |
| `fallbackModel` | `null` | 兜底模型 ID（仅应急降级时使用；`null` 表示未配置、不会降级，须存在于本机 DSH 模型目录中） |
| `fallbackReasoningEffort` | `high` | 兜底重试使用的推理强度；可为 `null`，表示跟随目标模型默认档位（用于不支持思考等级的兜底模型） |

#### 环境变量

- `DSH_LIVE_BRIDGE_URL` — 可选显式覆盖实时桥地址（留空时自动读取 `$DSH_HOME/.live-bridge-runtime.json` 发现实际监听端口，冲突时自动漂移空闲端口，默认回退 `http://127.0.0.1:24810`）。
- `DSH_HOME` — 覆盖 DSH 配置根目录（默认 `~/.dsh`），同时影响令牌、配置与默认报告目录。
- `DSH_ORCHESTRATOR_HOST` — 会话标题中的来源标识覆盖（优先级低于 `dsh_run.sourceHost`）。
- `DSH_EXECUTOR_HOST_TIMEOUT_MS` — 声明宿主外层超时天花板（默认 `620000`），用于触发 `TIMEOUT_WARNING` 提醒。

</details>

---

## 常见问题

| 现象 | 排查与处理 |
| --- | --- |
| 报错「无法连接到本机 DSH 桌面端实时桥 (`127.0.0.1:24810`)」 | 确认 DSH 桌面端已启动且已启用 `dsh-live-orchestrator` 插件，再用 `dsh_status` 验活。 |
| 点击「一键接入」后编排端仍看不到 `dsh-executor` 工具 | 重启对应的 Antigravity / Codex 客户端并**新开一个会话**即可加载新 MCP 与技能。 |
| DSH 设置页看不到「协同编排」 | 确认安装插件后已重启一次 DSH 桌面端。 |
| 「协同编排」打开后一直加载，或模型目录提示 `modelCatalog is not a function` | 更新插件至 1.0.6 并重启 DSH。插件保留 0.2.2 的鉴权和目录接口，同时支持 0.2.3 起的宿主鉴权与 0.2.3-alpha.4 起的新模型目录。若提示无权访问，请用宿主所有者身份打开设置。 |
| 会话进入 DSH「未分组」 | 确认传入的 `cwd` 已在 DSH 添加工作区，或在设置页开启「自动创建工作区」。 |
| 长任务提示宿主超时 | 在设置页调大同步等待上限后重新点一次「一键接入」同步超时配置，或改用 `wait: false` + `wait.mjs`。 |
| 命令行手动验证 MCP Server | 执行 `echo '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' \| node <path-to-package>/mcp-server/server.mjs`。 |

---

## License

基于 [MIT License](LICENSE) 开源。
