import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitWechatText,
  detectRepetitionLoop,
  collapseRepetitiveSpans,
  capWechatChunks,
} from '../../src/platform/wechat-split.js';

test('prefers paragraph breaks and pulls orphan headings into the next chunk', () => {
  const p1 = '第一段内容。'.repeat(120); // 720 chars
  const heading = '### 二、下一步行动';
  const p2 = '第二段详细说明。'.repeat(100); // 800 chars
  const text = `${p1}\n\n${heading}\n\n${p2}`;
  const chunks = splitWechatText(text, 1000);
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every(c => Array.from(c).length <= 1000));
  assert.ok(!chunks[0].includes('### 二、下一步行动'), 'heading should not be orphaned at end of chunk 1');
  assert.ok(chunks[1].startsWith('### 二、下一步行动'), 'heading should stay attached to paragraph 2');
});

test('breaks cleanly at Chinese sentence boundaries and keeps closing quotes attached', () => {
  const s1 = '这是一段很长的中文分析内容，' + '说明背景情况，'.repeat(80) + '结论是“完全可行”。';
  const s2 = '接下来是第二句话，补充具体步骤与注意事项。'.repeat(40);
  const text = s1 + s2;
  const chunks = splitWechatText(text, 800);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every(c => Array.from(c).length <= 800));
  assert.ok(chunks[0].endsWith('。') || chunks[0].endsWith('”'), `expected clean sentence end, got: ...${chunks[0].slice(-12)}`);
  assert.ok(!/^[。”’」）】]/.test(chunks[1]), `next chunk should not start with dangling punct: ${chunks[1].slice(0, 12)}`);
});

test('does not split inside URLs, decimals, filenames, or fenced code blocks when avoidable', () => {
  const intro = '阅读说明：请参考版本号 v3.14 和文件 report.pdf 完成核对。'.repeat(18);
  const url = 'https://wxbot.wakaka007.cn/admin/users/ddf9cec3-ee32-4213-91a0-4a2c69c5fa0d/files?path=incoming';
  const code = '```js\nfunction hello() {\n  return "world";\n}\n```';
  const tail = '补充细节说明。'.repeat(40);
  const text = `${intro}\n链接：${url}\n\n${code}\n\n${tail}`;
  const chunks = splitWechatText(text, 600);
  assert.ok(chunks.every(c => Array.from(c).length <= 600));
  assert.ok(chunks.some(c => c.includes(url)), 'URL must remain intact in a single chunk');
  assert.ok(chunks.some(c => c.includes(code)), 'fenced code block must remain intact when it fits');
});

test('preserveExact mode keeps lossless concatenation and respects emoji codepoints', () => {
  const text = '长消息🙂\n' + '🌲'.repeat(2600);
  const chunks = splitWechatText(text, 1192, { preserveExact: true });
  assert.equal(chunks.length, 3);
  assert.ok(chunks.every(c => Array.from(c).length <= 1192));
  assert.equal(chunks.join(''), text);

  const prose = '第一句内容。'.repeat(150) + '\n\n' + '第二句内容。'.repeat(150);
  const exactChunks = splitWechatText(prose, 1000, { preserveExact: true });
  assert.equal(exactChunks.join(''), prose);
  assert.ok(exactChunks[0].endsWith('\n\n'));
});

test('detectRepetitionLoop and collapseRepetitiveSpans catch degenerate URL/token loops without false positives', () => {
  const unit = 'XOxTt1XnnF6wLTDTG9PYy4rW-qpJUhLbsZh';
  const brokenPrefix = '核心账算不清：按[《风景名胜区条例》及地方条例](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEnap-Mv__OkSly5S2Macaf';
  const looping = brokenPrefix + unit.repeat(50);

  const detected = detectRepetitionLoop(looping);
  assert.ok(detected, 'should detect degenerate repeating token loop');
  assert.equal(detected.period, unit.length);
  assert.ok(detected.repeats >= 50);

  const withTail = looping + '\n\n后续正常结论：需要透明反哺机制。';
  const collapsed = collapseRepetitiveSpans(withTail);
  assert.equal(collapsed.collapsed, true);
  assert.ok(collapsed.removedChars >= 1500);
  assert.ok(collapsed.text.includes('核心账算不清：按《风景名胜区条例》及地方条例'));
  assert.ok(!collapsed.text.includes('grounding-api-redirect'));
  assert.ok(!collapsed.text.includes(unit + unit));
  assert.ok(collapsed.text.includes('后续正常结论：需要透明反哺机制。'));

  // Normal long prose and markdown tables must not trigger false positives
  const normal = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 条分析：不同城市与行业在财政结构、资产折旧周期和公共服务标准方面存在显著差异。`).join('\n');
  assert.equal(detectRepetitionLoop(normal), null);
  assert.equal(collapseRepetitiveSpans(normal).collapsed, false);
});

test('capWechatChunks limits oversized replies to avoid flooding the WeChat outbox', () => {
  const chunks = Array.from({ length: 35 }, (_, i) => `分段 ${i + 1}：` + '正常正文内容。'.repeat(150));
  const capped = capWechatChunks(chunks, { maxChunks: 20 });
  assert.equal(capped.length, 20);
  assert.equal(capped[0], chunks[0]);
  assert.equal(capped[18], chunks[18]);
  assert.match(capped[19], /内容过长/);
  assert.match(capped[19], /网页端查看/);

  const small = chunks.slice(0, 8);
  assert.deepEqual(capWechatChunks(small, { maxChunks: 20 }), small);
});
