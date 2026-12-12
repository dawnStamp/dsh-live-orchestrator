/**
 * 编排端宿主一键接入模块（零外部依赖，纯 Node.js ESM）
 *
 * 支持在 DSH 设置页或命令行中，一键将本插件的 `mcp-server/server.mjs` 与
 * `skill/dsh-live-orchestrator` 写入或移除外部编排端（Antigravity、Codex）配置。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_PATH = path.join(PACKAGE_ROOT, 'mcp-server', 'server.mjs');
const SKILL_ROOT_DIR = path.join(PACKAGE_ROOT, 'skill');
const SKILL_SOURCE_DIR = path.join(SKILL_ROOT_DIR, 'dsh-live-orchestrator');
const MCP_NAME = 'dsh-executor';
const SKILL_NAME = 'dsh-live-orchestrator';

function toSlashPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

function normalizePathCompare(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sameResolvedPath(a, b) {
  return normalizePathCompare(a) === normalizePathCompare(b);
}

/**
 * 解析可供 GUI/CLI 宿主直接拉起的 Node.js 可执行文件路径。
 * 当被 DSH Electron 主进程调用时，`process.execPath` 是 Electron 而非 node，因此需探测系统 `node`。
 */
export function resolveNodeCommand() {
  if (!process.versions?.electron) {
    const exeName = path.basename(process.execPath || '').toLowerCase();
    if (/^node(\.exe)?$/u.test(exeName) && fs.existsSync(process.execPath)) {
      return process.execPath;
    }
  }
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(cmd, ['node'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const first = out
      .split(/\r?\n/u)
      .map((s) => s.trim())
      .find((s) => s && fs.existsSync(s));
    if (first) return first;
  } catch {
    // 探测失败回退通用命令名
  }
  return 'node';
}

function backupFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const bakPath = `${filePath}.dsh-live-orchestrator.bak`;
  fs.copyFileSync(filePath, bakPath);
  return bakPath;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '');
    return raw.trim() ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function readTextSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '');
  } catch {
    return '';
  }
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function tomlString(value) {
  return JSON.stringify(String(value)).replace(/\x7f/g, '\\u007f');
}

function buildTomlHeaderRegex(header) {
  const segPattern = header
    .split('.')
    .map((seg) => {
      const esc = seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return `(?:${esc}|"${esc}"|'${esc}')`;
    })
    .join('\\s*\\.\\s*');
  return new RegExp(`^\\s*\\[\\s*${segPattern}\\s*\\](?:\\s*#.*)?$`, 'u');
}

function removeTomlSection(tomlText, header) {
  const eol = tomlText.includes('\r\n') ? '\r\n' : '\n';
  const lines = tomlText.split(/\r?\n/u);
  const headerRe = buildTomlHeaderRegex(header);
  let start = lines.findIndex((line) => headerRe.test(line));
  while (start !== -1) {
    let end = start + 1;
    while (end < lines.length && !/^\s*\[/u.test(lines[end])) end += 1;
    while (end < lines.length && lines[end].trim() === '') end += 1;
    lines.splice(start, end - start);
    start = lines.findIndex((line) => headerRe.test(line));
  }
  return lines.join(eol);
}

function extractTomlSection(tomlText, header) {
  const lines = tomlText.split(/\r?\n/u);
  const headerRe = buildTomlHeaderRegex(header);
  const start = lines.findIndex((line) => headerRe.test(line));
  if (start === -1) return '';
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/u.test(lines[end])) end += 1;
  return lines.slice(start, end).join('\n');
}

/** 从既有 TOML env 表提取用户自定义的键值行，重装时原样保留非托管变量 */
function extractPreservedTomlEnvLines(envSectionText, { explicitUrl = '' } = {}) {
  if (!envSectionText) return [];
  const managedKeys = new Set(['DSH_ORCHESTRATOR_HOST', 'DSH_EXECUTOR_HOST_TIMEOUT_MS']);
  const preserved = [];
  const seenKeys = new Set();
  for (const rawLine of envSectionText.split(/\r?\n/u).slice(1)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^(?:([A-Za-z0-9_-]+)|"([^"]+)"|'([^']+)')\s*=\s*(.+)$/u);
    if (!match) continue;
    const key = match[1] || match[2] || match[3];
    const rhs = match[4].trim();
    if (!key || managedKeys.has(key) || seenKeys.has(key)) continue;
    if (key === 'DSH_LIVE_BRIDGE_URL') {
      // 显式指定了新 URL 时改写；未指定且原值为旧版默认死端口时清掉以走动态发现
      if (explicitUrl) continue;
      const unquoted = rhs.replace(/\s+#.*$/u, '').trim().replace(/^["']|["']$/gu, '');
      if (unquoted === 'http://127.0.0.1:24810') continue;
    }
    seenKeys.add(key);
    preserved.push(trimmed);
  }
  return preserved;
}

