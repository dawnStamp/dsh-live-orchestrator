/**
 * dsh-live-bridge 报告落盘命名模块
 *
 * 职责：把「超长报告目录」与「报告文件名模板」两项可配置项变成纯函数，
 * 供 config-store 校验、index.js 落盘与设置页预览共用；不读写任何状态，便于单测与冒烟验证。
 *
 * 安全边界：文件名模板只允许单文件名（禁止 `/`、`\`、`..`），渲染后再清洗 Windows 非法字符，
 * 因此即使模板或标题里混入路径成分也不会逃出配置的报告目录。
 */

import os from 'node:os';
import path from 'node:path';
import { DSH_HOME_PATH, resolveDefaultReportDir } from './dsh-home.js';

/** 报告文件名默认模板 */
export const DEFAULT_REPORT_FILE_TEMPLATE = '{sessionId}-{timestamp}.md';

/** 模板允许的最大长度（字符），防止渲染出超长文件名 */
const MAX_TEMPLATE_LENGTH = 200;

/** 渲染后主体名（不含扩展名）的最大长度 */
const MAX_BASE_NAME_LENGTH = 120;

/** 标题占位符允许的最大长度 */
const MAX_TITLE_LENGTH = 40;

/** Windows 文件名非法字符 */
const ILLEGAL_FILE_CHARS = /[<>:"/\\|?*]/g;

/** C0/C1 控制字符：目录与模板都拒绝，避免伪装或截断路径 */
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;

/** 模板中禁止出现的路径成分 */
const FORBIDDEN_TEMPLATE_PARTS = ['/', '\\', '..'];

/** 默认报告目录（未配置 reportDir 时使用，跟随 DSH_HOME / 平台用户目录） */
export function getDefaultReportDir() {
  return resolveDefaultReportDir();
}

/** 展开 `~` / `~/x` / `~\x` 形式的家目录前缀 */
function expandHome(input) {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(os.homedir(), input.slice(2));
  return input;
}

/**
 * 规范化 reportDir 配置值。
 * @param {unknown} value 原始配置值
 * @returns {string} 空串（表示使用默认目录）或绝对路径
 * @throws {Error} 值非法时抛出中文错误
 */
export function normalizeReportDir(value) {
  if (typeof value !== 'string') throw new Error('reportDir 必须是字符串');
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (CONTROL_CHARS.test(trimmed)) throw new Error('reportDir 含非法控制字符');
  const expanded = expandHome(trimmed);
  // path.resolve 会折叠 `..`，因此这里得到的一定是绝对路径，不存在相对路径穿越
  const resolved = path.resolve(expanded);
  if (!path.isAbsolute(resolved)) throw new Error('reportDir 必须是绝对路径或以 ~/ 开头');
  return resolved;
}

/**
 * 取当前生效的报告目录：未配置时回退默认目录。
 * @param {unknown} value reportDir 配置值
 * @returns {string} 绝对路径
 */
export function resolveReportDir(value) {
  try {
    const normalized = normalizeReportDir(value);
    return normalized || getDefaultReportDir();
  } catch {
    return getDefaultReportDir();
  }
}

/**
 * 校验并规范化报告文件名模板。
 * @param {unknown} value 原始模板
 * @returns {string} 合法模板（留空返回默认；未带扩展名自动补 .md）
 * @throws {Error} 值非法时抛出中文错误
 */
export function normalizeReportFileNameTemplate(value) {
  if (typeof value !== 'string') throw new Error('reportFileNameTemplate 必须是字符串');
  const trimmed = value.trim();
  if (!trimmed) return DEFAULT_REPORT_FILE_TEMPLATE;
  if (CONTROL_CHARS.test(trimmed)) throw new Error('reportFileNameTemplate 含非法控制字符');
  for (const part of FORBIDDEN_TEMPLATE_PARTS) {
    if (trimmed.includes(part)) {
      throw new Error(`reportFileNameTemplate 只能是单个文件名，不能包含「${part}」（禁止路径分隔符与 ..）`);
    }
  }
  if (trimmed.length > MAX_TEMPLATE_LENGTH) {
    throw new Error(`reportFileNameTemplate 长度不能超过 ${MAX_TEMPLATE_LENGTH} 个字符`);
  }
  if (!/\.[A-Za-z0-9]{1,8}$/.test(trimmed)) return `${trimmed}.md`;
  return trimmed;
}

/** 清洗任意字符串为可在 Windows 使用的文件名片段 */
function sanitizeSegment(input, fallback) {
  const cleaned = String(input ?? '')
    .replace(ILLEGAL_FILE_CHARS, '_')
    // 控制字符同样替换，避免生成不可见或被截断的名字
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '_')
    .trim()
    // Windows 不允许文件名以点或空格结尾
    .replace(/[. ]+$/u, '')
    .replace(/\s+/g, ' ');
  return cleaned || fallback;
}

/**
 * 清洗机器标识（sessionId / timestamp / date）：
 * 只保留 `[A-Za-z0-9._-]`，其余统一替换为 `_`。
 */
function sanitizeId(input, fallback) {
  const cleaned = String(input ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/[. ]+$/u, '');
  return cleaned || fallback;
}

/**
 * 按模板渲染报告文件名。
 * @param {string} template 合法模板（建议先经 normalizeReportFileNameTemplate）
 * @param {{sessionId?: string, timestamp?: string, date?: string, title?: string|null}} parts 占位符取值
 * @returns {string} 单个文件名（不含任何路径分隔符）
 */
