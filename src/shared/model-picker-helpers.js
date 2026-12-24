/**
 * ModelPicker 纯解析逻辑（零 React/DOM 依赖，供前端组件与 Node 契约测试共用）。
 */

/** 读取模型支持的推理档位列表 */
export function effortOptionsOf(entry) {
  return entry?.reasoning?.efforts ?? [];
}

/**
 * 解析模型徽标文案：新版 DSH 的 badge 是 `{ text, tone }`，text 可为多语言映射；
 * 旧版直接给字符串。统一收敛为可安全渲染的字符串，避免 React 渲染对象导致白屏。
 */
export function badgeTextOf(badge, localeOverride = undefined) {
  if (typeof badge === 'string') return badge.trim() || undefined;
  if (!badge || typeof badge !== 'object') return undefined;
  const text = badge.text;
  if (typeof text === 'string') return text.trim() || undefined;
  if (!text || typeof text !== 'object') return undefined;
  const rawLocale =
    typeof localeOverride === 'string'
      ? localeOverride
      : typeof navigator !== 'undefined' && typeof navigator.language === 'string'
        ? navigator.language
        : '';
  const locale = rawLocale.trim().toLowerCase();
  for (const key of [locale, locale.split('-')[0], 'zh', 'en']) {
    if (!key) continue;
    const value = text[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  for (const value of Object.values(text)) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** 在模型目录中按渠道 ID 与模型 ID 查找条目 */
export function findModel(groupId, modelId, catalog) {
  if (!groupId || !modelId || !catalog || !Array.isArray(catalog.groups)) return undefined;
  return catalog.groups.find((group) => group.id === groupId)?.models.find((entry) => entry.id === modelId);
}

/** 档位展示名优先取目录里的 name，取不到回退 id 原文 */
export function effortLabel(entry, effortId) {
  if (!effortId) return null;
  const option = effortOptionsOf(entry).find((item) => item.id === effortId);
  return option?.name || effortId;
}

/** 按关键词过滤渠道与模型分组：命中渠道名/ID 时保留整组，否则只保留命中的模型 */
export function filterModelGroups(groups, query) {
  const list = Array.isArray(groups) ? groups : [];
  const keyword = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!keyword) return list;
  const matched = [];
  for (const group of list) {
    const groupHit =
      String(group?.name || '').toLowerCase().includes(keyword) ||
      String(group?.id || '').toLowerCase().includes(keyword);
    const models = groupHit
      ? group.models
      : (group.models || []).filter(
          (entry) =>
            String(entry?.name || '').toLowerCase().includes(keyword) ||
            String(entry?.id || '').toLowerCase().includes(keyword),
        );
    if (models.length > 0) matched.push({ ...group, models });
  }
  return matched;
}
