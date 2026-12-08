import test from 'node:test';
import assert from 'node:assert/strict';
import { extractJsonObject, parseGeminiImage, parseOpenAiImage } from '../worker/render.mjs';

test('worker: extractJsonObject tolerates log lines around the JSON', () => {
  const text = 'some log line\n{"jobs": [{"jobId": 1}], "claimed": 1}\ntrailing log\n';
  assert.deepEqual(extractJsonObject(text), { jobs: [{ jobId: 1 }], claimed: 1 });
  assert.throws(() => extractJsonObject('no json here'), /no JSON object/);
});

test('worker: parseGeminiImage finds the inline image part', () => {
  const data = { candidates: [{ content: { parts: [{ text: 'hi' }, { inlineData: { data: Buffer.from('png-bytes').toString('base64'), mimeType: 'image/png' } }] } }] };
  assert.equal(parseGeminiImage(data).toString(), 'png-bytes');
  assert.throws(() => parseGeminiImage({ candidates: [] }), /no image/);
});

test('worker: parseOpenAiImage reads b64_json', () => {
  const data = { data: [{ b64_json: Buffer.from('img').toString('base64') }] };
  assert.equal(parseOpenAiImage(data).toString(), 'img');
  assert.throws(() => parseOpenAiImage({ data: [] }), /no image/);
});