function isSkillPresent(targetDir) {
  try {
    return fs.existsSync(path.join(targetDir, 'SKILL.md'));
  } catch {
    return false;
  }
}

function isRegularSkillDir(targetDir) {
  try {
    return !fs.lstatSync(targetDir).isSymbolicLink() && isSkillPresent(targetDir);
  } catch {
    return false;
  }
}

function readJsonStrictNoBom(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, hasBom: false, data: null, valid: true };
  const raw = fs.readFileSync(filePath, 'utf8');
  const hasBom = raw.startsWith('\uFEFF');
  const clean = hasBom ? raw.slice(1) : raw;
  if (!clean.trim()) return { exists: true, hasBom, data: {}, valid: true };
  try {
    return { exists: true, hasBom, data: JSON.parse(clean), valid: true };
  } catch {
    return { exists: true, hasBom, data: null, valid: false };
  }
}

function isSkillEntryRegistered(skillsConfigPath, skillRootDir) {
  if (!isSkillPresent(SKILL_SOURCE_DIR)) return false;
  const parsed = readJsonStrictNoBom(skillsConfigPath);
  if (!parsed.valid || parsed.hasBom || !parsed.data || !Array.isArray(parsed.data.entries)) {
    return false;
  }
  return parsed.data.entries.some(
    (item) => typeof item?.path === 'string' && sameResolvedPath(item.path, skillRootDir),
  );
}

/**
 * 将插件 `skill/` 目录注册到 Antigravity 的 `skills.json`（无 BOM UTF-8），
 * 兼容 Windows 与 macOS：避免 `skills/` 子级软链/联接（symlink/Junction）被扫描跳过且无需复制技能文件。
 */
