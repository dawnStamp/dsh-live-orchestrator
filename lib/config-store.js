/**
 * dsh-live-bridge 配置持久化模块
 *
 * 作用：读写 `~/.dsh/live-bridge-config.json`（DSH 设置页保存的 UI 配置），并按
 * 「UI 持久化配置 > cordis.patch.yml 初始配置 > 代码内置默认值」三层优先级
 * 解析出当前生效配置，供 HTTP 桥与设置页接口热生效读取。
 *
 * 约束：
 * - 运行时零第三方依赖，仅用 node:fs / node:path / node:os；
 * - 写入一律走「临时文件 + rename」原子替换，避免半截文件被下一次启动读到；
 * - 监听端口 port 不属于本文件管辖：它只由 cordis.patch.yml 控制，设置页只读展示。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DSH_HOME_PATH } from './dsh-home.js';
import {
  DEFAULT_REPORT_FILE_TEMPLATE,
  normalizeReportDir,
  normalizeReportFileNameTemplate,
} from './report-naming.js';

/** UI 配置持久化文件路径（跟随 DSH_HOME，与本机令牌、报告目录同处一个根） */
export const CONFIG_FILE_PATH = path.join(DSH_HOME_PATH, 'live-bridge-config.json');

/** 允许的推理强度档位（实际可选值以目标模型目录为准） */
export const REASONING_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** 允许的访问模式 */
export const ACCESS_MODES = ['write', 'read-only'];

/** 桌面端离线时的无界面执行策略（默认 off 保持桌面优先且不自动拉起后台进程） */
export const HEADLESS_MODES = ['off', 'sdk-preset', 'desktop-silent'];

/** 代码内置默认值：UI 与 cordis.patch.yml 都未提供时生效 */
export const DEFAULT_CONFIG = Object.freeze({
  defaultProvider: null,
  defaultModel: null,
  defaultReasoningEffort: null,
  defaultAgentPreset: 'standard',
  autoReuseSession: true,
  reuseMaxIdleMinutes: 0,
  autoCreateWorkspace: false,
  defaultTimeoutSec: 600,
  defaultStallTimeoutSec: 180,
  /** 桌面端挂起权限审批/提问弹窗后提前唤醒编排端的秒数（0 表示关闭，沿用卡死阈值） */
  pendingInputNotifySec: 10,
  /** LLM 流式增量心跳节流秒数（null=跟随卡死阈值对半，0=手动关闭，1~1800=手动自定义） */
  streamHeartbeatSec: null,
  inlineSummaryLimit: 8000,
  /** 在线/离线/非活跃会话状态查询默认附带全量会话上下文（超长复用超长回复自动存盘） */
  includeSessionHistoryDefault: true,
  defaultAccessMode: 'write',
  // 空串表示沿用默认目录 ~/.dsh/live-bridge-reports
  reportDir: '',
  reportFileNameTemplate: DEFAULT_REPORT_FILE_TEMPLATE,
  /** 按工作区分子目录存放报告（<reportDir>/<工作区>/<文件名>） */
  reportGroupByWorkspace: true,
  /** 超长落盘时回传主模型的开头/结尾预览字符数 */
  offloadHeadChars: 3_000,
  offloadTailChars: 3_500,
  /** 落盘报告最多保留份数与会话复用映射最多保留条数 */
  maxReportFiles: 100,
  maxConvMapEntries: 200,
  /** 派发 prompt 时传给 DSH 的客户端时区（IANA） */
  clientTimeZone: 'Asia/Shanghai',
  // 应急兜底：仅在首轮结果命中「可降级」错误分类（限流/额度/鉴权/过载/网络/模型不可用）时，同一会话内切到兜底模型续写一次。
  // provider/model 默认留空表示未配置，未配置即不降级，需用户在设置页显式选择
  fallbackEnabled: true,
  fallbackProvider: null,
  fallbackModel: null,
  fallbackReasoningEffort: 'high',
  /** 桌面端离线时的无界面执行模式：off（关闭）/ sdk-preset（官方无界面 SDK）/ desktop-silent（备选静默启动桌面端） */
  headlessMode: 'off',
  /** 无界面 SDK 子进程全部任务收尾后的空闲自动退出分钟数（释放内存与会话锁） */
  headlessIdleMinutes: 10,
});

