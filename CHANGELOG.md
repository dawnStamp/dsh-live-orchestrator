# 更新日志（Changelog）

本文档记录 `dsh-live-orchestrator` 每个版本的可见变更。版本号遵循语义化版本规范（Semantic Versioning）。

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
