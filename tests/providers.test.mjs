import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESETS, createProviderDraft, maskKey, validateBaseUrl, validateProvider, providerSummary,
  buildGeminiBody, buildOpenAiFields, testProvider,
  providerRoles, filterProvidersByRole, removeRoleFromProvider, reorderProviderUp, toggleRoleOnProvider,
  defaultModelForPreset, suggestedModelsForPreset,
} from '../tgcloud/lib/providers.js';

test('providers: preset defaults', () => {
  assert.equal(PRESETS.gemini.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(PRESETS.gemini.model, 'gemini-2.5-flash-image');
  assert.equal(PRESETS.gemini.kind, 'gemini');
  assert.equal(PRESETS.openai.baseUrl, 'https://api.openai.com/v1');
  assert.equal(PRESETS.openai.model, 'gpt-image-1');
  assert.equal(PRESETS.openrouter.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(PRESETS.manus.kind, 'manus');
  assert.equal(PRESETS.manus.baseUrl, 'https://api.manus.ai/v1');
  assert.equal(PRESETS.manus.model, 'manus-1.6-lite');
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

test('providers: Gemini -> keep_base -> keep_model -> key works even without global URL', async () => {
  const origURL = globalThis.URL;
  globalThis.URL = undefined;
  try {
    const preset = PRESETS.gemini;
    const draft = {
      id: 'gemini-1',
      preset: 'gemini',
      name: preset.name,
      kind: preset.kind,
      baseUrl: preset.baseUrl,
      model: preset.model,
      apiKey: '',
    };
    // Simulate JSON round-trip through settings table
    const stored = JSON.parse(JSON.stringify(draft));
    // keep_base -> keep_model -> user sends API key
    stored.apiKey = 'AIzaSyTestKey1234';
    assert.equal(validateBaseUrl(stored.baseUrl), null);
    assert.equal(validateProvider(stored), null);
    assert.equal(validateBaseUrl('AIzaSyTestKey1234') !== null, true);

    const okFetch = async (url, opts) => {
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models');
      assert.equal(opts.headers['x-goog-api-key'], 'AIzaSyTestKey1234');
      return { status: 200 };
    };
    const res = await testProvider(stored, okFetch);
    assert.deepEqual(res, { ok: true, msg: 'اتصال برقرار شد ✅' });
  } finally {
    globalThis.URL = origURL;
  }
});

test('providers: manus preset validation and testProvider with API_KEY header', async () => {
  const cfg = {
    kind: 'manus',
    baseUrl: PRESETS.manus.baseUrl,
    model: PRESETS.manus.model,
    apiKey: 'manus-key-1234',
  };
  assert.equal(validateProvider(cfg), null);

  let seenUrl = '';
  let seenHeaders = null;
  const okFetch = async (url, opts) => {
    seenUrl = url;
    seenHeaders = opts.headers;
    return { status: 200 };
  };
  const res = await testProvider(cfg, okFetch);
  assert.deepEqual(res, { ok: true, msg: 'اتصال برقرار شد ✅' });
  assert.equal(seenUrl, 'https://api.manus.ai/v1/tasks?limit=1');
  assert.equal(seenHeaders.API_KEY, 'manus-key-1234');

  const badRes = await testProvider(cfg, async () => ({ status: 401 }));
  assert.equal(badRes.ok, false);
});

test('providers: multiple keys for the same provider get unique ids within 64-byte callback_data', () => {
  const g1 = createProviderDraft('gemini', 'aaaa');
  const g2 = createProviderDraft('gemini', 'bbbb');
  const m1 = createProviderDraft('manus', 'cccc');
  const m2 = createProviderDraft('manus', 'dddd');
  assert.notEqual(g1.id, g2.id);
  assert.notEqual(m1.id, m2.id);
  assert.ok(Buffer.byteLength(`admin_use:${g1.id}`, 'utf8') <= 64);
  assert.ok(Buffer.byteLength(`admin_use_chat:${g1.id}`, 'utf8') <= 64);
  assert.ok(Buffer.byteLength(`admin_del:${m2.id}`, 'utf8') <= 64);
  const or1 = createProviderDraft('openrouter', 'eeee');
  assert.ok(Buffer.byteLength(`admin_use_chat:${or1.id}`, 'utf8') <= 64);
  assert.ok(Buffer.byteLength(`admin_up:image:${or1.id}`, 'utf8') <= 64);
  assert.ok(Buffer.byteLength(`admin_del_role:image:${or1.id}`, 'utf8') <= 64);
  assert.ok(Buffer.byteLength(`admin_tog:image:${or1.id}`, 'utf8') <= 64);
});

test('providers: roles, per-role deletion, and priority move-up', () => {
  const legacy = { id: 'legacy-1', name: 'Gemini', createdAt: 1 };
  assert.deepEqual(providerRoles(legacy), ['image', 'chat']);

  const imgOnly = { id: 'manus-1', name: 'Manus 1', roles: ['image'], createdAt: 2 };
  const img2 = { id: 'manus-2', name: 'Manus 2', roles: ['image'], createdAt: 3 };
  const chatOnly = { id: 'gem-chat', name: 'Gemini Chat', roles: ['chat'], createdAt: 4 };

  const all = [legacy, imgOnly, img2, chatOnly];
  assert.deepEqual(filterProvidersByRole(all, 'image').map((p) => p.id), ['legacy-1', 'manus-1', 'manus-2']);
  assert.deepEqual(filterProvidersByRole(all, 'chat').map((p) => p.id), ['legacy-1', 'gem-chat']);

  // Deleting from chat keeps image role intact
  const delChat = removeRoleFromProvider(legacy, 'chat');
  assert.equal(delChat.deleted, false);
  assert.deepEqual(delChat.provider.roles, ['image']);

  // Deleting the last remaining role marks provider deleted
  const delImg = removeRoleFromProvider(delChat.provider, 'image');
  assert.equal(delImg.deleted, true);
  assert.equal(delImg.provider, null);

  // Moving manus-2 up swaps it ahead of manus-1
  const reordered = reorderProviderUp(all, 'manus-2', 'image');
  assert.ok(reordered);
  assert.deepEqual(filterProvidersByRole(reordered, 'image').map((p) => p.id), ['legacy-1', 'manus-2', 'manus-1']);
  // Moving the top item returns null
  assert.equal(reorderProviderUp(reordered, 'legacy-1', 'image'), null);

  // toggleRoleOnProvider adds/removes roles without deleting record (even empty roles stays [])
  const t1 = toggleRoleOnProvider(imgOnly, 'chat');
  assert.deepEqual(t1.roles, ['image', 'chat']);
  const t2 = toggleRoleOnProvider(t1, 'image');
  assert.deepEqual(t2.roles, ['chat']);
  const t3 = toggleRoleOnProvider(t2, 'chat');
  assert.deepEqual(t3.roles, []);
  assert.deepEqual(providerRoles(t3), []);
});

test('providers: role-aware defaultModelForPreset and suggestedModelsForPreset', () => {
  assert.equal(defaultModelForPreset('gemini', ['chat']), 'gemini-2.5-flash');
  assert.equal(defaultModelForPreset('gemini', ['image']), 'gemini-2.5-flash-image');
  assert.equal(defaultModelForPreset('gemini', ['image', 'chat']), 'gemini-2.5-flash-image');
  assert.equal(defaultModelForPreset('openai', ['chat']), 'gpt-4o-mini');
  assert.equal(defaultModelForPreset('openrouter', ['chat']), 'deepseek/deepseek-chat-v3-0324:free');
  assert.equal(defaultModelForPreset('manus', ['image']), 'manus-1.6-lite');

  assert.ok(suggestedModelsForPreset('gemini', ['chat']).includes('gemini-2.5-pro'));
  assert.ok(suggestedModelsForPreset('openrouter', ['chat']).includes('openai/gpt-4o-mini'));
  assert.deepEqual(suggestedModelsForPreset('custom', ['chat']), []);
});
