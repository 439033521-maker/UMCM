import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectTemporalIntent } from '../../src/core/candidates';

// S5-M2 T07：中文及混合语言日期解析收口。
// 覆盖施工单列出的三个已知缺陷与全部要求覆盖项；不得改动无时间意图查询行为。

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 13, 4, 0, 0); // 2026-12-13 12:00 Asia/Shanghai
const SH = 'Asia/Shanghai';

function win(text: string, zone = SH, nowMs = NOW): { fromMs: number; toMs: number; reason: string; semantics: string } | null {
  const w = detectTemporalIntent(text, nowMs, zone);
  return w === null ? null : { fromMs: w.fromMs, toMs: w.toMs, reason: w.reason, semantics: w.semantics };
}

test('T07 缺陷 1：2026年11月12日至15日 必须识别完整范围而非只取起始日', () => {
  const w = win('2026年11月12日至15日的记录');
  assert.ok(w !== null);
  assert.equal(w!.reason, 'date-range:2026年11月12日至15日');
  assert.equal(w!.fromMs, Date.UTC(2026, 10, 11, 16, 0, 0)); // 上海 11-12 00:00
  assert.equal(w!.toMs, Date.UTC(2026, 10, 15, 16, 0, 0)); // 上海 11-16 00:00（终止日整天）
  assert.equal(w!.semantics, 'explicit_range');
});

test('T07 缺陷 1 反例：省略式范围终点早于起点时不得猜测', () => {
  assert.equal(win('2026年11月12日至5日'), null);
});

test('T07 缺陷 1 边界：省略式范围终点非法日期返回 null', () => {
  assert.equal(win('2026年11月12日至31日'), null); // 11 月没有 31 日
});

test('T07 缺陷 2：2026年11月123日 不得降级为整月', () => {
  assert.equal(win('2026年11月123日的记录'), null);
  assert.equal(win('2026年11月123日'), null);
});

test('T07 缺陷 2 同类：ISO 三位日不得被截断成合法日期', () => {
  assert.equal(win('2026-11-123'), null);
  assert.equal(win('2026-11-123 的记录'), null);
});

test('T07 缺陷 2 同类：三位月份同样不得降级', () => {
  assert.equal(win('2026年123月12日'), null);
  assert.equal(win('2026-123-12'), null);
});

test('T07 缺陷 3：2026年12月31日至1月2日 跨年范围', () => {
  const w = win('2026年12月31日至1月2日');
  assert.ok(w !== null);
  assert.equal(w!.fromMs, Date.UTC(2026, 11, 30, 16, 0, 0)); // 上海 2026-12-31 00:00
  assert.equal(w!.toMs, Date.UTC(2027, 0, 2, 16, 0, 0)); // 上海 2027-01-03 00:00
});

test('T07 缺陷 3 反例：同月终点早于起点仍为非法范围', () => {
  assert.equal(win('2026年11月20日至11月12日'), null);
});

test('T07 跨月省略式与跨月完整式一致', () => {
  const short = win('2026年1月30日至2月2日');
  const full = win('2026年1月30日至2026年2月2日');
  assert.ok(short !== null && full !== null);
  assert.equal(short!.fromMs, full!.fromMs);
  assert.equal(short!.toMs, full!.toMs);
});

test('T07 闰年：2024年2月29日有效；2026年2月29日与 2026年2月30日均返回 null', () => {
  assert.equal(win('2024年2月29日')!.reason, 'date:2024-2-29');
  assert.equal(win('2026年2月29日'), null);
  assert.equal(win('2026年2月30日'), null);
  assert.equal(win('2026年2月29日至3月2日'), null);
});

test('T07 ISO 范围与自然周/月/年/最近 N 天保持既有行为', () => {
  const iso = win('2026-11-12 至 2026-11-20');
  assert.ok(iso !== null);
  assert.equal(iso!.fromMs, Date.UTC(2026, 10, 11, 16, 0, 0));
  assert.equal(iso!.toMs, Date.UTC(2026, 10, 20, 16, 0, 0));
  assert.equal(win('本周的记录')!.reason, 'this-week');
  assert.equal(win('上个月的记录')!.reason, 'last-month');
  assert.equal(win('去年的记录')!.reason, 'last-year');
  const recent = detectTemporalIntent('最近 30 天', NOW, SH)!;
  assert.equal(recent.toMs - recent.fromMs, 30 * DAY);
});

test('T07 时区：省略式范围在 UTC 与上海得到不同当地日窗', () => {
  const sh = win('2026年11月12日至15日', SH);
  const utc = win('2026年11月12日至15日', 'UTC');
  assert.ok(sh !== null && utc !== null);
  assert.equal(sh!.fromMs, Date.UTC(2026, 10, 11, 16, 0, 0));
  assert.equal(utc!.fromMs, Date.UTC(2026, 10, 12, 0, 0, 0));
  assert.equal(utc!.toMs - utc!.fromMs, 4 * DAY);
});

test('T07 无时间意图查询行为不变', () => {
  assert.equal(win('缓存策略是什么'), null);
  assert.equal(win('部署方案'), null);
  assert.equal(win('记忆治理'), null);
});

test('T07 仅年月与仅月日仍按低精度解析（未被形状守卫误伤）', () => {
  assert.equal(win('2026年11月的记录')!.reason, 'month:2026年11月');
  assert.equal(win('11月12日的记录')!.reason, 'date:2026-11-12');
});
