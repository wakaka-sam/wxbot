import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequestRelay } from '../../src/request-relay.js';
import { installGrokVideoTools } from '../../src/grok-video-tools.js';
import { installGrokImageTools, imageTurnHint } from '../../src/grok-image-tools.js';
import { grokImageConfig, grokImageEnabled, requestGrokImage, IMAGE_RELAY_MAX_BYTES } from '../../src/platform/adapters/grok-image.js';

const exec = promisify(execFile);

// Minimal valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex'
);

test('grokImageConfig validates env vars safely', () => {
  assert.equal(grokImageEnabled({}), false);
  assert.equal(grokImageEnabled({ GROK_MODELS_BASE_URL: 'https://sub2api.example/v1' }), false);
  assert.equal(grokImageEnabled({ GROK_MODELS_BASE_URL: 'ftp://bad.example/v1', XAI_API_KEY: 'sk-test' }), false);
  const cfg = grokImageConfig({ GROK_MODELS_BASE_URL: 'https://sub2api.example/v1/', XAI_API_KEY: 'sk-test' });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.baseUrl, 'https://sub2api.example/v1');
  assert.equal(cfg.model, 'grok-imagine-image-2.0');
});

test('requestGrokImage edits single and multiple images and redacts key on error', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ b64_json: TINY_PNG.toString('base64') }] }),
    };
  };

  const env = { GROK_MODELS_BASE_URL: 'https://sub2api.example/v1', XAI_API_KEY: 'sk-supersecret123456' };
  const single = await requestGrokImage(
    { action: 'edit', prompt: 'Remove person on left', aspectRatio: '3:2', resolution: '1k', images: [{ data: TINY_PNG.toString('base64') }] },
    { env, fetchImpl: mockFetch }
  );
  assert.equal(single.status, 'ok');
  assert.equal(single.mime, 'image/png');
  assert.equal(single.ext, '.png');
  assert.equal(calls[0].url, 'https://sub2api.example/v1/images/edits');
  assert.equal(calls[0].headers.Authorization, 'Bearer sk-supersecret123456');
  assert.equal(calls[0].body.model, 'grok-imagine-image-2.0');
  assert.equal(calls[0].body.aspect_ratio, '3:2');
  assert.equal(calls[0].body.image.type, 'image_url');
  assert.ok(calls[0].body.image.url.startsWith('data:image/png;base64,'));
  assert.equal(calls[0].body.images, undefined);

  const multi = await requestGrokImage(
    { action: 'edit', prompt: 'Combine both', images: [{ data: TINY_PNG.toString('base64') }, { data: TINY_PNG.toString('base64') }] },
    { env, fetchImpl: mockFetch }
  );
  assert.equal(multi.status, 'ok');
  assert.equal(calls[1].body.image, undefined);
  assert.equal(calls[1].body.images.length, 2);

  const gen = await requestGrokImage(
    { action: 'generate', prompt: 'A sunny cabin', aspectRatio: '16:9' },
    { env, fetchImpl: mockFetch }
  );
  assert.equal(gen.status, 'ok');
  assert.equal(calls[2].url, 'https://sub2api.example/v1/images/generations');

  const failingFetch = async () => ({
    ok: false,
    status: 503,
    text: async () => JSON.stringify({ error: { message: 'failed for key sk-supersecret123456' } }),
  });
  await assert.rejects(
    () => requestGrokImage({ action: 'generate', prompt: 'test' }, { env, fetchImpl: failingFetch }),
    err => {
      assert.match(err.message, /HTTP 503/);
      assert.doesNotMatch(err.message, /sk-supersecret123456/);
      return true;
    }
  );
});

test('wxbot-image CLI works end-to-end over host request relay and rejects symlink output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-image-test-'));
  const home = join(dir, 'home');
  const workspace = join(dir, 'workspace');
  try {
    await import('node:fs/promises').then(fs => Promise.all([
      fs.mkdir(home, { recursive: true, mode: 0o700 }),
      fs.mkdir(workspace, { recursive: true, mode: 0o700 }),
    ]));
    await installGrokVideoTools(home, { visibleHome: home });
    await installGrokImageTools(home, { visibleHome: home });

    const srcImg = join(workspace, 'input.png');
    const promptFile = join(workspace, 'prompt.txt');
    const outImg = join(workspace, 'edited.png');
    await writeFile(srcImg, TINY_PNG);
    await writeFile(promptFile, 'Make lighting warm and bright');

    const env = { GROK_MODELS_BASE_URL: 'https://sub2api.example/v1', XAI_API_KEY: 'sk-test-secret-999' };
    const relay = await createRequestRelay(
      home,
      r => requestGrokImage(r, {
        env,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ data: [{ b64_json: TINY_PNG.toString('base64') }] }),
        }),
      }),
      { namespace: 'wxbot-image', label: '图像', maxBytes: IMAGE_RELAY_MAX_BYTES }
    );
    try {
      const bin = join(home, '.local', 'bin', 'wxbot-image');
      const { stdout } = await exec(bin, [
        'edit',
        '--turn', relay.turn,
        '--prompt-file', promptFile,
        '--image', srcImg,
        '--aspect-ratio', '1:1',
        '--output', outImg,
      ], { env: { PATH: process.env.PATH } });
      const res = JSON.parse(stdout);
      assert.equal(res.status, 'ok');
      assert.equal(res.output, outImg);
      assert.equal(res.mime, 'image/png');
      assert.deepEqual(await readFile(outImg), TINY_PNG);

      // Symlink output must be rejected
      const linkPath = join(workspace, 'link.png');
      await symlink(srcImg, linkPath);
      await assert.rejects(
        () => exec(bin, ['generate', '--turn', relay.turn, '--prompt', 'hello', '--output', linkPath], { env: { PATH: process.env.PATH } })
      );
    } finally {
      await relay.close();
    }

    const hint = imageTurnHint('00000000-0000-0000-0000-000000000000', { preferBuiltin: true });
    assert.match(hint, /image-generator/);
    assert.match(hint, /切勿向用户提及/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
