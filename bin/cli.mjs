#!/usr/bin/env node
/**
 * dsh-live-orchestrator 命令行入口
 *
 * 用法：
 *   node bin/cli.mjs status
 *   node bin/cli.mjs install <antigravity|agy|codex|all> [--timeout 600] [--url http://127.0.0.1:24810]
 *   node bin/cli.mjs uninstall <antigravity|agy|codex|all>
 *   node bin/cli.mjs mcp
 */

import { spawn } from 'node:child_process';
import { getHostStatuses, getServerEntryPath, installHost, uninstallHost } from '../lib/host-installer.js';

function parseFlag(args, name, fallback) {
  const idx = args.indexOf(name);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : fallback;
}

const [, , cmd = 'status', target = 'all', ...rest] = process.argv;

if (cmd === 'mcp') {
  const child = spawn(process.execPath, [getServerEntryPath()], { stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 0));
} else if (cmd === 'status') {
  console.log(`MCP Server: ${getServerEntryPath()}`);
  for (const h of getHostStatuses()) {
    const mcpState = h.mcpInstalled ? (h.mcpUpToDate ? '已接入' : '需更新路径') : '未接入';
    const skillState = h.skillInstalled ? '已安装' : '未安装';
    console.log(`- ${h.name}: MCP=${mcpState}, Skill=${skillState}, 配置=${h.configPath}`);
  }
} else if (cmd === 'install') {
  const bridgeUrl = parseFlag(rest, '--url', '');
  const timeoutSec = Number(parseFlag(rest, '--timeout', '600')) || 600;
  const res = installHost(target, { ...(bridgeUrl ? { bridgeUrl } : {}), timeoutSec });
  for (const action of res.actions) console.log(`• ${action}`);
  console.log('完成！请重启对应客户端并新开会话生效。');
} else if (cmd === 'uninstall') {
  const res = uninstallHost(target);
  for (const action of res.actions) console.log(`• ${action}`);
  console.log('已移除。');
} else {
  console.error('用法: dsh-live-orchestrator <status|install|uninstall|mcp> [antigravity|agy|codex|all]');
  process.exit(1);
}
