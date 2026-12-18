# 项目规则（`dsh-live-orchestrator`）

- **UI 复用**：改 UI 沿用现有样式，优先复用已有组件、CSS 类与主题变量，未经要求不另建样式。
- **构建校验**：修改 `src/` 下任意源码或样式后，提交前须通过 `npx tsc --noEmit` 并运行 `node build.mjs` 更新 `dist/client.js`。
- **开源卫生**：严禁在源码、默认配置、SKILL 或 README 硬编码私有渠道名或私有模型 ID（示例仅用 `<provider>` / `<model>`）。
- **版本与发版**：涉及升版、更新 `CHANGELOG.md`、打 tag 发版或修改 `.github/workflows/release.yml` 前，先阅读 [RELEASE.md](RELEASE.md) 并按其执行。
