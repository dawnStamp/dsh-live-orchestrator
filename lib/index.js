/**
 * dsh-live-bridge（Cordis 插件主入口）
 *
 * 作用：在 DSH 桌面端进程内启动仅监听 127.0.0.1 的轻量 HTTP 桥接服务，
 * 并通过同源 webServer 挂载原生设置页接口。具体职责按模块拆分至：
 * - `lib/dsh-adapter.js`：DSH 宿主服务适配、版本探测、MCP 与 Skill 发现
 * - `lib/session-manager.js`：来源标题规范化、会话复用映射与目录写锁
 * - `lib/report-store.js`：超长输出落盘、报告目录统计/维护与 Git 审计
 * - `lib/workspace-baseline.js`：工作区基线采集、本轮变更归类与仅本轮 diff 统计
 * - `lib/task-service.js`：共享任务服务（参数解析、写锁、基线、taskId 注册表、幂等与按任务查询/取消）
 * - `lib/turn-executor.js`：轮次追踪、心跳/待审批/卡死检测与应急兜底重试
 * - `lib/http-routes.js`：loopback HTTP 鉴权、端口发现与路由分发
 * - `lib/ui-routes.js`：设置页同源接口与宿主鉴权
 *
 * 安全设计：
 * - 强制仅绑定 127.0.0.1；除匿名极简 /health 外全部校验 ~/.dsh/.live-bridge-token Bearer 令牌；
 * - 设置页接口复用 DSH webServer 同源与宿主鉴权，全程零第三方 npm 依赖。
 */

import http from 'node:http';
import { installQuestionBridge } from './question-bridge.js';
import {
  CONFIG_FILE_PATH,
  clearStoredConfig,
  resolveEffectiveConfig,
  saveStoredConfig,
} from './config-store.js';
import { registerUiRoutes } from './ui-routes.js';
import {
  getHostStatuses,
  getServerEntryPath,
  installHost,
  uninstallHost,
} from './host-installer.js';
import { createDshAdapter } from './dsh-adapter.js';
import { reconcileHeadlessHandoffs } from './headless-handoff.js';
import {
  CONV_SESSION_MAP_PATH,
  clearConvMapFile,
  loadConvSessionMap,
  normalizeReasoningEffort,
} from './session-manager.js';
import { clearReportFiles, collectReportStats, openReportsDir } from './report-store.js';
import {
  auditDefaultModelSelection,
  auditFallbackModelSelection,
  cancelTrackedTask,
  initStreamActivityMonitor,
  refreshTrackerActivity,
} from './turn-executor.js';
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  clearRuntimeFile,
  createBridgeRequestHandler,
  ensureLocalToken,
  writeRuntimeFile,
} from './http-routes.js';

/** 插件在 Cordis 中的稳定名称 */
export const name = 'dsh-live-orchestrator';

/** 声明依赖的 DSH 桌面端核心原生服务（仅保留实际调用的必需服务，降低宿主升级破坏面） */
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'llm'];

/** 插件当前版本号（与 package.json 保持一致，每次发版同步递增） */
const BRIDGE_VERSION = '1.1.0';

/**
 * Cordis 插件主入口：装配各模块，在 DSH 桌面端进程内启动 loopback HTTP 桥并绑定生命周期自动清理。
 */
