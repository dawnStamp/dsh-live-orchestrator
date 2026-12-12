const READ_ONLY_PROTOCOL = [
  '',
  '---',
  '【只读模式约束（accessMode=read-only）】',
  '本次任务以只读并发模式执行，严禁新建、编辑、删除或重命名任何文件，严禁执行 git commit / 构建写入 / 数据修改等任何带副作用的命令，仅允许代码检索、阅读、分析与汇报。',
].join('\n');

/** 兼容旧 MCP 已在协同执行纪律之前附加只读提示的任务。 */
export function withAccessProtocol(text, mode) {
  if (mode !== 'read-only' || text.includes(READ_ONLY_PROTOCOL)) return text;
  return text + READ_ONLY_PROTOCOL;
}
