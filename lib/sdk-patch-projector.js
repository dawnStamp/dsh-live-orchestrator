/**
 * DSH Desktop -> SDK 配置安全投影层（零外部依赖）
 *
 * 作用：官方 `sdk-preset` profile 仅加载自身与全局 `$DSH_HOME/cordis.patch.yml`，
 * 不自动读取 Desktop 专属 `profiles/desktop/cordis.patch.yml`。
 * 本模块以白名单方式按需提取非 UI、非密钥的渠道适配器、MCP、子代理模型路由与权限预设，
 * 合成临时 `--patch` overlay 文件供 SDK 进程叠加启动：
 * - 仅复用凭据引用（credential ID），绝不读取或复制 `.credentials.yaml` 中的真实密钥；
 * - 绝不改写全局或 Desktop 原配置文件；
 * - 自动过滤全部桌面 UI 插件与 `disabled: true` 条目。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DSH_HOME_PATH } from './dsh-home.js';

/** 内置无界面流式保活插件的默认 file:// 入口地址 */
const DEFAULT_STREAM_HEARTBEAT_PLUGIN_URL = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'sdk-stream-heartbeat-plugin.js'),
).href;

/** 允许从 Desktop patch 投影到 SDK 的插件名称白名单规则（严格排除全部 UI 插件） */
const PROJECTABLE_NAME_PATTERNS = [
  /^@deepseek-ai\/dsh-llm-/u,
  /^@deepseek-ai\/dsh-mcp-(?:manager|client)$/u,
  /^@deepseek-ai\/dsh-tool-subagent\/model-selection-settings$/u,
  /^@deepseek-ai\/dsh-permission-presets$/u,
  /^@deepseek-ai\/dsh-auxiliary-model$/u,
  /^@deepseek-ai\/dsh-web(?:-|$)/u,
];

/** 即使没有 name 字段，按固定 id 也允许投影的补丁覆写项（例如 mcp-manager / web 搜索提供方 / subagent 路由覆写） */
const PROJECTABLE_IDS = new Set([
  'mcp-manager',
  'subagent-model-selection-settings',
  'permission-presets',
  'web',
]);

/** 明确不向无界面 SDK 投影的第三方插件名（本桥接插件自身及常见 UI 插件） */
const EXCLUDED_THIRD_PARTY_PLUGINS = new Set(['dsh-live-orchestrator']);

/** 去掉行内未加引号的 YAML 注释 */
function stripInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

