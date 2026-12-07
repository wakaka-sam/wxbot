import test from 'node:test';
import assert from 'node:assert/strict';
import { splitWechatText } from '../../src/platform/wechat-split.js';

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
