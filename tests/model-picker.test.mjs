import test from 'node:test';
import assert from 'node:assert/strict';

import {
  badgeTextOf,
  effortLabel,
  effortOptionsOf,
  filterModelGroups,
  findModel,
} from '../src/shared/model-picker-helpers.js';

test('badgeTextOf 兼容 DSH 0.2.x 字符串徽标与 0.3.0-rc.2+ 对象/多语言徽标且不抛出', () => {
  // 旧版字符串徽标
  assert.equal(badgeTextOf('Beta'), 'Beta');
  assert.equal(badgeTextOf('  New  '), 'New');
  assert.equal(badgeTextOf('   '), undefined);

  // 新版 { text: string, tone } 徽标
  assert.equal(badgeTextOf({ text: '推荐', tone: 'accent' }), '推荐');
  assert.equal(badgeTextOf({ text: '  ', tone: 'info' }), undefined);

  // 新版多语言映射 { text: { zh, en, ... }, tone }
  const i18nBadge = { text: { zh: '最新', en: 'Latest', 'zh-cn': '简体最新' }, tone: 'info' };
  assert.equal(badgeTextOf(i18nBadge, 'zh-CN'), '简体最新');
  assert.equal(badgeTextOf(i18nBadge, 'en-US'), 'Latest');
  // 未知语言按 zh -> en 回退
  assert.equal(badgeTextOf(i18nBadge, 'ja-JP'), '最新');
  // 仅包含其他语言键时回退首个有效字符串
  assert.equal(badgeTextOf({ text: { fr: 'Nouveau' }, tone: 'info' }, 'de-DE'), 'Nouveau');

  // 异常或空值安全返回 undefined，确保 React 绝不因渲染对象白屏
  assert.equal(badgeTextOf(null), undefined);
  assert.equal(badgeTextOf(undefined), undefined);
  assert.equal(badgeTextOf({}), undefined);
  assert.equal(badgeTextOf({ text: {} }), undefined);
});

test('findModel / effortOptionsOf / effortLabel / filterModelGroups 行为正确', () => {
  const catalog = {
    groups: [
      {
        id: 'provider-alpha',
        name: 'Alpha Channel',
        models: [
          {
            id: 'alpha-pro',
            name: 'Alpha Pro',
            reasoning: {
              efforts: [
                { id: 'low', name: '低思考' },
                { id: 'high', name: '深度思考' },
              ],
            },
          },
          { id: 'alpha-fast', name: 'Alpha Fast' },
        ],
      },
      {
        id: 'provider-beta',
        name: 'Beta Channel',
        models: [{ id: 'beta-code', name: 'Beta Coder' }],
      },
    ],
  };

  const entry = findModel('provider-alpha', 'alpha-pro', catalog);
  assert.equal(entry?.name, 'Alpha Pro');
  assert.equal(effortOptionsOf(entry).length, 2);
  assert.equal(effortLabel(entry, 'high'), '深度思考');
  assert.equal(effortLabel(entry, 'custom-tier'), 'custom-tier');
  assert.equal(effortLabel(entry, null), null);

  // 按渠道名命中保留整组
  const byGroup = filterModelGroups(catalog.groups, 'alpha channel');
  assert.equal(byGroup.length, 1);
  assert.equal(byGroup[0].models.length, 2);

  // 按模型名/ID 命中仅保留匹配模型
  const byModel = filterModelGroups(catalog.groups, 'coder');
  assert.equal(byModel.length, 1);
  assert.equal(byModel[0].id, 'provider-beta');
  assert.deepEqual(
    byModel[0].models.map((m) => m.id),
    ['beta-code'],
  );

  // 空搜索返回全部
  assert.equal(filterModelGroups(catalog.groups, '   ').length, 2);
});
