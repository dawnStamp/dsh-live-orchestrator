# 项目级协作与发版规则（`dsh-live-orchestrator`）

本文件适用于在本仓库内工作的全部 AI 代理（Antigravity、DSH、Codex 等）与维护者。

## 1. 升级版本号必须同步更新 `CHANGELOG.md`

- 每次升级版本（`major` / `minor` / `patch`）时，必须在仓库根目录的 `CHANGELOG.md` 顶部补充对应版本的更新日志（包含版本号、日期、新增/变更/修复要点），便于其他开发者与用户快速了解更新内容。
- 版本号同步清单必须全部保持一致（不要残留旧版本号，不要修改 DSH 基线版本如 `0.2.2-rc.5`）：
  - `package.json`、`package-lock.json`
  - `lib/index.js`（`BRIDGE_VERSION`）
  - `mcp-server/server.mjs`（`SERVER_VERSION`）
  - `mcp-server/wait.mjs`（`WAIT_SCRIPT_VERSION` 及头注释）
  - `README.md`、`README.zh.md`（GitHub Release `.tgz` 下载链接）
  - `CHANGELOG.md`

## 2. 推送新版本号必须同步打 Tag 触发 GitHub 打包发布

- 当用户要求提交并推送新版本到 GitHub 时，**推送主分支后必须同步创建并推送与 `package.json` 版本号严格一致的 annotated tag**（格式 `vX.Y.Z`，例如 `v1.0.4`）：
  ```bash
  git tag -a vX.Y.Z -m "vX.Y.Z：简明中文更新摘要"
  git push origin vX.Y.Z
  ```
- 推送 `v*` tag 会自动触发 `.github/workflows/release.yml` 流水线（执行 `typecheck` → `build` → `npm pack` → 上传 `dsh-live-orchestrator-X.Y.Z.tgz` 到 GitHub Releases），确保每个发布版本在 GitHub 上都有对应的预构建安装包。
- **禁止**仅推送代码分支而遗漏 tag；**禁止**在仓库根目录本地运行 `npm pack` 留下未跟踪 `.tgz` 产物；**禁止**在已有同名远端 tag 时使用 `--force` 强推。

## 3. 前端构建与开源卫生

- 修改 `src/` 下任意客户端源码或样式后，提交前必须运行 `npx tsc --noEmit` 校验通过，并执行 `node build.mjs` 重新生成被 Git 跟踪的 `dist/client.js`。
- 本项目为开源仓库，严禁在源码、默认配置、SKILL 文档或 README 中硬编码个人私有渠道名或私有模型 ID（文档示例仅使用 `<provider>` / `<model>` 占位）。

## 4. 授权边界

- 以上提交、推送与打 tag 发布动作仅在用户明确指令时执行，未经要求不得主动 `git commit`、`git push` 或发版。
