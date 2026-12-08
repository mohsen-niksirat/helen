import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESETS, maskKey, validateBaseUrl, validateProvider, providerSummary,
  buildGeminiBody, buildOpenAiFields, testProvider,
} from '../tgcloud/lib/providers.js';

test('providers: preset defaults', () => {
  assert.equal(PRESETS.gemini.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(PRESETS.gemini.model, 'gemini-2.5-flash-image');
  assert.equal(PRESETS.gemini.kind, 'gemini');
  assert.equal(PRESETS.openai.baseUrl, 'https://api.openai.com/v1');
  assert.equal(PRESETS.openai.model, 'gpt-image-1');
  assert.equal(PRESETS.openrouter.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(PRESETS.custom.baseUrl, ''); // custom needs all three fields
});

test('providers: key masking never leaks the key', () => {
  assert.equal(maskKey('AIzaSyD1234abcd'), '****abcd');
  assert.equal(maskKey(''), '(خالی)');
  assert.equal(maskKey('abc'), '****');
  const summary = providerSummary({
    name: 'Gemini', kind: 'gemini',
    baseUrl: 'https://example.com', model: 'm', apiKey: 'secret-key-9999',
  });
  assert.match(summary, /9999/);
  assert.doesNotMatch(summary, /secret-key-9999/);
});

test('providers: baseUrl validation requires http or https', () => {
  assert.equal(validateBaseUrl('https://generativelanguage.googleapis.com/v1beta'), null);
  assert.equal(validateBaseUrl('http://localhost:8080/v1'), null);
  assert.equal(validateBaseUrl('  https://api.openai.com/v1  '), null);
  assert.ok(validateBaseUrl(''));
  assert.ok(validateBaseUrl('api.openai.com/v1'));
  assert.ok(validateBaseUrl('ftp://example.com/v1'));
  assert.ok(validateBaseUrl('AIzaSyD1234abcd'));
});

test('providers: validation', () => {
  const good = { kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash-image', apiKey: 'k' };
  assert.equal(validateProvider(good), null);
  assert.ok(validateProvider({ ...good, baseUrl: 'not-a-url' }));
  assert.ok(validateProvider({ ...good, baseUrl: 'ftp://example.com' }));
  assert.ok(validateProvider({ ...good, model: '' }));
  assert.ok(validateProvider({ ...good, apiKey: '' }));
  assert.ok(validateProvider({ ...good, kind: 'weird' }));
});

test('providers: gemini body puts the room first, then the sofa', () => {
  const body = buildGeminiBody([Buffer.from('sofa')], Buffer.from('room'), 'ژینو');
  const parts = body.contents[0].parts;
  assert.match(parts[0].text, /Place the exact sofa/);
  const images = parts.slice(1).map((p) => p.inline_data);
  assert.equal(images.length, 2);
  assert.equal(Buffer.from(images[0].data, 'base64').toString(), 'room');
  assert.equal(Buffer.from(images[1].data, 'base64').toString(), 'sofa');
  assert.deepEqual(body.generationConfig.responseModalities, ['TEXT', 'IMAGE']);
});

test('providers: openai fields', () => {
  const fields = buildOpenAiFields('gpt-image-1');
  assert.equal(fields.model, 'gpt-image-1');
  assert.equal(fields.n, '1');
  assert.match(fields.prompt, /sofa/i);
});

test('providers: test ping with a fake fetch', async () => {
  const cfg = { kind: 'gemini', baseUrl: 'https://example.com/v1beta', model: 'm', apiKey: 'k' };
  const okFetch = async () => ({ status: 200 });
  assert.deepEqual(await testProvider(cfg, okFetch), { ok: true, msg: 'اتصال برقرار شد ✅' });
  const badKey = async () => ({ status: 401 });
  assert.equal((await testProvider(cfg, badKey)).ok, false);
  const down = async () => { throw new Error('boom'); };
  assert.equal((await testProvider(cfg, down)).ok, false);
  const missingFetch = await testProvider(cfg, null);
  assert.equal(missingFetch.ok, false);
});
