# 项目级协作与发版规则（`dsh-live-orchestrator`）

本文件适用于在本仓库内工作的全部 AI 代理（Antigravity、DSH、Codex 等）与维护者。

## 1. 升级版本号必须同步更新 `CHANGELOG.md`

- 每次升级版本（`major` / `minor` / `patch`）时，必须在仓库根目录的 `CHANGELOG.md` 顶部补充对应版本的更新日志（包含版本号、日期、新增/变更/修复要点），便于其他开发者与用户快速了解更新内容。
- **`CHANGELOG.md` 标题格式硬性约定**：每个版本段落必须以标准二级标题 `## [X.Y.Z] - YYYY-MM-DD` 开头（例如 `## [1.0.7] - 2026-12-12`，且 `X.Y.Z` 与 `package.json` 完全一致），不可擅自改写为 `## vX.Y.Z` 或其他格式——`.github/workflows/release.yml` 依赖该标题前缀自动截取对应版本内容作为 GitHub Release 正文。
- 版本号同步清单必须全部保持一致（不要残留旧版本号，不要修改 DSH 基线版本如 `0.2.2-rc.5`）：
  - `package.json`、`package-lock.json`
  - `lib/index.js`（`BRIDGE_VERSION`）
  - `mcp-server/server.mjs`（`SERVER_VERSION`）
  - `mcp-server/wait.mjs`（`WAIT_SCRIPT_VERSION` 及头注释）
  - `README.md`、`README.zh.md`（已统一使用固定 `releases/latest/download/dsh-live-orchestrator.tgz` 链接，常规升版无需手工修改下载链接）
  - `CHANGELOG.md`

## 2. 版本号与 Git Tag 同步维护及自动发版契约

- **版本号与 Git Tag（`vX.Y.Z`）严格一一绑定、同步维护**：每次版本变更（`major` / `minor` / `patch`）在修改 `package.json` 等版本清单时，必须把创建并推送对应 `vX.Y.Z` annotated tag 视为同一次发布流程的必要组成部分，绝不遗漏。
- 当用户要求提交并推送新版本到 GitHub 时，**推送主分支后必须同步创建并推送与 `package.json` 版本号严格一致的 annotated tag**（格式 `vX.Y.Z`，例如 `v1.0.5`）：
  ```bash
  git tag -a vX.Y.Z -m "vX.Y.Z：简明中文更新摘要"
  git push origin vX.Y.Z
  ```
- **DSH 插件市场（`dshmarket`）自动更新检测与 Release 更新日志契约**：
  1. 最新 GitHub Release 的 Tag 必须严格匹配标准三段式版本号 `vX.Y.Z`（例如 `v1.0.5`），且与该 Tag 对应提交下 `package.json` 中的 `version`（如 `1.0.5`）完全一致；
  2. 每次发版通过推送该 Tag 自动触发 `.github/workflows/release.yml` 流水线（执行 `typecheck` → `build` → `npm pack`），并**同时上传带版本号的 `dsh-live-orchestrator-X.Y.Z.tgz` 与无版本号固定文件名的 `dsh-live-orchestrator.tgz`** 到 GitHub Releases；
  3. **GitHub Release 正文必须自动同步 `CHANGELOG.md` 对应版本的中文更新日志**：`.github/workflows/release.yml` 会按 `## [X.Y.Z]` 自动截取该版本段落生成 `release-notes.md`，并通过 `gh release create/edit --notes-file` 写入 GitHub Release 正文（仅当未匹配到段落时才回退 `--generate-notes`）。后续维护流水线或升级版本时必须保持该机制完整可用，确保每次发版在 GitHub Releases 与插件市场都能看到完整更新说明；
  4. 满足以上条件后，`dshmarket` 客户端会自动追踪 `releases/latest` 跳转的 Tag 与 `package.json` 版本号，比对后向已安装用户弹出更新提醒，且 `releases/latest/download/dsh-live-orchestrator.tgz` 自动指向最新预构建包，**无需再向 `awesome-dsh-plugin` 提 PR**。
- **禁止**仅推送代码分支而遗漏 tag；**禁止**在仓库根目录本地运行 `npm pack` 留下未跟踪 `.tgz` 产物；**禁止**在已有同名远端 tag 时使用 `--force` 强推。

## 3. 前端构建与开源卫生

- 新增或修改 UI 必须沿用项目现有样式，优先复用已有组件、CSS 类和主题变量，保持布局、间距、字体、配色与交互状态一致。未经用户明确要求，不得自行引入其他视觉风格或另建一套样式。
- 修改 `src/` 下任意客户端源码或样式后，提交前必须运行 `npx tsc --noEmit` 校验通过，并执行 `node build.mjs` 重新生成被 Git 跟踪的 `dist/client.js`。
- 本项目为开源仓库，严禁在源码、默认配置、SKILL 文档或 README 中硬编码个人私有渠道名或私有模型 ID（文档示例仅使用 `<provider>` / `<model>` 占位）。

## 4. 授权边界

- 以上提交、推送与打 tag 发布动作仅在用户明确指令时执行，未经要求不得主动 `git commit`、`git push` 或发版。