function unquoteScalar(raw) {
  const s = String(raw || '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * 将 DSH `cordis.patch.yml` 拆分为顶层列表项块（保留原始缩进与多行 YAML 内容）。
 * 同时支持单行 JSON 风格的 YAML 项（`- {id: ..., name: ...}`）。
 * @returns {Array<{id: string|null, name: string|null, disabled: boolean, raw: string}>}
 */
export function splitCordisPatchBlocks(rawYaml) {
  if (typeof rawYaml !== 'string' || !rawYaml.trim()) return [];
  const lines = rawYaml.replace(/^\uFEFF/u, '').split(/\r?\n/);
  const blocks = [];
  let currentLines = null;

  const flush = () => {
    if (!currentLines || currentLines.length === 0) return;
    const raw = currentLines.join('\n').trimEnd();
    if (!raw.trim()) {
      currentLines = null;
      return;
    }
    blocks.push(inspectPatchBlock(raw));
    currentLines = null;
  };

  for (const line of lines) {
    // 顶层列表项以列 0 的 `- ` 开头
    if (/^-\s+/u.test(line)) {
      flush();
      currentLines = [line];
      continue;
    }
    if (currentLines) {
      // 跳过文件尾空行以外的注释/子行都归入当前块；顶层非缩进注释不挂入前一块
      if (/^\s*#/u.test(line) && !/^\s+/u.test(line)) continue;
      currentLines.push(line);
    }
  }
  flush();
  return blocks;
}

/** 提取单个顶层 patch 块的 id / name / disabled 元信息（仅看顶层属性，避免被子对象同名字段误导） */
function inspectPatchBlock(raw) {
  const firstLine = stripInlineComment(raw.split(/\r?\n/)[0] || '').trim();
  const inlineBody = firstLine.replace(/^-\s+/u, '').trim();
  if (inlineBody.startsWith('{') && inlineBody.endsWith('}')) {
    try {
      const obj = JSON.parse(inlineBody);
      return {
        id: typeof obj?.id === 'string' ? obj.id.trim() || null : null,
        name: typeof obj?.name === 'string' ? obj.name.trim() || null : null,
        disabled: obj?.disabled === true,
        raw,
      };
    } catch {
      // 非严格 JSON（如 YAML flow mapping）退回正则提取
      const idMatch = inlineBody.match(/\bid\s*:\s*["']?([^"',}\s]+)["']?/u);
      const nameMatch = inlineBody.match(/\bname\s*:\s*["']?([^"',}\s]+)["']?/u);
      const disabledMatch = inlineBody.match(/\bdisabled\s*:\s*(true|false)\b/iu);
      return {
        id: idMatch ? idMatch[1].trim() : null,
        name: nameMatch ? nameMatch[1].trim() : null,
        disabled: disabledMatch ? disabledMatch[1].toLowerCase() === 'true' : false,
        raw,
      };
    }
  }

  let id = null;
  let name = null;
  let disabled = false;
  const lines = raw.split(/\r?\n/);
  // 第一行 `- key: value` 与后续缩进 2 格的顶层键（不深入 config 内部）
  const firstIndentMatch = lines[0]?.match(/^-\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/u);
  const topIndent = lines[0]?.indexOf(firstIndentMatch?.[1] || '') ?? 2;
  const applyTopProp = (k, v) => {
    const val = unquoteScalar(v);
    if (k === 'id' && !id) id = val || null;
    else if (k === 'name' && !name) name = val || null;
    else if (k === 'disabled') disabled = /^true$/i.test(val);
  };
  if (firstIndentMatch) {
    applyTopProp(firstIndentMatch[1], stripInlineComment(firstIndentMatch[2]));
  }
  for (let i = 1; i < lines.length; i++) {
    const clean = stripInlineComment(lines[i]);
    if (!clean.trim()) continue;
    const indentMatch = clean.match(/^(\s+)([A-Za-z0-9_-]+)\s*:\s*(.*)$/u);
    if (!indentMatch) continue;
    if (indentMatch[1].length !== topIndent) continue;
    applyTopProp(indentMatch[2], indentMatch[3]);
  }
  return { id, name, disabled, raw };
}

/** 判断单个 patch 块是否属于安全可投影的非 UI 项 */
export function isProjectableBlock(block, extraAllowedIds = null, extraAllowedNames = null) {
  if (!block || block.disabled) return false;
  if (block.name) {
    if (PROJECTABLE_NAME_PATTERNS.some((re) => re.test(block.name))) return true;
    if (extraAllowedNames && extraAllowedNames.has(block.name)) return true;
    return false;
  }
  if (block.id) {
    if (PROJECTABLE_IDS.has(block.id)) return true;
    if (extraAllowedIds && extraAllowedIds.has(block.id)) return true;
  }
  return false;
}

/**
 * 从 Desktop `cordis.patch.yml` 中白名单提取可投影块。
 * @returns {{blocks: Array<{id: string|null, name: string|null, raw: string}>, projectedIds: string[], skippedCount: number}}
 */
export function extractProjectableDesktopPatches(rawYaml, { extraAllowedIds = null, extraAllowedNames = null } = {}) {
  const all = splitCordisPatchBlocks(rawYaml);
  const disabledIds = new Set(all.filter((b) => b.disabled && b.id).map((b) => b.id));
  const blocks = [];
  let skippedCount = 0;
  for (const block of all) {
    if (block.id && disabledIds.has(block.id)) {
      skippedCount += 1;
      continue;
    }
    if (isProjectableBlock(block, extraAllowedIds, extraAllowedNames)) {
      blocks.push(block);
    } else {
      skippedCount += 1;
    }
  }
  return {
    blocks,
    projectedIds: blocks.map((b) => b.id || b.name || 'anonymous'),
    skippedCount,
  };
}

/** 解析插件包的真实 ESM/CJS 入口绝对路径 */
function resolvePackageEntryFile(pkgDir, pkgJson) {
  let relEntry = null;
  const dotExport = pkgJson?.exports?.['.'];
  if (typeof dotExport === 'string') relEntry = dotExport;
  else if (dotExport && typeof dotExport === 'object') {
    relEntry = dotExport.default || dotExport.import || dotExport.node || null;
  }
  if (!relEntry && typeof pkgJson?.main === 'string') relEntry = pkgJson.main;
  if (!relEntry) return null;
  const full = path.resolve(pkgDir, relEntry);
  return fs.existsSync(full) ? full : null;
}

/**
 * 发现安装在 Desktop profile 中的纯后端第三方工具插件（如 `dsh-web-tavily`）：
 * 判定标准：非 `@deepseek-ai/*` 官方包、非本插件自身、不含 `dsh.client`（无浏览器前端 UI）、
 * 存在 `dsh.bundle.patch` 且入口文件可解析。
 * 将其 `cordis.patch.yml` 中指向该包名的条目改写为真实 `file://` URL，以便 `sdk-preset` 零修改 profile 直接加载。
 * @returns {Array<{packageName: string, entryUrl: string, patchYaml: string, entryIds: string[]}>}
 */
export function discoverProjectableBackendPlugins(dshHome = DSH_HOME_PATH) {
  const desktopDir = path.join(dshHome, 'profiles', 'desktop');
  const pkgFile = path.join(desktopDir, 'package.json');
  const results = [];
  let desktopPkg;
  try {
    if (!fs.existsSync(pkgFile)) return results;
    desktopPkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  } catch {
    return results;
  }

  const deps = desktopPkg?.dependencies && typeof desktopPkg.dependencies === 'object' ? desktopPkg.dependencies : {};
  const enabledBundles = Array.isArray(desktopPkg?.dsh?.profile?.bundles)
    ? new Set(desktopPkg.dsh.profile.bundles)
    : null;

  for (const depName of Object.keys(deps)) {
    if (!depName || depName.startsWith('@deepseek-ai/') || EXCLUDED_THIRD_PARTY_PLUGINS.has(depName)) continue;
    if (enabledBundles && !enabledBundles.has(depName)) continue;
    const modDir = path.join(desktopDir, 'node_modules', ...depName.split('/'));
    try {
      if (!fs.existsSync(modDir)) continue;
      const realDir = fs.realpathSync(modDir);
      const depPkgPath = path.join(realDir, 'package.json');
      if (!fs.existsSync(depPkgPath)) continue;
      const depPkg = JSON.parse(fs.readFileSync(depPkgPath, 'utf8'));
      // 只要声明了浏览器端 UI（dsh.client）即视为桌面/Web 前端插件，不注入无界面 SDK
      if (depPkg?.dsh?.client) continue;
      const patchRel = depPkg?.dsh?.bundle?.patch;
      if (typeof patchRel !== 'string' || !patchRel.trim()) continue;
      const patchPath = path.resolve(realDir, patchRel.trim());
      if (!fs.existsSync(patchPath)) continue;
      const entryFile = resolvePackageEntryFile(realDir, depPkg);
      if (!entryFile) continue;

      const entryUrl = pathToFileURL(entryFile).href;
      const rawPatch = fs.readFileSync(patchPath, 'utf8').replace(/^\uFEFF/u, '');
      // 仅将 `name: <depName>` 精准替换为 `name: "<file://...>"`，保持原缩进与其余配置不变
      const escapedDep = depName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const namePattern = new RegExp(`^(\\s*(?:-\\s*)?name\\s*:\\s*)["']?${escapedDep}["']?(\\s*(?:#.*)?)$`, 'gmu');
      const rewritten = rawPatch.replace(namePattern, `$1${JSON.stringify(entryUrl)}$2`);
      if (rewritten === rawPatch) continue;

      const entryIds = [...rawPatch.matchAll(/^\s*(?:-\s*)?id\s*:\s*["']?([^"'\s#]+)["']?/gmu)].map((m) => m[1]);
      results.push({
        packageName: depName,
        entryUrl,
        patchYaml: rewritten.trim(),
        entryIds,
      });
    } catch {
      // 单个插件探测异常不影响其他插件或主流程
    }
  }
  return results;
}

/**
 * 从 Desktop `cordis.patch.yml` 只读解析桌面默认执行模型（`@deepseek-ai/dsh-agent-default-model`）。
 * 无设置或无法解析时返回 null。
 * @returns {{provider: string, model: string, reasoningEffort: string|null}|null}
 */
export function readDesktopDefaultModelFromPatch(rawYaml) {
  const blocks = splitCordisPatchBlocks(rawYaml);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.disabled) continue;
    if (b.name !== '@deepseek-ai/dsh-agent-default-model' && b.id !== 'agent-default-model') continue;
    const providerMatch = b.raw.match(/^\s+provider\s*:\s*(.+)$/mu);
    const modelMatch = b.raw.match(/^\s+model\s*:\s*(.+)$/mu);
    const effortMatch = b.raw.match(/^\s+reasoningEffort\s*:\s*(.+)$/mu);
    const provider = providerMatch ? unquoteScalar(stripInlineComment(providerMatch[1])) : '';
    const model = modelMatch ? unquoteScalar(stripInlineComment(modelMatch[1])) : '';
    const effort = effortMatch ? unquoteScalar(stripInlineComment(effortMatch[1])) : '';
    if (provider && model) {
      return {
        provider,
        model,
        reasoningEffort: effort && effort !== 'null' ? effort : null,
      };
    }
  }
  return null;
}

/** 读取本机 Desktop patch 原文（不存在或不可读返回空串） */
export function readDesktopPatchText(dshHome = DSH_HOME_PATH) {
  const desktopPatchPath = path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml');
  try {
    if (fs.existsSync(desktopPatchPath)) {
      return fs.readFileSync(desktopPatchPath, 'utf8');
    }
  } catch {
    // 忽略读取失败，退回无投影启动
  }
  return '';
}

/**
 * 合成供 `dsh --profile sdk-preset --patch <file>` 使用的临时 overlay YAML。
 * - 默认关闭 `hmr` 避免运行中配置变动重载 agent loop 导致会话被意外销毁；
 * - 按需设置 `agent-preset-registry.default` 为目标 preset；
 * - 附加从 Desktop patch 白名单投影的模型渠道、MCP 与子代理路由块。
 */
export function buildSdkLaunchPatch({
  desktopPatchText = '',
  backendPlugins = [],
  agentPreset = 'standard',
  disableHmr = true,
  startupWaitMs = 5000,
  streamHeartbeatSec = 0,
  heartbeatPluginUrl = DEFAULT_STREAM_HEARTBEAT_PLUGIN_URL,
} = {}) {
  const sections = [];
  const safePreset = typeof agentPreset === 'string' && agentPreset.trim() ? agentPreset.trim() : 'standard';

  if (disableHmr) {
    sections.push(['- id: hmr', '  disabled: true'].join('\n'));
  }

  sections.push(
    ['- id: agent-preset-registry', '  config:', `    default: ${JSON.stringify(safePreset)}`].join('\n'),
  );

  if (Number.isInteger(startupWaitMs) && startupWaitMs >= 0) {
    sections.push(
      ['- id: sdk-jsonrpc-server', '  config:', `    startupWaitMs: ${startupWaitMs}`].join('\n'),
    );
  }

  const parsedHeartbeatSec = Number(streamHeartbeatSec);
  const streamHeartbeatInjected = Number.isFinite(parsedHeartbeatSec) && parsedHeartbeatSec > 0 && Boolean(heartbeatPluginUrl);
  if (streamHeartbeatInjected) {
    sections.push(
      [
        '- insert:',
        '    - id: dsh-live-sdk-stream-heartbeat',
        `      name: ${JSON.stringify(heartbeatPluginUrl)}`,
        '      config:',
        `        intervalSec: ${Math.max(1, Math.round(parsedHeartbeatSec))}`,
      ].join('\n'),
    );
  }

  const pluginEntryIds = new Set();
  const pluginNames = new Set();
  const projectedPlugins = [];
  for (const plugin of Array.isArray(backendPlugins) ? backendPlugins : []) {
    if (!plugin?.patchYaml) continue;
    sections.push(plugin.patchYaml);
    projectedPlugins.push(plugin.packageName);
    if (plugin.packageName) pluginNames.add(plugin.packageName);
    for (const eid of plugin.entryIds || []) pluginEntryIds.add(eid);
  }

  const projected = extractProjectableDesktopPatches(desktopPatchText, {
    extraAllowedIds: pluginEntryIds,
    extraAllowedNames: pluginNames,
  });
  for (const block of projected.blocks) {
    sections.push(block.raw);
  }

  return {
    yaml: `${sections.join('\n\n')}\n`,
    projectedIds: projected.projectedIds,
    projectedPlugins,
    streamHeartbeatInjected,
    skippedCount: projected.skippedCount,
  };
}

/** 将合成的临时 launch patch 写入受限权限文件（供子进程启动使用，退出后清理） */
export function writeTempLaunchPatch(yamlText, baseDir = os.tmpdir()) {
  fs.mkdirSync(baseDir, { recursive: true });
  const filename = `dsh-live-sdk-patch-${process.pid}-${crypto.randomBytes(6).toString('hex')}.yml`;
  const filePath = path.join(baseDir, filename);
  fs.writeFileSync(filePath, yamlText, { encoding: 'utf8', mode: 0o600 });
  return filePath;
}
