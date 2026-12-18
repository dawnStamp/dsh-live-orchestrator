import { fork, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DSH_HOME_PATH } from './shared.mjs';

const desktopCli = process.env.CODEX_APP_RUNTIME_CLI_PATH?.trim();
const cli = desktopCli || 'codex';
const isDesktop = Boolean(desktopCli) ||
  process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE?.trim() === 'Codex Desktop';
const thread = process.env.CODEX_THREAD_ID?.trim();
const cliOptions = { windowsHide: true, encoding: 'utf8', timeout: 15_000, cwd: DSH_HOME_PATH };

export function startCodexWait(sessionId, taskId = '') {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(thread || '') ||
      !/^[\w-]{1,160}$/.test(sessionId)) {
    throw new Error('缺少有效的 CODEX_THREAD_ID 或 DSH 会话 ID');
  }
  if (taskId && !/^[\w-]{1,160}$/.test(taskId)) {
    throw new Error('任务 ID 格式无效');
  }
  const dir = path.join(DSH_HOME_PATH, 'codex-wait');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const help = spawnSync(cli, ['queue', '--help'], cliOptions);
  const requiredOptions = isDesktop ? ['--thread', '--message'] : ['--thread', '--message', '--resume'];
  if (help.status !== 0 || !requiredOptions.every(option => help.stdout.includes(option))) {
    throw new Error(`当前 Codex CLI 不支持所需的 queue 参数（${requiredOptions.join('、')}）或无法启动`);
  }

  const receipt = path.join(dir, `${thread}-${sessionId}.json`);
  const lock = receipt + '.pid';
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const pid = Number(readFileSync(lock, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('等待进程锁无效');
    try {
      process.kill(pid, 0);
    } catch (check) {
      if (check.code !== 'ESRCH') throw check;
      throw new Error(`上次等待进程已退出，请检查残留锁 ${lock}`);
    }
    console.log(`CODEX_WAIT: ACTIVE\nPID: ${pid}\nRECEIPT: ${receipt}`);
    return;
  }

  // 独立进程不占用宿主的输出管道，收到就绪消息后才结束派单轮次。
  return new Promise((resolve, reject) => {
    const child = fork(
      new URL('./wait.mjs', import.meta.url),
      [sessionId, ...(taskId ? ['--task-id', taskId] : []), '--codex'],
      {
        detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    );
    const timer = setTimeout(() => {
      child.kill();
      failed();
    }, 10_000);
    function failed() {
      clearTimeout(timer);
      reject(new Error('Codex 后台等待进程未就绪'));
    }
    child.once('error', failed);
    child.once('exit', failed);
    child.once('message', () => {
      clearTimeout(timer);
      child.removeListener('exit', failed);
      if (child.connected) child.disconnect();
      child.unref();
      console.log(`CODEX_WAIT: STARTED\nPID: ${child.pid}\nRECEIPT: ${receipt}`);
      resolve();
    });
    child.send({ receipt });
  }).catch((err) => {
    unlinkSync(lock);
    throw err;
  });
}

export function runCodexWait(sessionId, poll, taskId = '') {
  process.once('message', async ({ receipt }) => {
    const lock = receipt + '.pid';
    const record = (state, status, details = {}) => writeFileSync(receipt, JSON.stringify({
      state, status, sessionId, ...(taskId ? { taskId } : {}), pid: process.pid, updatedAt: new Date().toISOString(), ...details,
    }) + '\n', { mode: 0o600 });
    writeFileSync(lock, String(process.pid));
    record('WAITING', 'RUNNING');
    process.send('ready');
    try {
      let afterInputId;
      for (;;) {
        let status = 'WAIT_FAILED';
        let inputId;
        try {
          const result = await poll(Infinity, afterInputId);
          const taskMatches = !taskId || result.taskId === taskId;
          if (result.sessionId === sessionId && taskMatches && (!result.sourceConversationId || result.sourceConversationId === thread)
              && ['DONE', 'ERROR', 'CANCELLED', 'STALLED', 'NEED_INPUT', 'WAITING_INPUT'].includes(result.status)) {
            status = result.status;
            if (status === 'WAITING_INPUT') inputId = result.inputId;
          }
        } catch {
          // 桥接服务不可用时也唤醒原线程，避免静默丢失任务。
        }
        // 通知只包含受限标识符和固定指令，问题与报告通过鉴权接口读取。
        const hint = status === 'WAITING_INPUT' && inputId
          ? '用 dsh_status 核对当前问题。若 CAN_ANSWER 为 true，按原授权用 dsh_answer 作答。后台仍在监听，勿重复注册。'
          : '请用 dsh_status 核对该会话并按原任务授权处理，不要重复派单。';
        const message = `[DSH 后台通知] SESSION_ID: ${sessionId} STATUS: ${status}。${hint}`;
        const args = ['queue', '--thread', thread, '--message', message];
        // 桌面端会自行消费队列，非桌面场景仍由 CLI 尝试恢复线程。
        if (!isDesktop) args.push('--resume');
        const result = spawnSync(cli, args, cliOptions);
        const warning = result.stderr?.trim() || /warn|failed/i.test(result.stdout);
        const state = result.status !== 0 ? 'QUEUE_FAILED' : warning ? 'QUEUE_WARNING' : 'QUEUED';
        const diagnostic = result.error?.message || result.stderr?.trim() || result.stdout?.trim() || '';
        const warningPreview = diagnostic.replace(/Bearer\s+\S+|(?:token|secret|password|api[_-]?key)\s*[:=]\s*\S+/gi, '[redacted]').slice(0, 500);
        record(state, status, {
          inputId, exitCode: result.status,
          ...(state !== 'QUEUED' && warningPreview ? { warning: warningPreview } : {}),
        });
        if (!inputId) break;
        afterInputId = inputId;
      }
    } finally {
      unlinkSync(lock);
    }
  });
}
