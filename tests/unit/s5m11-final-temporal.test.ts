import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectTemporalIntent } from '../../src/core/candidates';

// S5-M1.1-Final F01：中文日期解析精度优先级与反例回归。
// 说明：与「实机取证工具 F01」（tests/field/f01-field-scripts.sh）同名但不同对象，
// 本文件只覆盖 candidates.ts 的时间意图解析。

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 13, 4, 0, 0); // 2026-12-13 12:00 Asia/Shanghai
const SH = 'Asia/Shanghai';

function win(text: string, zone = SH, nowMs = NOW): { fromMs: number; toMs: number; reason: string } | null {
  const w = detectTemporalIntent(text, nowMs, zone);
  return w === null ? null : { fromMs: w.fromMs, toMs: w.toMs, reason: w.reason };
}

test('F01 完整中文日期解析为当天，不再被年月匹配提前截获', () => {
  const w = win('2026年11月12日的部署记录');
  assert.ok(w !== null);
  assert.equal(w!.reason, 'date:2026-11-12');
  assert.equal(w!.fromMs, Date.UTC(2026, 10, 11, 16, 0, 0)); // 上海 11-12 00:00
  assert.equal(w!.toMs - w!.fromMs, DAY);
});

test('F01 仅年月仍解析为自然月', () => {
  const w = win('2026年11月的记录');
  assert.ok(w !== null);
  assert.equal(w!.reason, 'month:2026年11月');
  assert.equal(w!.fromMs, Date.UTC(2026, 9, 31, 16, 0, 0)); // 上海 11-01 00:00
  assert.equal(w!.toMs, Date.UTC(2026, 10, 30, 16, 0, 0)); // 上海 12-01 00:00
});

test('F01 ISO 日期保持既有正确行为', () => {
  const w = win('2026-11-12 的记录');
  assert.ok(w !== null);
  assert.equal(w!.reason, 'date:2026-11-12');
  assert.equal(w!.toMs - w!.fromMs, DAY);
});

test('F01 中文日期范围正确识别起止日期（含终止日整天）', () => {
  const w = win('2026年11月12日至2026年11月20日的记录');
  assert.ok(w !== null);
  assert.equal(w!.reason, 'date-range:2026年11月12日至2026年11月20日');
  assert.equal(w!.fromMs, Date.UTC(2026, 10, 11, 16, 0, 0));
  assert.equal(w!.toMs, Date.UTC(2026, 10, 20, 16, 0, 0)); // 上海 11-21 00:00
});

test('F01 起点完整、终点仅月日的范围沿用起点年份', () => {
  const w = win('2026年11月12日至11月20日');
  assert.ok(w !== null);
  assert.equal(w!.fromMs, Date.UTC(2026, 10, 11, 16, 0, 0));
  assert.equal(w!.toMs, Date.UTC(2026, 10, 20, 16, 0, 0));
});

test('F01 跨月范围', () => {
  const w = win('2026年1月30日至2026年2月2日');
  assert.ok(w !== null);
  assert.equal(w!.fromMs, Date.UTC(2026, 0, 29, 16, 0, 0));
  assert.equal(w!.toMs, Date.UTC(2026, 1, 2, 16, 0, 0));
});

test('F01 跨年范围', () => {
  const w = win('2026年12月28日至2027年1月3日');
  assert.ok(w !== null);
  assert.equal(w!.fromMs, Date.UTC(2026, 11, 27, 16, 0, 0));
  assert.equal(w!.toMs, Date.UTC(2027, 0, 3, 16, 0, 0));
});

test('F01 跨年单日与跨月单日边界正确', () => {
  const dec = win('2026年12月31日');
  assert.ok(dec !== null);
  assert.equal(dec!.fromMs, Date.UTC(2026, 11, 30, 16, 0, 0));
  assert.equal(dec!.toMs, Date.UTC(2026, 11, 31, 16, 0, 0)); // 上海 2027-01-01 00:00
  const jan = win('2026年1月31日');
  assert.ok(jan !== null);
  assert.equal(jan!.toMs, Date.UTC(2026, 1, 0, 16, 0, 0)); // 上海 2026-02-01 00:00
});

test('F01 闰年：2024年2月29日有效，2026年2月29日无效且不静默转换', () => {
  const leap = win('2024年2月29日');
  assert.ok(leap !== null);
  assert.equal(leap!.reason, 'date:2024-2-29');
  assert.equal(win('2026年2月29日'), null);
  assert.equal(win('2026-02-29'), null);
});

test('F01 无效日期一律返回 null，不得降级为年月或其他有效窗口', () => {
  assert.equal(win('2026年2月30日的记录'), null);
  assert.equal(win('2026年13月的记录'), null);
  assert.equal(win('2026-13-01'), null);
  assert.equal(win('2026年11月12日至2026年2月30日'), null);
  assert.equal(win('2026年11月31日'), null);
});

test('F01 时区边界：同一 nowMs 在 UTC 与上海得到不同当地日窗', () => {
  const nowMs = Date.UTC(2026, 10, 11, 20, 0, 0); // 上海 11-12 04:00 / UTC 11-11 20:00
  const sh = win('2026年11月12日', SH, nowMs);
  const utc = win('2026年11月12日', 'UTC', nowMs);
  assert.ok(sh !== null && utc !== null);
  assert.equal(sh!.fromMs, Date.UTC(2026, 10, 11, 16, 0, 0));
  assert.equal(utc!.fromMs, Date.UTC(2026, 10, 12, 0, 0, 0));
  const shRaw = detectTemporalIntent('2026年11月12日', nowMs, SH);
  assert.ok(shRaw !== null);
  assert.equal(shRaw!.timeZone, 'Asia/Shanghai');
  assert.equal(shRaw!.timeZoneSource, 'caller');
});

test('F01 时区边界：相对表达按当地日历而非 UTC 日期', () => {
  const nowMs = Date.UTC(2026, 10, 11, 20, 0, 0); // 上海已是 11-12
  const today = detectTemporalIntent('今天', nowMs, SH);
  assert.ok(today !== null);
  assert.equal(today!.fromMs, Date.UTC(2026, 10, 11, 16, 0, 0));
  const yesterday = detectTemporalIntent('昨天', nowMs, SH);
  assert.ok(yesterday !== null);
  assert.equal(yesterday!.fromMs, Date.UTC(2026, 10, 10, 16, 0, 0));
});

test('F01 原有相对日期表达回归', () => {
  assert.equal(win('今天的记录')!.reason, 'today');
  assert.equal(win('昨天的记录')!.reason, 'yesterday');
  assert.equal(win('前天的记录')!.reason, 'day-before-yesterday');
  assert.equal(win('本周的记录')!.reason, 'this-week');
  assert.equal(win('上周的记录')!.reason, 'last-week');
  assert.equal(win('本月的记录')!.reason, 'this-month');
  assert.equal(win('上个月的记录')!.reason, 'last-month');
  assert.equal(win('今年的记录')!.reason, 'this-year');
  assert.equal(win('去年的记录')!.reason, 'last-year');
  const recent = detectTemporalIntent('最近 7 天', NOW, SH);
  assert.ok(recent !== null);
  assert.equal(recent!.reason, 'recent-days:7');
  assert.equal(recent!.semantics, 'duration');
  assert.equal(recent!.toMs - recent!.fromMs, 7 * DAY);
});

test('F01 非时间表达仍返回 null', () => {
  assert.equal(win('缓存策略是什么'), null);
  assert.equal(win('部署方案'), null);
});
