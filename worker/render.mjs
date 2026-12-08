// Render worker — runs on the GitHub Actions runner (NOT on tgcloud).
//
// Why: a tgcloud isolate caps at ~5-10s and ~128MB; a render takes
// 30-90s. The tgcloud bot only creates PENDING jobs. This worker,
// triggered every 2 minutes by .github/workflows/render-worker.yml:
//   1. reads the pending-jobs JSON produced by `npx tgcron run listPending`
//   2. downloads the sofa/room photos via Telegram getFile (BOT_TOKEN secret)
//   3. renders with the ACTIVE provider (Gemini native or OpenAI-compatible)
//   4. delivers the result with sendPhoto (+ price/installment/contact buttons)
//   5. marks the job done/failed back in tgcloud (`npx tgcron run markJob`)
//
// Usage: BOT_TOKEN=... TGCLOUD_TOKEN=... node worker/render.mjs pending.json
// Only Node built-ins + the pure builders from tgcloud/lib/providers.js.
// No secrets are ever printed to logs.
import { readFileSync } from 'node:fs';
import { buildGeminiBody, buildOpenAiFields } from '../tgcloud/lib/providers.js';
import { makeClient, runJobModule } from './tgcloudRun.mjs';

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const TGCLOUD_TOKEN = process.env.TGCLOUD_TOKEN || '';
const TG_API = 'https://api.telegram.org';
const RENDER_TIMEOUT_MS = 150_000;

// ---------------------------------------------------------------- pure helpers

// tgcron may print log lines around the JSON — extract the first {...} block.
export function extractJsonObject(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('no JSON object in tgcron output');
  return JSON.parse(text.slice(start, end + 1));
}

export function parseGeminiImage(data) {
  const candidates = data?.candidates || [];
  for (const cand of candidates) {
    for (const part of cand?.content?.parts || []) {
      const inline = part.inlineData || part.inline_data;
      if (inline?.data) return Buffer.from(inline.data, 'base64');
    }
  }
  throw new Error('Gemini returned no image');
}

export function parseOpenAiImage(data) {
  const b64 = data?.data?.[0]?.b64_json;
  if (!b64) throw new Error('image API returned no image');
  return Buffer.from(b64, 'base64');
}

// ---------------------------------------------------------------- Bot API

async function tg(method, body, isForm = false) {
  const url = `${TG_API}/bot${BOT_TOKEN}/${method}`;
  const res = await fetch(url, isForm ? { method: 'POST', body } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
  return data.result;
}

async function downloadPhoto(fileId) {
  const file = await tg('getFile', { file_id: fileId });
  const res = await fetch(`${TG_API}/file/bot${BOT_TOKEN}/${file.file_path}`);
  if (!res.ok) throw new Error(`download failed for ${file.file_path}`);
  return Buffer.from(await res.arrayBuffer());
}

// ---------------------------------------------------------------- render

async function renderWithGemini(provider, sofaImages, roomImage, modelName) {
  const url = `${provider.baseUrl.replace(/\/$/, '')}/models/${provider.model}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'x-goog-api-key': provider.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(buildGeminiBody(sofaImages, roomImage, modelName)),
    signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
  return parseGeminiImage(await res.json());
}

async function renderWithOpenAiCompat(provider, sofaImages, roomImage) {
  const url = `${provider.baseUrl.replace(/\/$/, '')}/images/edits`;
  const form = new FormData();
  form.append('image', new Blob([roomImage], { type: 'image/jpeg' }), 'room.jpg');
  sofaImages.slice(0, 3).forEach((img, i) => {
    form.append('image', new Blob([img], { type: 'image/jpeg' }), `sofa${i}.jpg`);
  });
  const fields = buildOpenAiFields(provider.model);
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}` },
    body: form,
    signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`image API HTTP ${res.status}`);
  return parseOpenAiImage(await res.json());
}

async function render(provider, sofaImages, roomImage, modelName) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (provider.kind === 'gemini') return await renderWithGemini(provider, sofaImages, roomImage, modelName);
      return await renderWithOpenAiCompat(provider, sofaImages, roomImage);
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------- mark back
// Marks a job done/failed in tgcloud via the management API (see
// worker/tgcloudRun.mjs). `tgcron run` cannot do this: it only passes the
// static args from tgcron.json. The client is created lazily once per
// worker run; if marking fails, the job stays 'processing' and the next
// listPending tick re-queues it as stale (self-healing, at most a duplicate
// delivery — the photo itself was already sent).
let _markClient = null;

