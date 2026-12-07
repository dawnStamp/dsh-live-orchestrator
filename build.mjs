// Client 使用 DSH 的模块表并共享宿主 React，避免多份 React 破坏 Hooks；样式按占位符内联进产物。
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL(".", import.meta.url)));
const css = await readFile("src/client/bridge.css", "utf8");
await mkdir("dist", { recursive: true });
await build({
  entryPoints: ["src/client/index.tsx"],
  outfile: "dist/client.js",
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2022",
  external: ["react", "react-dom"],
  define: { __BRIDGE_CSS__: JSON.stringify(css) },
  banner: {
    js: 'window.__ModuleLoader__.load({id:"dsh-live-orchestrator",factory(require){var exports={};var module={exports};',
  },
  footer: { js: "return module.exports;}});" },
});