export function renderReportFileName(template, parts = {}) {
  const safeTemplate = typeof template === 'string' && template.trim() ? template.trim() : DEFAULT_REPORT_FILE_TEMPLATE;
  const sessionId = sanitizeId(parts.sessionId || 'session', 'session');
  const timestamp = sanitizeId(parts.timestamp || 'unknown-time', 'unknown-time');
  const date = sanitizeId(parts.date || '', '');
  const title = parts.title
    ? sanitizeSegment(String(parts.title).slice(0, MAX_TITLE_LENGTH), 'report')
    : 'report';

  let name = safeTemplate
    .replaceAll('{sessionId}', sessionId)
    .replaceAll('{timestamp}', timestamp)
    .replaceAll('{date}', date || dateFromTimestamp(timestamp))
    .replaceAll('{title}', title);

  // 整体再清洗一次：模板自由文本里也可能出现非法字符
  name = name.replace(ILLEGAL_FILE_CHARS, '_').replace(/[\u0000-\u001F\u007F-\u009F]/g, '_').replace(/[. ]+$/u, '');

  if (!name) name = renderReportFileName(DEFAULT_REPORT_FILE_TEMPLATE, parts);

  // 截断主体名但保留扩展名，避免超长文件名在 Windows 上创建失败
  const ext = path.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  const truncatedBase = base.length > MAX_BASE_NAME_LENGTH ? base.slice(0, MAX_BASE_NAME_LENGTH) : base;
  const finalExt = ext || '.md';
  return `${truncatedBase || 'report'}${finalExt}`;
}

/** 从 `YYYYMMDD-HHmmss-mmm` 形式的时间戳里取日期段 */
function dateFromTimestamp(timestamp) {
  const match = /^(\d{8})/.exec(String(timestamp || ''));
  return match ? match[1] : '';
}

/** 无工作区且无 cwd 时的工作区子目录名 */
export const GENERAL_REPORT_SUBDIR = '_general';

/** 工作区子目录名允许的最大长度 */
const MAX_SUBDIR_LENGTH = 64;

/**
 * 清洗工作区名称作为报告子目录名。
 * 去掉路径分隔符、`..`、Windows 非法字符与控制字符，并拒绝保留名（. 与 ..）。
 * @param {unknown} name 工作区标题或 cwd 末级目录名
 * @returns {string} 安全子目录名；无有效内容时返回 `_general`
 */
export function sanitizeWorkspaceSubdir(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return GENERAL_REPORT_SUBDIR;
  const cleaned = raw
    .replace(/\.\./g, '_')
    .replace(ILLEGAL_FILE_CHARS, '_')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '_')
    // 去掉所有反斜杠与斜杠残留（ILLEGAL_FILE_CHARS 已覆盖，这里兜底）
    .replace(/[\\/]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/gu, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return GENERAL_REPORT_SUBDIR;
  // 只剩下划线/点（例如 "../.." 被清洗成 "___"）时没有任何可读信息，统一归入 _general
  if (/^[_.\s]+$/u.test(cleaned)) return GENERAL_REPORT_SUBDIR;
  return cleaned.length > MAX_SUBDIR_LENGTH ? cleaned.slice(0, MAX_SUBDIR_LENGTH) : cleaned;
}

/**
 * 解析报告落盘子目录。
 * 开启分组时优先用工作区标题，其次用 cwd 末级目录名，都没有则落到 `_general`。
 * @param {{groupByWorkspace?: boolean, workspaceTitle?: string|null, cwd?: string|null}} options
 * @returns {string|null} 子目录名；关闭分组时返回 null（表示平铺）
 */
export function resolveReportSubdir(options = {}) {
  if (options.groupByWorkspace === false) return null;
  const title = typeof options.workspaceTitle === 'string' ? options.workspaceTitle.trim() : '';
  if (title) return sanitizeWorkspaceSubdir(title);
  const cwd = typeof options.cwd === 'string' ? options.cwd.trim() : '';
  if (cwd) {
    const base = path.basename(cwd);
    if (base) return sanitizeWorkspaceSubdir(base);
  }
  return GENERAL_REPORT_SUBDIR;
}

/**
 * 组装报告绝对路径：目录与（可选）工作区子目录固定来自配置，文件名只取渲染结果。
 * @param {string} dir 已解析的绝对报告根目录
 * @param {string} template 文件名模板
 * @param {{sessionId?: string, timestamp?: string, date?: string, title?: string|null,
 *          groupByWorkspace?: boolean, workspaceTitle?: string|null, cwd?: string|null}} parts 占位符与分组取值
 * @returns {string} 绝对路径
 */
export function buildReportPath(dir, template, parts = {}) {
  const baseDir = dir && path.isAbsolute(dir) ? dir : getDefaultReportDir();
  const fileName = renderReportFileName(template, parts);
  // 二次防护：渲染结果若仍含分隔符，直接退化为极简安全名
  const safeName = fileName.includes('/') || fileName.includes('\\')
    ? `${sanitizeSegment(parts.sessionId || 'session', 'session')}.md`
    : fileName;
  const subdir = resolveReportSubdir(parts);
  const target = subdir ? path.join(baseDir, subdir, safeName) : path.join(baseDir, safeName);
  // POSIX / Windows 通用穿越校验：相对路径不得逃出报告根目录
  const relative = path.relative(baseDir, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return path.join(baseDir, `${sanitizeSegment(parts.sessionId || 'session', 'session')}.md`);
  }
  return target;
}
