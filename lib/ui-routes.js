/**
 * dsh-live-bridge 设置页同源接口
 *
 * 作用：把设置页需要的读写与维护操作挂到 DSH 桌面端自身的 webServer 上（前缀
 * `/api/dsh-live-bridge`），复用 DSH 的同源与登录鉴权，
 * 不额外开放端口；所有路由随 `ctx.effect` 清理注销，避免 HMR 重载后重复注册。
 */

import { ConfigValidationError } from './config-store.js';

/** 设置页接口统一前缀（与本机 127.0.0.1:24810 桥接服务相互独立） */
const PREFIX = '/api/dsh-live-bridge';

/** 设置页请求体上限：配置与维护指令都很小，防止异常大包占用内存 */
const MAX_BODY_BYTES = 256 * 1024;

/** 0.2.3 起宿主在路由前鉴权。设置页能改写本机配置，仅允许已认证的所有者访问。 */
function settingsRejection(ctx, req, peer) {
  if (peer != null) {
    if (peer.principal?.kind !== 'owner') return 403;
    return peer.signal?.aborted ? 401 : undefined;
  }
  // 0.2.2 的处理器只有 req/res；新版宿主不再强依赖 connection，按需安全读取。
  try {
    const connection = ctx?.get?.('connection') ?? ctx?.connection;
    if (typeof connection?.requestRejection !== 'function') return 503;
    const status = connection.requestRejection(req);
    return status === undefined || status === 401 || status === 403 ? status : 503;
  } catch {
    return 503;
  }
}

/** 统一输出 JSON 响应（UTF-8、禁用缓存，避免设置页读到旧配置） */
function send(res, status, body) {
  if (res.destroyed) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/** 读取 JSON 请求体；空体视为 {}（POST 维护指令允许不带体） */
async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error('请求内容过大');
      error.name = 'Http413Error';
      throw error;
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    const error = new Error('请求须为 JSON');
    error.name = 'Http415Error';
    throw error;
  }
  return JSON.parse(raw);
}

/**
 * 注册设置页全部路由。
 * @param {any} ctx 已注入 webServer 的插件上下文
 * @param {object} api 由 lib/index.js 提供的实现集合（getState/readConfig/saveConfig/resetConfig/cancelTask/clearConvMap/clearReports）
 * @returns {() => void} 注销全部路由的清理函数
 */
export function registerUiRoutes(ctx, api) {
  const disposers = [];

  const register = (path, methods, handler) => {
    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: `${PREFIX}/${path}`,
        auth: 'required',
        handler: async (req, res, peer) => {
          const status = settingsRejection(ctx, req, peer);
          if (status !== undefined) {
            send(res, status, { ok: false, error: status === 503 ? 'DSH 设置页鉴权服务不可用' : '无权访问 dsh-live-bridge 设置接口' });
            return;
          }
          if (!req.method || !methods.includes(req.method)) {
            res.setHeader('allow', methods.join(', '));
            send(res, 405, { ok: false, error: '请求方法不支持' });
            return;
          }
          const controller = new AbortController();
          const cancel = () => controller.abort();
          req.once('aborted', cancel);
          res.once('close', cancel);
          try {
            const body = req.method === 'GET' ? undefined : await readJsonBody(req);
            const result = await handler(body, controller.signal, req.method);
            if (!controller.signal.aborted) send(res, 200, result);
          } catch (error) {
            if (controller.signal.aborted) return;
            const name = error instanceof Error ? error.name : '';
            if (error instanceof ConfigValidationError) {
              send(res, 422, { ok: false, error: error.message, issues: error.issues });
              return;
            }
            const status =
              name === 'HostValidationError' ? 422 : name === 'Http415Error' ? 415 : name === 'Http413Error' ? 413 : name === 'NotFoundError' ? 404 : error instanceof SyntaxError ? 400 : 500;
            const message = error instanceof SyntaxError ? 'JSON 格式无效' : error instanceof Error ? error.message : '操作失败';
            send(res, status, { ok: false, error: message });
          } finally {
            req.removeListener('aborted', cancel);
            res.removeListener('close', cancel);
          }
        },
      }),
    );
  };

  register('state', ['GET'], () => api.getState());
  register('config', ['GET', 'PUT'], (body, _signal, method) => (method === 'GET' ? api.readConfig() : api.saveConfig(body)));
  register('config/reset', ['POST'], () => api.resetConfig());
  register('cancel', ['POST'], (body) => api.cancelTask(body));
  register('clear-conv-map', ['POST'], () => api.clearConvMap());
  register('clear-reports', ['POST'], () => api.clearReports());
  register('open-reports-dir', ['POST'], (body) => api.openReportsDir(body));
  register('hosts', ['GET'], () => api.getHosts());
  register('hosts/install', ['POST'], (body) => api.installHost(body));
  register('hosts/uninstall', ['POST'], (body) => api.uninstallHost(body));

  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}