/**
 * 字段校验规格：kind 决定规范化方式，min/max 为闭区间。
 */
const FIELD_SPECS = Object.freeze({
  defaultProvider: { kind: 'nullable-string', max: 200 },
  defaultModel: { kind: 'nullable-string', max: 200 },
  defaultReasoningEffort: { kind: 'nullable-enum', values: REASONING_EFFORTS },
  defaultAgentPreset: { kind: 'string', max: 100 },
  autoReuseSession: { kind: 'boolean' },
  reuseMaxIdleMinutes: { kind: 'int', min: 0, max: 525_600 },
  autoCreateWorkspace: { kind: 'boolean' },
  defaultTimeoutSec: { kind: 'int', min: 30, max: 3600 },
  defaultStallTimeoutSec: { kind: 'int', min: 0, max: 3600 },
  pendingInputNotifySec: { kind: 'int', min: 0, max: 3600 },
  streamHeartbeatSec: { kind: 'nullable-int', min: 0, max: 1800 },
  inlineSummaryLimit: { kind: 'int', min: 1000, max: 200_000 },
  includeSessionHistoryDefault: { kind: 'boolean' },
  defaultAccessMode: { kind: 'enum', values: ACCESS_MODES },
  reportDir: { kind: 'report-dir' },
  reportFileNameTemplate: { kind: 'report-file-template' },
  reportGroupByWorkspace: { kind: 'boolean' },
  offloadHeadChars: { kind: 'int', min: 500, max: 50_000 },
  offloadTailChars: { kind: 'int', min: 500, max: 50_000 },
  maxReportFiles: { kind: 'int', min: 10, max: 2_000 },
  maxConvMapEntries: { kind: 'int', min: 20, max: 2_000 },
  clientTimeZone: { kind: 'timezone' },
  // 兜底渠道允许为 null（未配置即不降级）；null / 空串统一归一为空，交由运行时判定「未配置」
  fallbackEnabled: { kind: 'boolean' },
  fallbackProvider: { kind: 'nullable-string', max: 200 },
  fallbackModel: { kind: 'nullable-string', max: 200 },
  // null 表示跟随目标模型默认档位，仅在所选模型无思考等级时使用
  fallbackReasoningEffort: { kind: 'nullable-enum', values: REASONING_EFFORTS },
  headlessMode: { kind: 'enum', values: HEADLESS_MODES },
  headlessIdleMinutes: { kind: 'int', min: 1, max: 120 },
});

/** 全部可配置字段名（顺序即设置页展示顺序的基准） */
export const CONFIG_FIELDS = Object.freeze(Object.keys(FIELD_SPECS));

