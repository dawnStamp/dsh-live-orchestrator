# 项目规则（`dsh-live-orchestrator`）

## 1. 版本与发版

- **版本同步清单**（升 `major`/`minor`/`patch` 时全量同步，勿留旧版本，勿改 DSH 基线版本如 `0.2.2-rc.5`）：
  - `package.json`、`package-lock.json`
  - `lib/index.js`（`BRIDGE_VERSION`）
  - `mcp-server/server.mjs`（`SERVER_VERSION`）
  - `mcp-server/wait.mjs`（`WAIT_SCRIPT_VERSION` 及头注释）
  - `CHANGELOG.md`（顶部追加新增/变更/修复要点；`README.md`/`README.zh.md` 已用固定 `releases/latest` 链接，常规升版无需改）
- **CHANGELOG 格式**：版本标题必须为 `## [X.Y.Z] - YYYY-MM-DD`（`X.Y.Z` 同 `package.json`，禁写 `## vX.Y.Z` 等变体），供 CI 截取 Release 正文。
- **Tag 绑定**：用户要求提交推送新版本时，推主分支后须同步创建并推送对应 annotated tag：先 `git tag -a vX.Y.Z -m "vX.Y.Z：简明中文更新摘要"`，再 `git push origin vX.Y.Z`。
- **CI 契约**（维护 `.github/workflows/release.yml` 时保持完整，使 `dshmarket` 自动检测更新，无需向 `awesome-dsh-plugin` 提 PR）：
  - 推 `vX.Y.Z`（须与该提交 `package.json` 一致）触发 `typecheck` → `build` → `npm pack`，同时上传 `dsh-live-orchestrator-X.Y.Z.tgz` 与固定名 `dsh-live-orchestrator.tgz`；
  - 按 `## [X.Y.Z]` 截取 `CHANGELOG.md` 写入 Release 正文（未匹配再回退 `--generate-notes`）。
- **禁止**：只推分支漏推 tag；本地根目录 `npm pack` 遗留未跟踪 `.tgz`；同名远端 tag `--force` 强推。

## 2. 前端构建与开源卫生

- **UI 复用**：新增/修改 UI 沿用现有样式，优先复用已有组件、CSS 类与主题变量；未经明确要求不引入新风格或另建样式。
- **构建校验**：修改 `src/` 下任意源码或样式后，提交前须通过 `npx tsc --noEmit` 并运行 `node build.mjs` 更新 `dist/client.js`。
- **开源卫生**：严禁在源码、默认配置、SKILL 或 README 硬编码私有渠道名或私有模型 ID（示例仅用 `<provider>` / `<model>`）。

## 3. 授权边界

- `git commit`、`git push`、打 tag 发版仅在用户明确要求时执行，不主动触发。
