import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMatchExpression,
  excerpt,
  findVerified,
  canonicalizeTechWords,
  normalizeText,
  toSpaced,
  tokenize,
  truncateUtf8,
  verifyExact,
} from '../../src/core/tokenize';

test('CJK 连续片段逐字分隔', () => {
  assert.equal(toSpaced('金融市场'), '金 融 市 场');
  assert.equal(toSpaced('副屏'), '副 屏');
});

test('日文平假名/片假名逐字分隔', () => {
  assert.equal(toSpaced('メモリ'), 'メ モ リ');
  assert.equal(toSpaced('ひらがな'), 'ひ ら が な');
});

test('混合 CJK 片段跨脚本仍逐字', () => {
  assert.equal(toSpaced('漢字かなカナ'), '漢 字 か な カ ナ');
});

test('英文数字保留连续词、标点为空格', () => {
  assert.equal(toSpaced('Hello, World 2K v1.5'), 'hello world 2k v1 5');
});

test('技术词最长匹配且不退化为 c', () => {
  assert.equal(canonicalizeTechWords('c++'), 'techcpp');
  assert.equal(canonicalizeTechWords('c#'), 'techcsharp');
  assert.equal(canonicalizeTechWords('.net'), 'techdotnet');
  assert.equal(canonicalizeTechWords('node.js'), 'technodejs');
  assert.equal(toSpaced('用 C++ 写'), '用 techcpp 写');
  // 不把普通 c 误判为技术词
  assert.equal(toSpaced('c 语言'), 'c 语言'.replace('语言', '语 言'));
});

test('技术词边界：ac++ 不视为技术词', () => {
  assert.equal(canonicalizeTechWords('ac++'), 'ac++');
});

test('NFKC 归一化与 ASCII 小写', () => {
  assert.equal(normalizeText('ＡＢＣ'), 'abc');
  assert.equal(normalizeText('ｶﾞ'), 'ガ');
});

test('MATCH 表达式：短语与 AND 组合', () => {
  const a = buildMatchExpression('金融市场');
  assert.equal(a.expression, '"金 融 市 场"');
  // 查询中的空白会切分片段：片段之间 AND，精确性由原文核对保证
  const b = buildMatchExpression('hello 金 融');
  assert.equal(b.expression, '"hello" AND "金" AND "融"');
  const c = buildMatchExpression('混排 2K 文本');
  assert.equal(c.expression, '"混 排" AND "2k" AND "文 本"');
});

test('原文级核对区分标点敏感与子串', () => {
  assert.equal(verifyExact('这是金融市场数据', '金融市场'), true);
  assert.equal(verifyExact('这是金融市场数据', '金融市'), true);
  assert.equal(verifyExact('这是金融市场数据', '融金'), false);
  assert.equal(verifyExact('hello world', 'hello  world'), false);
  assert.equal(verifyExact('用 C++ 实现', 'c++'), true);
});

test('索引上限按 UTF-8 字节截断且不破坏字符', () => {
  const text = '金'.repeat(100);
  const cut = truncateUtf8(text, 10);
  assert.equal(cut.truncated, true);
  assert.equal(Buffer.byteLength(cut.text, 'utf8'), 9);
  assert.equal(tokenize(cut.text).length, 3);
});

// —— 修复回归：中英日混排技术词边界与原文核对 ——
test('混排：技术词与汉字/假名相邻仍被识别', () => {
  assert.equal(toSpaced('学习C++编程'), '学 习 techcpp 编 程');
  assert.equal(toSpaced('用C#写'), '用 techcsharp 写');
  assert.equal(toSpaced('基于.NET框架'), '基 于 techdotnet 框 架');
  assert.equal(toSpaced('用Node.js开发'), '用 technodejs 开 发');
  assert.equal(toSpaced('メモリとC++の混排'), 'メ モ リ と techcpp の 混 排');
});

test('混排：技术词查询命中，普通子串查询不误命中技术词', () => {
  assert.equal(verifyExact('学习C++编程', 'C++'), true);
  assert.equal(verifyExact('学习C++编程', 'c++'), true);
  assert.equal(verifyExact('学习C++编程', 'C'), false);
  assert.equal(verifyExact('学习C++编程', 'cpp'), false);
  assert.equal(verifyExact('C语言基础', 'C'), true);
  assert.equal(verifyExact('用C#写', 'C#'), true);
  assert.equal(verifyExact('用C#写', 'C'), false);
  assert.equal(verifyExact('基于.NET框架', '.NET'), true);
  assert.equal(verifyExact('基于.NET框架', 'NET'), false);
  assert.equal(verifyExact('用Node.js开发', 'Node.js'), true);
  assert.equal(verifyExact('用Node.js开发', 'node'), false);
  assert.equal(verifyExact('メモリとC++の混排', 'C++'), true);
});

test('ASCII 词内不切出技术词', () => {
  assert.equal(verifyExact('ac++', 'c++'), false);
  assert.equal(toSpaced('ac++'), 'ac');
  assert.equal(verifyExact('xnode.js', 'node.js'), false);
});

test('findVerified 返回对齐位置，excerpt 围绕命中', () => {
  assert.equal(findVerified(normalizeText('学习C++编程'), normalizeText('C++')) >= 2, true);
  const ex = excerpt('学习C++编程', 'C++', 2);
  assert.ok(ex.includes('C++'));
});