/** 配置校验失败：issues 逐条给出字段级原因，供设置页直接展示 */
export class ConfigValidationError extends Error {
  constructor(issues) {
    super(issues.join('；'));
    this.name = 'ConfigValidationError';
    this.issues = issues;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 用 Intl 校验 IANA 时区；不依赖外部列表，跟随运行时 ICU 数据 */
function isValidTimeZone(value) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** 规范化单个字段；非法值抛错（不静默裁剪），由调用方决定回退策略 */
export function normalizeField(name, value) {
  const spec = FIELD_SPECS[name];
  if (!spec) throw new Error(`未知配置项 ${name}`);

  switch (spec.kind) {
    case 'boolean': {
      if (typeof value !== 'boolean') throw new Error(`${name} 必须是布尔值`);
      return value;
    }
    case 'int': {
      const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof num !== 'number' || !Number.isFinite(num)) throw new Error(`${name} 必须是数字`);
      const rounded = Math.round(num);
      if (rounded < spec.min || rounded > spec.max) {
        throw new Error(`${name} 必须在 ${spec.min} ~ ${spec.max} 之间（当前 ${rounded}）`);
      }
      return rounded;
    }
    case 'nullable-int': {
      if (value === null) return null;
      const num = typeof value === 'string' ? (value.trim() === '' ? NaN : Number(value)) : value;
      if (typeof num !== 'number' || !Number.isFinite(num)) throw new Error(`${name} 必须是数字或 null`);
      const rounded = Math.round(num);
      if (rounded < spec.min || rounded > spec.max) {
        throw new Error(`${name} 必须在 ${spec.min} ~ ${spec.max} 之间（当前 ${rounded}）或 null`);
      }
      return rounded;
    }
    case 'enum': {
      if (typeof value !== 'string' || !spec.values.includes(value)) {
        throw new Error(`${name} 只能是 ${spec.values.join(' / ')}`);
      }
      return value;
    }
    case 'nullable-enum': {
      if (value === null) return null;
      if (typeof value !== 'string' || !spec.values.includes(value.trim())) {
        throw new Error(`${name} 只能是 ${spec.values.join(' / ')} 或 null`);
      }
      return value.trim();
    }
    case 'nullable-string': {
      if (value === null) return null;
      if (typeof value !== 'string') throw new Error(`${name} 必须是字符串或 null`);
      const trimmed = value.trim();
      if (!trimmed) return null;
      if (trimmed.length > spec.max) throw new Error(`${name} 长度不能超过 ${spec.max} 个字符`);
      return trimmed;
    }
    case 'string': {
      if (typeof value !== 'string') throw new Error(`${name} 必须是字符串`);
      const trimmed = value.trim();
      if (!trimmed) throw new Error(`${name} 不能为空`);
      if (trimmed.length > spec.max) throw new Error(`${name} 长度不能超过 ${spec.max} 个字符`);
      return trimmed;
    }
    case 'report-dir': {
      // 空串合法（表示默认目录）；其余交给命名模块统一校验与归一
      return normalizeReportDir(value);
    }
    case 'report-file-template': {
      return normalizeReportFileNameTemplate(value);
    }
    case 'timezone': {
      if (typeof value !== 'string') throw new Error(`${name} 必须是字符串`);
      const trimmed = value.trim();
      if (!trimmed) return DEFAULT_CONFIG.clientTimeZone;
      if (!isValidTimeZone(trimmed)) {
        throw new Error(`${name}「${trimmed}」不是合法的 IANA 时区（例如 Asia/Shanghai、UTC）`);
      }
      return trimmed;
    }
    default:
      throw new Error(`未实现的字段类型 ${spec.kind}`);
  }
}

/**
 * 计算本轮实际生效的流式保活心跳秒数。
 * 配置为 null 时跟随卡死阈值对半（卡死关闭时回退 90s）；手动数字（含 0 关闭）原样保留。
 */
export function resolveEffectiveStreamHeartbeatSec(streamHeartbeatSec, stallTimeoutSec) {
  if (streamHeartbeatSec !== null && streamHeartbeatSec !== undefined) {
    const manual = Number(streamHeartbeatSec);
    if (Number.isFinite(manual)) {
      return Math.max(0, Math.min(1800, Math.round(manual)));
    }
  }
  const stall = Number(stallTimeoutSec);
  if (Number.isFinite(stall) && stall > 0) {
    return Math.max(1, Math.min(1800, Math.floor(stall / 2)));
  }
  return 90;
}

/**
 * 校验并规范化一份配置对象；未出现的字段沿用 base（缺省为内置默认值）。
 * 未知字段与 port 一律拒绝，避免拼写错误静默失效或越权改监听端口。
 */
export function normalizeConfig(input, base = DEFAULT_CONFIG) {
  if (!isPlainObject(input)) throw new ConfigValidationError(['配置请求体必须是 JSON 对象']);
  const issues = [];
  for (const key of Object.keys(input)) {
    // 旧版设置页可能仍提交该字段，来源现在随每个编排端独立确定。
    if (key === 'defaultSourceHost') continue;
    // 已废弃配置项：本地旧配置文件或旧客户端仍可能携带，静默忽略。
    if (key === 'historyTurnsDefault' || key === 'historyMaxCharsPerTurn') continue;
    if (key === 'port') {
      issues.push('监听端口 port 只能由 cordis.patch.yml 控制，设置页仅只读展示');
    } else if (!FIELD_SPECS[key]) {
      issues.push(`未知配置项 ${key}`);
    }
  }
  const result = { ...DEFAULT_CONFIG };
  for (const name of CONFIG_FIELDS) {
    if (!Object.hasOwn(input, name)) {
      result[name] = base[name] ?? DEFAULT_CONFIG[name];
      continue;
    }
    try {
      result[name] = normalizeField(name, input[name]);
    } catch (err) {
      issues.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (issues.length > 0) throw new ConfigValidationError(issues);
  return result;
}

/** 读取持久化配置；文件缺失返回 exists=false，解析失败返回 error 且 raw=null */
export function readStoredConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE_PATH)) return { exists: false, raw: null, error: null };
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE_PATH, 'utf8'));
    if (!isPlainObject(parsed)) {
      return { exists: true, raw: null, error: '配置文件内容不是 JSON 对象，已忽略' };
    }
    return { exists: true, raw: parsed, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { exists: true, raw: null, error: `读取配置文件失败（${msg}），已忽略` };
  }
}

