import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSalesSystemPrompt, askSalesAgent } from '../tgcloud/lib/salesAgent.js';
import { uniqueModels } from '../tgcloud/lib/catalog.js';

test('salesAgent: buildSalesSystemPrompt includes branches, warranty, and models', () => {
  const prompt = buildSalesSystemPrompt(uniqueModels(), 100000);
  assert.match(prompt, /مبل هلن/);
  assert.match(prompt, /09124203422/);
  assert.match(prompt, /09178246085/);
  assert.match(prompt, /۳ سال ضمانت کتبی/);
  assert.match(prompt, /اقساط ۱۲ ماهه/);
  assert.match(prompt, /@moble_helen_admin2/);
  assert.match(prompt, /ژینو/);
});

test('salesAgent: askSalesAgent switches gemini image model to gemini-2.5-flash and returns reply', async () => {
  let seenUrl = '';
  let seenHeader = '';
  const fakeFetch = async (url, opts) => {
    seenUrl = url;
    seenHeader = opts.headers['x-goog-api-key'];
    return {
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: 'سلام! بله، تمام مدل‌ها ۳ سال ضمانت کتبی دارن.' }] } }],
      }),
    };
  };

  const res = await askSalesAgent({
    provider: {
      kind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-flash-image',
      apiKey: 'AIzaTestKey',
    },
    question: 'ضمانت دارید؟',
    catalogModels: uniqueModels(),
    dollarRate: 0,
    fetchImpl: fakeFetch,
  });

  assert.equal(res.ok, true);
  assert.match(res.reply, /ضمانت/);
  assert.match(seenUrl, /\/models\/gemini-2\.5-flash:generateContent$/);
  assert.equal(seenHeader, 'AIzaTestKey');
});

test('salesAgent: askSalesAgent supports openai_compat and handles errors/manus gracefully', async () => {
  const openaiRes = await askSalesAgent({
    provider: {
      kind: 'openai_compat',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test',
    },
    question: 'شعبه تهران کجاست؟',
    fetchImpl: async (url) => {
      assert.equal(url, 'https://api.openai.com/v1/chat/completions');
      return {
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'شعبه تهران اتوبان آزادگان است.' } }] }),
      };
    },
  });
  assert.deepEqual(openaiRes, { ok: true, reply: 'شعبه تهران اتوبان آزادگان است.' });

  const openaiArrRes = await askSalesAgent({
    provider: {
      kind: 'openai_compat',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      apiKey: 'sk-or-test',
    },
    question: 'سلام',
    fetchImpl: async () => ({
      status: 200,
      json: async () => ({ choices: [{ message: { content: [{ type: 'text', text: 'سلام وقت بخیر!' }] } }] }),
    }),
  });
  assert.deepEqual(openaiArrRes, { ok: true, reply: 'سلام وقت بخیر!' });

  const manusRes = await askSalesAgent({
    provider: { kind: 'manus', baseUrl: 'https://api.manus.ai/v1', model: 'manus-1.6-lite', apiKey: 'm' },
    question: 'سلام',
    fetchImpl: async () => ({ status: 200 }),
  });
  assert.equal(manusRes.ok, false);
  assert.match(manusRes.error, /unsupported/);

  const errRes = await askSalesAgent({
    provider: { kind: 'gemini', baseUrl: 'https://example.com', model: 'gemini-2.5-flash', apiKey: 'AIzaSecret123456' },
    question: 'سلام',
    fetchImpl: async () => { throw new Error('timeout AIzaSecret123456'); },
    retryDelayMs: 0,
  });
  assert.equal(errRes.ok, false);
  assert.match(errRes.error, /timeout/);
  assert.doesNotMatch(errRes.error, /AIzaSecret123456/);
});

test('salesAgent: includes maxDiscountPercent and salesNotes in prompt and auto-retries transient failures', async () => {
  const prompt = buildSalesSystemPrompt(uniqueModels(), 0, {
    maxDiscountPercent: 10,
    salesNotes: 'تحویل سفارش‌ها بین ۲ تا ۳ هفته کاری است.',
  });
  assert.match(prompt, /تا 10٪/);
  assert.match(prompt, /تحویل سفارش‌ها بین ۲ تا ۳ هفته کاری است/);

  let calls = 0;
  const flakyFetch = async () => {
    calls++;
    if (calls === 1) return { status: 503, text: async () => 'overloaded' };
    return {
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'بله، تا ۱۰ درصد تخفیف داریم.' } }] }),
    };
  };
  const res = await askSalesAgent({
    provider: { kind: 'openai_compat', baseUrl: 'https://openrouter.ai/api/v1', model: 'm', apiKey: 'k' },
    question: 'تخفیف دارید؟',
    salesConfig: { maxDiscountPercent: 10, salesNotes: '' },
    fetchImpl: flakyFetch,
    retryDelayMs: 0,
  });
  assert.equal(calls, 2);
  assert.deepEqual(res, { ok: true, reply: 'بله، تا ۱۰ درصد تخفیف داریم.' });
});