export function apply(ctx, config = {}) {
  const host = DEFAULT_HOST;
  const preferredPort = Number.isInteger(config.port) && config.port > 0 ? config.port : DEFAULT_PORT;
  let activePort = preferredPort;
  const token = ensureLocalToken();
  const logger = ctx.logger;
  const sessionTrackers = new Map();
  const streamMonitor = initStreamActivityMonitor(ctx, sessionTrackers);
  if (!streamMonitor.available) {
    logger?.warn?.(
      `[dsh-live-bridge] 流式活动监听不可用，卡死判定仅依据会话/子代理/Job 进展${streamMonitor.reason ? `：${streamMonitor.reason}` : ''}`,
    );
  }
  const questionListenerRegistered = installQuestionBridge(ctx, sessionTrackers, logger);
  const pendingWriteCwds = new Map();
  const dshAdapter = createDshAdapter(ctx);

  // 热生效配置：设置页保存/重置后立即重新解析，无需重启 DSH
  let runtime = resolveEffectiveConfig(config);
  const getCfg = () => runtime.config;
  const reloadRuntimeConfig = () => {
    runtime = resolveEffectiveConfig(config);
    for (const issue of runtime.issues) logger?.warn?.(`[dsh-live-bridge] 配置回退：${issue}`);
    return runtime;
  };
  for (const issue of runtime.issues) logger?.warn?.(`[dsh-live-bridge] 配置回退：${issue}`);

  /**
   * 应用「仅限本次会话」的模型/推理强度覆写。
   * UI 默认配置仅在新建会话时生效；续聊默认沿用该会话当前模型，仅单次显式传参才覆写。
   */
  async function applyModelOverride(agent, body, { applyDefaults }) {
    const cfg = getCfg();
    const explicit = {
      provider: typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : null,
      model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null,
      reasoningEffort: normalizeReasoningEffort(body.reasoningEffort),
    };
    const target = applyDefaults
      ? {
          provider: explicit.provider ?? cfg.defaultProvider,
          model: explicit.model ?? cfg.defaultModel,
          reasoningEffort: explicit.reasoningEffort ?? cfg.defaultReasoningEffort,
        }
      : explicit;
    try {
      await dshAdapter.applySessionModelOverride(agent, target);
      return null;
    } catch (error) {
      const msg = `模型/推理强度覆写失败，已沿用会话当前设置: ${error instanceof Error ? error.message : String(error)}`;
      logger?.warn?.(`dsh-live-bridge ${msg}`);
      return msg;
    }
  }

  /** 结合实时模型目录生成配置问题清单 */
  async function collectConfigIssues(cfg) {
    const issues = [...runtime.issues];
    try {
      const models = await dshAdapter.readModelCatalog();
      const modelIssue = auditDefaultModelSelection(cfg, models);
      if (modelIssue) issues.push(modelIssue);
      const fallbackIssue = auditFallbackModelSelection(cfg, models);
      if (fallbackIssue) issues.push(fallbackIssue);
    } catch {
      // 模型目录读取失败时只保留配置层问题，不误报失效模型
    }
    return issues;
  }

  /** 聚合设置页实时状态（模型目录、预设、MCP、Skill、活跃任务、写锁、报告与映射统计） */
  async function buildUiState() {
    const cfg = getCfg();
    const versionInfo = dshAdapter.getVersionStatus();
    const activeTrackers = [...sessionTrackers.values()].filter((t) => t.state === 'RUNNING');
    const activeTasks = activeTrackers.map((t) => {
      const { idleMs, stalled, waitingInput, pendingInputMs, activeSubagents, activeJobs, pendingInputs } =
        refreshTrackerActivity(t);
      return {
        sessionId: t.sessionId,
        title: t.title,
        cwd: t.cwd,
        accessMode: t.accessMode,
        agentPreset: t.agentPreset,
        sourceConversationId: t.sourceConversationId,
        elapsedMs: Date.now() - t.startedAt,
        idleSec: Math.round(idleMs / 1000),
        stalled,
        waitingInput,
        pendingInputSec: pendingInputMs > 0 ? Math.round(pendingInputMs / 1000) : 0,
        activeSubagentCount: activeSubagents.length,
        activeJobCount: activeJobs.length,
        pendingInputCount: pendingInputs.length,
      };
    });
    const cwdLocks = activeTasks
      .filter((t) => t.accessMode === 'write' && t.cwd)
      .map((t) => ({
        cwd: t.cwd,
        sessionId: t.sessionId,
        title: t.title,
        elapsedMs: t.elapsedMs,
        idleSec: t.idleSec,
        stalled: t.stalled,
      }));

    let models = null;
    let modelsError = null;
    try {
      models = await dshAdapter.readModelCatalog();
    } catch (err) {
      modelsError = err instanceof Error ? err.message : String(err);
    }

    const presetInfo = await dshAdapter.readAgentPresets();
    const desktopDefaultModel = dshAdapter.getDesktopDefaultModel();
    const skills = await dshAdapter.discoverInstalledSkills({ presetId: cfg.defaultAgentPreset });

    const modelIssue = auditDefaultModelSelection(cfg, models);
    const fallbackIssue = auditFallbackModelSelection(cfg, models);
    const extraIssues = [modelIssue, fallbackIssue].filter(Boolean);
    const configIssues = extraIssues.length > 0 ? [...runtime.issues, ...extraIssues] : runtime.issues;

    return {
      ok: true,
      bridge: {
        name: 'dsh-live-orchestrator',
        version: BRIDGE_VERSION,
        host,
        port: activePort,
        listenUrl: `http://${host}:${activePort}`,
      },
      serverPath: getServerEntryPath(),
      hosts: getHostStatuses(),
      dsh: {
        version: versionInfo.dshVersion,
        minVersion: versionInfo.minVersion,
        testedMaxVersion: versionInfo.testedMaxVersion,
        versionNotice: versionInfo.versionNotice,
      },
      config: cfg,
      configSources: runtime.sources,
      configFile: { path: CONFIG_FILE_PATH, exists: runtime.storedExists },
      configIssues,
      models,
      modelsError,
      desktopDefaultModel,
      presets: presetInfo.presets,
      presetsError: presetInfo.error,
      presetsSource: presetInfo.source,
      presetsDefaultId: presetInfo.defaultPresetId,
      mcpServers: dshAdapter.discoverConfiguredMcpServers(),
      skills,
      activeTasks,
      cwdLocks,
      reports: collectReportStats(cfg),
      convMap: { path: CONV_SESSION_MAP_PATH, count: loadConvSessionMap().length },
      workspaces: dshAdapter.listWorkspaces(),
    };
  }

  /** 设置页接口实现集合（统一由 ui-routes.js 做同源鉴权与响应封装） */
  const uiApi = {
    getState: () => buildUiState(),
    readConfig: () => {
      const snapshot = reloadRuntimeConfig();
      return {
        ok: true,
        config: snapshot.config,
        sources: snapshot.sources,
        file: { path: CONFIG_FILE_PATH, exists: snapshot.storedExists },
        issues: snapshot.issues,
      };
    },
    saveConfig: async (body) => {
      const saved = saveStoredConfig(body);
      const snapshot = reloadRuntimeConfig();
      return {
        ok: true,
        config: snapshot.config,
        sources: snapshot.sources,
        file: { path: CONFIG_FILE_PATH, exists: snapshot.storedExists },
        issues: await collectConfigIssues(snapshot.config),
        saved,
      };
    },
    resetConfig: async () => {
      const removed = clearStoredConfig();
      const snapshot = reloadRuntimeConfig();
      return {
        ok: true,
        removed,
        config: snapshot.config,
        sources: snapshot.sources,
        file: { path: CONFIG_FILE_PATH, exists: snapshot.storedExists },
        issues: await collectConfigIssues(snapshot.config),
      };
    },
    cancelTask: (body) => cancelTrackedTask(dshAdapter, sessionTrackers, body?.sessionId),
    clearConvMap: () => clearConvMapFile(),
    clearReports: () => clearReportFiles(getCfg()),
    openReportsDir: (body) => openReportsDir(getCfg(), body),
    getHosts: () => ({ ok: true, serverPath: getServerEntryPath(), hosts: getHostStatuses() }),
    installHost: (body) => installHost(body?.host, { timeoutSec: getCfg().defaultTimeoutSec }),
    uninstallHost: (body) => uninstallHost(body?.host),
  };

  // 设置页接口按需注入：0.2.3+ 仅依赖 webServer，0.2.2 回退分支按需读取 connection
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (uiCtx) => {
      uiCtx.effect(() => registerUiRoutes(uiCtx, uiApi), 'dsh-live-bridge: 设置页同源接口');
    });
  } else if (ctx.get('webServer')) {
    ctx.effect(() => registerUiRoutes(ctx, uiApi), 'dsh-live-bridge: 设置页同源接口');
  } else {
    logger?.warn?.('dsh-live-bridge 未检测到 webServer，设置页接口未挂载（桥接服务不受影响）');
  }

  const requestHandler = createBridgeRequestHandler({
    ctx,
    dshAdapter,
    bridgeVersion: BRIDGE_VERSION,
    questionListenerRegistered,
    host,
    getActivePort: () => activePort,
    token,
    getCfg,
    sessionTrackers,
    pendingWriteCwds,
    applyModelOverride,
    logger,
  });
  const server = http.createServer(requestHandler);

  let closed = false;
  let retryTimer = null;
  let listenAttempts = 0;
  let usedEphemeralFallback = false;

  server.on('listening', () => {
    const addr = server.address();
    if (addr && typeof addr === 'object' && Number.isInteger(addr.port) && addr.port > 0) {
      activePort = addr.port;
    }
    writeRuntimeFile({
      host,
      port: activePort,
      preferredPort,
      url: `http://${host}:${activePort}`,
      pid: process.pid,
      version: BRIDGE_VERSION,
      startedAt: new Date().toISOString(),
    });
    const cfg = getCfg();
    logger?.info?.(
      `dsh-live-bridge v${BRIDGE_VERSION} 已就绪: http://${host}:${activePort} (仅限本机, defaultPreset=${cfg.defaultAgentPreset}, defaultReasoningEffort=${cfg.defaultReasoningEffort ?? 'inherit'}, pendingInputNotify=${cfg.pendingInputNotifySec}s, stallTimeout=${cfg.defaultStallTimeoutSec}s, inlineLimit=${cfg.inlineSummaryLimit}, dsh=${dshAdapter.getVersionStatus().dshVersion || 'unknown'})`,
    );
    // 桌面端上线后异步安全交接无界面 SDK 登记的已释放会话，不阻塞启动
    void reconcileHeadlessHandoffs(ctx, dshAdapter, { logger }).then((summary) => {
      if (summary.processed > 0 || summary.deferred > 0) {
        logger?.info?.(
          `[dsh-live-bridge] 无界面会话交接检查完成: 已交接 ${summary.processed} 条, 仍由 SDK 持有延后 ${summary.deferred} 条, 失败 ${summary.failed} 条`,
        );
      }
    }).catch(() => {});
  });

  // 支持 HMR 热重载短暂占用重试，若首选端口仍被其他进程占用则自动漂移至系统分配的空闲端口
  const tryListen = (targetPort = preferredPort) => {
    if (closed) return;
    if (targetPort !== 0) listenAttempts += 1;
    server.listen(targetPort, host);
  };

  server.on('error', (err) => {
    if (!closed && err?.code === 'EADDRINUSE') {
      if (listenAttempts < 5) {
        logger?.warn?.(
          `dsh-live-bridge 端口 ${host}:${preferredPort} 暂被占用（HMR 重载常见），250ms 后重试 (${listenAttempts}/5)...`,
        );
        retryTimer = setTimeout(() => tryListen(preferredPort), 250);
        return;
      }
      if (!usedEphemeralFallback) {
        usedEphemeralFallback = true;
        logger?.warn?.(`dsh-live-bridge 首选端口 ${host}:${preferredPort} 持续被占用，自动回退至系统分配的空闲端口`);
        tryListen(0);
        return;
      }
    }
    logger?.warn?.(`dsh-live-bridge HTTP 服务监听失败 (${host}:${activePort}): ${err.message}`);
  });

  tryListen(preferredPort);

  // 随 Cordis 插件卸载/HMR 异步等待端口完全释放，防止热重载 EADDRINUSE 竞态
  ctx.effect(
    () => async () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      streamMonitor?.dispose?.();
      for (const tr of sessionTrackers.values()) {
        if (tr.heartbeatTimer) {
          clearInterval(tr.heartbeatTimer);
          tr.heartbeatTimer = null;
        }
        tr.question?.settle(null);
        tr.stallWaiters?.clear?.();
      }
      sessionTrackers.clear();
      pendingWriteCwds.clear();
      clearRuntimeFile(process.pid, activePort);
      await new Promise((resolve) => {
        try {
          if (server.listening) {
            server.close(() => resolve());
            server.closeAllConnections?.();
          } else {
            resolve();
          }
        } catch {
          resolve();
        }
      });
    },
    'dsh-live-bridge.http-server',
  );
}

export default { name, inject, apply };