/**
 * 原子写入配置：先写临时文件再 rename，避免读到半截 JSON。
 * 跨文件系统（macOS 常见：临时目录与目标不同卷）rename 会抛 EXDEV，此时降级为 copyFile + unlink。
 */
export function writeStoredConfig(config) {
  const dir = path.dirname(CONFIG_FILE_PATH);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${CONFIG_FILE_PATH}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmpPath, CONFIG_FILE_PATH);
    } catch (err) {
      if (err?.code !== 'EXDEV') throw err;
      // 跨卷：复制内容后删除临时文件，语义等价且不残留
      fs.copyFileSync(tmpPath, CONFIG_FILE_PATH);
      fs.unlinkSync(tmpPath);
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 临时文件清理失败不影响主流程报错
    }
    throw err;
  }
}

/** 删除持久化配置（恢复默认）；返回是否真的删除了文件 */
export function clearStoredConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE_PATH)) return false;
    fs.unlinkSync(CONFIG_FILE_PATH);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`删除配置文件失败：${msg}`);
  }
}

/**
 * 按「UI 持久化 > cordis.patch.yml > 内置默认」解析当前生效配置。
 * 任一层非法字段只回退该字段并记入 issues，绝不让坏配置阻断桥接启动。
 * @param {Record<string, unknown>} patchConfig cordis.patch.yml 中本插件的 config
 * @returns {{config: Record<string, unknown>, sources: Record<string, string>, storedExists: boolean, storedPath: string, issues: string[]}}
 */
export function resolveEffectiveConfig(patchConfig = {}) {
  const config = { ...DEFAULT_CONFIG };
  const sources = {};
  for (const name of CONFIG_FIELDS) sources[name] = 'default';
  const issues = [];

  if (isPlainObject(patchConfig)) {
    for (const name of CONFIG_FIELDS) {
      if (!Object.hasOwn(patchConfig, name)) continue;
      try {
        config[name] = normalizeField(name, patchConfig[name]);
        sources[name] = 'patch';
      } catch (err) {
        issues.push(`cordis.patch.yml 的 ${err instanceof Error ? err.message : String(err)}，已回退默认值`);
      }
    }
  }

  const stored = readStoredConfig();
  if (stored.error) issues.push(stored.error);
  if (stored.raw) {
    for (const name of CONFIG_FIELDS) {
      if (!Object.hasOwn(stored.raw, name)) continue;
      try {
        config[name] = normalizeField(name, stored.raw[name]);
        sources[name] = 'ui';
      } catch (err) {
        issues.push(`配置文件的 ${err instanceof Error ? err.message : String(err)}，已回退上一优先级取值`);
      }
    }
  }

  return { config, sources, storedExists: stored.exists, storedPath: CONFIG_FILE_PATH, issues };
}

/**
 * 校验并保存 UI 配置：请求体未出现的字段沿用当前 UI 持久化值（没有则取默认值）。
 * @param {unknown} body 设置页 PUT 的请求体
 * @returns {Record<string, unknown>} 落盘后的完整配置
 */
export function saveStoredConfig(body) {
  const stored = readStoredConfig();
  const base = { ...DEFAULT_CONFIG };
  if (stored.raw) {
    for (const name of CONFIG_FIELDS) {
      if (!Object.hasOwn(stored.raw, name)) continue;
      try {
        base[name] = normalizeField(name, stored.raw[name]);
      } catch {
        // 既有非法值不阻断本次保存：请求体未覆盖该字段时按默认值落盘
      }
    }
  }
  const next = normalizeConfig(body, base);
  writeStoredConfig(next);
  return next;
}