async function markJob(jobId, status, error) {
  if (!TGCLOUD_TOKEN) {
    console.warn(`[job ${jobId}] TGCLOUD_TOKEN missing — cannot mark ${status}; job will be re-queued as stale.`);
    return false;
  }
  try {
    if (!_markClient) _markClient = makeClient(TGCLOUD_TOKEN);
    const result = await runJobModule(_markClient, 'lib/cron/markJob', {
      jobId, status, ...(error ? { error: String(error).slice(0, 200) } : {}),
    });
    if (!result.ok) {
      console.warn(`[job ${jobId}] markJob failed: ${result.error?.message || 'unknown'}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`[job ${jobId}] markJob error: ${err.message}`);
    return false;
  }
}

// ---------------------------------------------------------------- main

async function runJob(job, provider) {
  const tag = `[job ${job.jobId} ${job.modelKey}]`;
  try {
    console.log(`${tag} downloading photos…`);
    const room = await downloadPhoto(job.roomFileId);
    const sofa = [];
    for (const fid of job.sofaFileIds || []) sofa.push(await downloadPhoto(fid));

    console.log(`${tag} rendering with ${provider.kind}/${provider.model}…`);
    const image = await render(provider, sofa, room, job.modelName || job.modelKey);

    const form = new FormData();
    form.append('chat_id', String(job.chatId));
    form.append('photo', new Blob([image], { type: 'image/png' }), 'sofa-in-room.png');
    form.append('caption', job.caption || `مدل «${job.modelName}» توی اتاق شما ✨`);
    form.append('parse_mode', 'HTML');
    form.append('reply_markup', JSON.stringify({
      inline_keyboard: [
        [{ text: '🔄 دوباره بساز', callback_data: `again:${job.jobId}` }],
        [
          { text: '📞 تماس با مشاور', callback_data: `contact:${job.modelKey}` },
          { text: '🛋 مدل‌های دیگه', callback_data: 'm:models' },
        ],
      ],
    }));
    await tg('sendPhoto', form, true);

    if (job.statusMessageId) {
      try {
        await tg('deleteMessage', { chat_id: job.chatId, message_id: job.statusMessageId });
      } catch {}
    }
    await markJob(job.jobId, 'done');
    console.log(`${tag} delivered ✅`);
  } catch (err) {
    console.error(`${tag} FAILED: ${err.message}`);
    try {
      await tg('sendMessage', {
        chat_id: job.chatId,
        text: 'ساختن تصویر این بار نشد 😔\nیه بار دیگه امتحان کن؛ اگه باز هم نشد، عکس اتاق رو با نور بهتر و زاویه‌ی روبه‌رو دوباره بفرست.',
      });
    } catch {}
    await markJob(job.jobId, 'failed', err.message);
  }
}

async function main() {
  if (!BOT_TOKEN) {
    console.error('BOT_TOKEN is not set.');
    process.exit(1);
  }
  const file = process.argv[2] || 'pending.json';
  let payload;
  try {
    payload = extractJsonObject(readFileSync(file, 'utf-8'));
  } catch (err) {
    console.error(`cannot read ${file}: ${err.message}`);
    process.exit(1);
  }
  const jobs = payload.jobs || [];
  console.log(`pending jobs: ${jobs.length} (claimed ${payload.claimed || 0}, requeued ${payload.requeued || 0})`);
  if (jobs.length === 0) return;
  if (!payload.provider) {
    console.error('no active provider configured — marking jobs failed');
    for (const job of jobs) {
      try {
        await tg('sendMessage', { chat_id: job.chatId, text: 'هنوز موتور هوش مصنوعی تنظیم نشده ⚙️\nادمین باید اول از /admin یه ارائه‌دهنده اضافه کنه.' });
      } catch {}
      await markJob(job.jobId, 'failed', 'no active provider');
    }
    return;
  }
  for (const job of jobs) await runJob(job, payload.provider);
}

// Only run when executed directly (importing this file in tests runs nothing).
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop());
if (isMain) main().catch((err) => { console.error(err); process.exit(1); });