function registerAntigravitySkillConfig(skillsConfigPath, skillRootDir) {
  if (!fs.existsSync(SKILL_SOURCE_DIR)) {
    throw new Error(`技能源目录不存在: ${SKILL_SOURCE_DIR}`);
  }
  ensureDir(path.dirname(skillsConfigPath));
  const parsed = readJsonStrictNoBom(skillsConfigPath);
  let cfg = parsed.valid && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
    ? { ...parsed.data }
    : {};
  if (parsed.exists && !parsed.valid) {
    backupFile(skillsConfigPath);
  }
  const entries = Array.isArray(cfg.entries) ? [...cfg.entries] : [];
  const exists = entries.some((item) => typeof item?.path === 'string' && sameResolvedPath(item.path, skillRootDir));
  if (!exists) {
    entries.push({ path: toSlashPath(skillRootDir) });
  }
  cfg.entries = entries;

  if (parsed.exists && !parsed.hasBom && parsed.valid && exists) {
    return `skills.json 已注册技能目录: ${toSlashPath(skillRootDir)}`;
  }
  fs.writeFileSync(skillsConfigPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return `已更新 Antigravity skills.json（无 BOM）注册技能目录: ${toSlashPath(skillRootDir)}`;
}

function unregisterAntigravitySkillConfig(skillsConfigPath, skillRootDir) {
  const parsed = readJsonStrictNoBom(skillsConfigPath);
  if (!parsed.exists || !parsed.valid || !parsed.data || !Array.isArray(parsed.data.entries)) {
    return false;
  }
  const nextEntries = parsed.data.entries.filter(
    (item) => !(typeof item?.path === 'string' && sameResolvedPath(item.path, skillRootDir)),
  );
  if (nextEntries.length === parsed.data.entries.length && !parsed.hasBom) {
    return false;
  }
  const nextCfg = { ...parsed.data, entries: nextEntries };
  fs.writeFileSync(skillsConfigPath, `${JSON.stringify(nextCfg, null, 2)}\n`, 'utf8');
  return true;
}

function removeSkillTarget(targetDir) {
  if (!fs.existsSync(targetDir)) {
    try {
      const stat = fs.lstatSync(targetDir);
      if (stat.isSymbolicLink()) fs.unlinkSync(targetDir);
      return true;
    } catch {
      return false;
    }
  }
  const stat = fs.lstatSync(targetDir);
  if (stat.isSymbolicLink()) {
    // Windows 目录联接（Junction）在 Node 中表现为 symbolicLink，优先 unlinkSync，失败则 rmdirSync
    try {
      fs.unlinkSync(targetDir);
    } catch {
      fs.rmdirSync(targetDir);
    }
    return true;
  }
  if (stat.isDirectory()) {
    // 仅在普通目录时递归清理副本
    fs.rmSync(targetDir, { recursive: true, force: true });
    return true;
  }
  fs.unlinkSync(targetDir);
  return true;
}

/**
 * 将 `skill/dsh-live-orchestrator` 联接（失败时回退复制）到宿主技能目录。
 */
function installSkillDir(targetDir) {
  if (!fs.existsSync(SKILL_SOURCE_DIR)) {
    throw new Error(`技能源目录不存在: ${SKILL_SOURCE_DIR}`);
  }
  try {
    if (fs.existsSync(targetDir)) {
      const realTarget = fs.realpathSync(targetDir);
      if (sameResolvedPath(realTarget, SKILL_SOURCE_DIR) && isSkillPresent(targetDir)) {
        return `技能目录已指向当前包: ${targetDir}`;
      }
      removeSkillTarget(targetDir);
    } else {
      // 处理悬空软链
      try {
        if (fs.lstatSync(targetDir).isSymbolicLink()) removeSkillTarget(targetDir);
      } catch {
        // 不存在
      }
    }
  } catch {
    removeSkillTarget(targetDir);
  }

  ensureDir(path.dirname(targetDir));
  try {
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(SKILL_SOURCE_DIR, targetDir, type);
    return `已联接技能目录: ${targetDir} -> ${SKILL_SOURCE_DIR}`;
  } catch {
    // 无权限建符号链接时回退为文件复制
    fs.cpSync(SKILL_SOURCE_DIR, targetDir, { recursive: true, force: true });
    return `已复制技能文件到: ${targetDir}`;
  }
}

function calcSyncTimeoutMs(timeoutSec) {
  const sec = Number.isFinite(Number(timeoutSec)) ? Math.min(Math.max(Math.round(Number(timeoutSec)), 30), 3600) : 600;
  return sec * 1000 + 20_000;
}

function getAntigravityPaths(home) {
  const geminiDir = path.join(home, '.gemini');
  const cliDir = path.join(geminiDir, 'antigravity-cli');
  return {
    rootDir: geminiDir,
    configPath: path.join(geminiDir, 'config', 'mcp_config.json'),
    skillsConfigPath: path.join(geminiDir, 'config', 'skills.json'),
    skillPath: path.join(geminiDir, 'config', 'skills', SKILL_NAME),
    cliDir,
    cliSkillPath: path.join(cliDir, 'skills', SKILL_NAME),
  };
}

function getCodexPaths(home) {
  const codexDir = path.join(home, '.codex');
  return {
    rootDir: codexDir,
    configPath: path.join(codexDir, 'config.toml'),
    skillPath: path.join(home, '.agents', 'skills', SKILL_NAME),
  };
}

function inspectAntigravity(home) {
  const paths = getAntigravityPaths(home);
  const detected = fs.existsSync(paths.rootDir);
  const cfg = readJsonSafe(paths.configPath, {});
  const entry = cfg?.mcpServers?.[MCP_NAME];
  const mcpInstalled = Boolean(entry && typeof entry === 'object');
  const firstArg = Array.isArray(entry?.args) ? entry.args[0] : '';
  const mcpUpToDate = mcpInstalled && typeof firstArg === 'string' && sameResolvedPath(firstArg, SERVER_PATH);
  const skillRegistered = isSkillEntryRegistered(paths.skillsConfigPath, SKILL_ROOT_DIR);
  const skillInstalled = isRegularSkillDir(paths.skillPath) || skillRegistered;
  return {
    id: 'antigravity',
    name: 'Antigravity（桌面端 / CLI）',
    detected,
    mcpInstalled,
    mcpUpToDate,
    skillInstalled,
    configPath: paths.configPath,
    skillPath: paths.skillPath,
    serverPath: SERVER_PATH,
    nodeCommand: resolveNodeCommand(),
  };
}

function inspectCodex(home) {
  const paths = getCodexPaths(home);
  const detected = fs.existsSync(paths.rootDir);
  const toml = readTextSafe(paths.configPath);
  const section = extractTomlSection(toml, `mcp_servers.${MCP_NAME}`);
  const mcpInstalled = section.length > 0;
  const expectedLiteral = tomlString(SERVER_PATH);
  const mcpUpToDate =
    mcpInstalled &&
    (section.includes(expectedLiteral) || section.includes(SERVER_PATH) || section.includes(SERVER_PATH.replace(/\\/g, '/')));
  const skillInstalled = isSkillPresent(paths.skillPath);
  return {
    id: 'codex',
    name: 'Codex（桌面端 / CLI）',
    detected,
    mcpInstalled,
    mcpUpToDate,
    skillInstalled,
    configPath: paths.configPath,
    skillPath: paths.skillPath,
    serverPath: SERVER_PATH,
    nodeCommand: resolveNodeCommand(),
  };
}

/**
 * 查询全部支持编排宿主的当前接入状态。
 */
export function getHostStatuses({ home = os.homedir() } = {}) {
  return [inspectAntigravity(home), inspectCodex(home)];
}

export function getServerEntryPath() {
  return SERVER_PATH;
}

function installAntigravity({ bridgeUrl = '', timeoutSec = 600, home = os.homedir() } = {}) {
  const paths = getAntigravityPaths(home);
  const actions = [];
  const timeoutMs = calcSyncTimeoutMs(timeoutSec);
  const nodeCommand = resolveNodeCommand();

  ensureDir(path.dirname(paths.configPath));
  const bak = backupFile(paths.configPath);
  if (bak) actions.push(`已备份原配置: ${bak}`);

  const cfg = readJsonSafe(paths.configPath, {});
  if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object' || Array.isArray(cfg.mcpServers)) {
    cfg.mcpServers = {};
  }
  const prevEnv = cfg.mcpServers[MCP_NAME]?.env && typeof cfg.mcpServers[MCP_NAME].env === 'object' ? { ...cfg.mcpServers[MCP_NAME].env } : {};
  const explicitUrl = String(bridgeUrl || '').trim();
  if (explicitUrl) {
    prevEnv.DSH_LIVE_BRIDGE_URL = explicitUrl;
  } else if (prevEnv.DSH_LIVE_BRIDGE_URL === 'http://127.0.0.1:24810') {
    // 默认不写死端口，交由 server.mjs 自动读取 $DSH_HOME/.live-bridge-runtime.json 动态发现
    delete prevEnv.DSH_LIVE_BRIDGE_URL;
  }
  cfg.mcpServers[MCP_NAME] = {
    command: nodeCommand,
    args: [SERVER_PATH],
    env: {
      ...prevEnv,
      DSH_ORCHESTRATOR_HOST: 'Antigravity',
      DSH_EXECUTOR_HOST_TIMEOUT_MS: String(timeoutMs),
    },
    timeoutMs,
  };
  fs.writeFileSync(paths.configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  actions.push(`已写入 Antigravity MCP 配置: ${paths.configPath}`);
  actions.push(registerAntigravitySkillConfig(paths.skillsConfigPath, SKILL_ROOT_DIR));
  actions.push(installSkillDir(paths.skillPath));

  if (fs.existsSync(paths.cliDir)) {
    actions.push(installSkillDir(paths.cliSkillPath));
  }
  return actions;
}

function uninstallAntigravity({ home = os.homedir() } = {}) {
  const paths = getAntigravityPaths(home);
  const actions = [];

  if (fs.existsSync(paths.configPath)) {
    const cfg = readJsonSafe(paths.configPath, null);
    if (cfg?.mcpServers && Object.prototype.hasOwnProperty.call(cfg.mcpServers, MCP_NAME)) {
      const bak = backupFile(paths.configPath);
      if (bak) actions.push(`已备份原配置: ${bak}`);
      delete cfg.mcpServers[MCP_NAME];
      fs.writeFileSync(paths.configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
      actions.push(`已从 Antigravity MCP 配置移除 ${MCP_NAME}`);
    }
  }
  if (unregisterAntigravitySkillConfig(paths.skillsConfigPath, SKILL_ROOT_DIR)) {
    actions.push(`已从 Antigravity skills.json 移除技能目录: ${toSlashPath(SKILL_ROOT_DIR)}`);
  }
  if (removeSkillTarget(paths.skillPath)) {
    actions.push(`已移除技能入口: ${paths.skillPath}`);
  }
  if (fs.existsSync(paths.cliSkillPath) && removeSkillTarget(paths.cliSkillPath)) {
    actions.push(`已移除 CLI 技能入口: ${paths.cliSkillPath}`);
  }
  if (actions.length === 0) actions.push('Antigravity 未检测到已接入配置');
  return actions;
}

function installCodex({ bridgeUrl = '', timeoutSec = 600, home = os.homedir() } = {}) {
  const paths = getCodexPaths(home);
  const actions = [];
  const timeoutMs = calcSyncTimeoutMs(timeoutSec);
  const toolTimeoutSec = Math.ceil(timeoutMs / 1000);
  const nodeCommand = resolveNodeCommand();

  ensureDir(path.dirname(paths.configPath));
  const bak = backupFile(paths.configPath);
  if (bak) actions.push(`已备份原配置: ${bak}`);

  let toml = readTextSafe(paths.configPath);
  const eol = toml.includes('\r\n') ? '\r\n' : '\n';
  const explicitUrl = String(bridgeUrl || '').trim();
  const prevEnvSection = extractTomlSection(toml, `mcp_servers.${MCP_NAME}.env`);
  const preservedEnvLines = extractPreservedTomlEnvLines(prevEnvSection, { explicitUrl });
  toml = removeTomlSection(toml, `mcp_servers.${MCP_NAME}`);
  toml = removeTomlSection(toml, `mcp_servers.${MCP_NAME}.env`);

  const trimmed = toml.replace(/[\r\n]+$/u, '');
  const envLines = [
    `[mcp_servers.${MCP_NAME}.env]`,
    ...preservedEnvLines,
    ...(explicitUrl ? [`DSH_LIVE_BRIDGE_URL = ${tomlString(explicitUrl)}`] : []),
    `DSH_ORCHESTRATOR_HOST = "Codex"`,
    `DSH_EXECUTOR_HOST_TIMEOUT_MS = ${tomlString(String(timeoutMs))}`,
  ];
  const block = [
    `[mcp_servers.${MCP_NAME}]`,
    `command = ${tomlString(nodeCommand)}`,
    `args = [${tomlString(SERVER_PATH)}]`,
    `tool_timeout_sec = ${toolTimeoutSec}`,
    '',
    ...envLines,
  ].join(eol);

  const nextToml = trimmed ? `${trimmed}${eol}${eol}${block}${eol}` : `${block}${eol}`;
  fs.writeFileSync(paths.configPath, nextToml, 'utf8');
  actions.push(`已写入 Codex MCP 配置: ${paths.configPath}`);
  actions.push(installSkillDir(paths.skillPath));
  return actions;
}

function uninstallCodex({ home = os.homedir() } = {}) {
  const paths = getCodexPaths(home);
  const actions = [];

  if (fs.existsSync(paths.configPath)) {
    const raw = readTextSafe(paths.configPath);
    let next = removeTomlSection(raw, `mcp_servers.${MCP_NAME}`);
    next = removeTomlSection(next, `mcp_servers.${MCP_NAME}.env`);
    if (next !== raw) {
      const bak = backupFile(paths.configPath);
      if (bak) actions.push(`已备份原配置: ${bak}`);
      const normalized = next.trim() ? `${next.replace(/[\r\n]+$/u, '')}\n` : '';
      fs.writeFileSync(paths.configPath, normalized, 'utf8');
      actions.push(`已从 Codex 配置移除 ${MCP_NAME}`);
    }
  }
  if (removeSkillTarget(paths.skillPath)) {
    actions.push(`已移除技能入口: ${paths.skillPath}`);
  }
  if (actions.length === 0) actions.push('Codex 未检测到已接入配置');
  return actions;
}

function normalizeHostTarget(hostId) {
  const key = String(hostId || '').trim().toLowerCase();
  if (key === 'agy' || key === 'antigravity') return 'antigravity';
  if (key === 'codex') return 'codex';
  if (key === 'all') return 'all';
  const err = new Error(`不支持的编排端标识: ${hostId}`);
  err.name = 'HostValidationError';
  throw err;
}

/**
 * 一键接入指定编排宿主（antigravity / codex / all）。
 */
export function installHost(hostId, options = {}) {
  const target = normalizeHostTarget(hostId);
  const home = options.home || os.homedir();
  const actions =
    target === 'all'
      ? [...installAntigravity({ ...options, home }), ...installCodex({ ...options, home })]
      : target === 'antigravity'
        ? installAntigravity({ ...options, home })
        : installCodex({ ...options, home });

  return {
    ok: true,
    host: target,
    actions,
    hosts: getHostStatuses({ home }),
  };
}

/**
 * 移除指定编排宿主的接入配置（antigravity / codex / all）。
 */
export function uninstallHost(hostId, options = {}) {
  const target = normalizeHostTarget(hostId);
  const home = options.home || os.homedir();
  const actions =
    target === 'all'
      ? [...uninstallAntigravity({ home }), ...uninstallCodex({ home })]
      : target === 'antigravity'
        ? uninstallAntigravity({ home })
        : uninstallCodex({ home });

  return {
    ok: true,
    host: target,
    actions,
    hosts: getHostStatuses({ home }),
  };
}
