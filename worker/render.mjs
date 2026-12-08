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
import { buildGeminiBody, buildOpenAiFields, RENDER_PROMPT } from '../tgcloud/lib/providers.js';
import {
  isManusQuotaError,
  manusFailoverChain,
  manusTaskHitQuota,
  nextQuotaResetSec,
} from '../tgcloud/lib/rotation.js';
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

async function renderWithOpenRouter(provider, sofaImages, roomImage, modelName) {
  const url = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const promptText =
    RENDER_PROMPT +
    `\nSofa model: ${modelName}. ` +
    (sofaImages.length > 0
      ? 'First image is the room, the following images are the sofa reference.'
      : 'The image is the room.');
  const content = [
    { type: 'text', text: promptText },
    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${roomImage.toString('base64')}` } },
    ...sofaImages.slice(0, 3).map((img) => ({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${img.toString('base64')}` },
    })),
  ];
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: provider.model,
      modalities: ['image', 'text'],
      messages: [{ role: 'user', content }],
    }),
    signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OpenRouter HTTP ${res.status}`);
  const data = await res.json();
  const msg = data?.choices?.[0]?.message;
  for (const img of msg?.images || []) {
    const u = img?.image_url?.url || img?.url || '';
    const m = u.match(/^data:image\/[a-z0-9.+-]+;base64,(.+)$/i);
    if (m) return Buffer.from(m[1], 'base64');
  }
  if (Array.isArray(msg?.content)) {
    for (const part of msg.content) {
      const u = part?.image_url?.url || '';
      const m = u.match(/^data:image\/[a-z0-9.+-]+;base64,(.+)$/i);
      if (m) return Buffer.from(m[1], 'base64');
      const inline = part?.inline_data?.data || part?.inlineData?.data;
      if (inline) return Buffer.from(inline, 'base64');
    }
  }
  throw new Error('OpenRouter returned no image');
}

async function renderWithOpenAiCompat(provider, sofaImages, roomImage, modelName) {
  if (/openrouter\.ai/i.test(provider.baseUrl)) {
    return await renderWithOpenRouter(provider, sofaImages, roomImage, modelName);
  }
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

function extractManusImageUrl(task) {
  const imgRe = /\.(png|jpe?g|webp)(?:[?#].*)?$/i;
  const inputRe = /^(?:room|sofa\d*)\.(?:jpe?g|png|webp)$/i;
  const outputMsgs = Array.isArray(task?.output) ? task.output : [];
  const msgList = [
    ...(Array.isArray(task?.messages) ? task.messages : []),
    ...(Array.isArray(task?.data) ? task.data : []),
  ];
  const assistantMsgs = msgList.filter(
    (m) =>
      String(m?.role || '').toLowerCase() === 'assistant' ||
      m?.type === 'assistant_message' ||
      Boolean(m?.assistant_message),
  );
  const extraFiles = Array.isArray(task?.files) ? task.files : [];

  let bestOutputFileImg = '';
  let bestOutputFile = '';
  let bestImage = '';
  let bestTextFileUrl = '';

  const considerUrl = (node, rawUrl, fromText = false) => {
    if (typeof rawUrl !== 'string') return;
    const url = rawUrl.replace(/[),.]+$/, '').trim();
    if (!/^https?:\/\//i.test(url)) return;
    const urlBase = url.split(/[?#]/)[0].split('/').pop() || '';
    const names = [node?.fileName, node?.filename, node?.name, urlBase];
    if (names.some((n) => typeof n === 'string' && inputRe.test(n.trim()))) return;

    const mime = String(node?.mimeType || node?.mime_type || node?.content_type || '').toLowerCase();
    const isImg =
      mime.startsWith('image/') ||
      node?.type === 'image' ||
      imgRe.test(url) ||
      names.some((n) => typeof n === 'string' && imgRe.test(n));
    const isOut = node?.type === 'output_file';
    if (isOut && isImg && !bestOutputFileImg) bestOutputFileImg = url;
    else if (isOut && !bestOutputFile) bestOutputFile = url;
    else if (isImg && !bestImage) bestImage = url;
    else if (fromText && !bestTextFileUrl && /(?:manus|amazonaws|s3|cdn|storage|files)/i.test(url)) {
      bestTextFileUrl = url;
    }
  };

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }

    const directUrl =
      node.fileUrl ||
      node.file_url ||
      node.downloadUrl ||
      node.download_url ||
      node.url ||
      node.link ||
      node.href;
    considerUrl(node, directUrl, false);

    if (typeof node.text === 'string') {
      const matches = node.text.match(/https?:\/\/[^\s)>\]"']+/gi) || [];
      for (const m of matches) considerUrl(node, m, true);
    }

    for (const k of ['content', 'attachments', 'files', 'assistant_message']) {
      if (node[k]) visit(node[k]);
    }
  };

  visit(outputMsgs);
  if (!bestOutputFileImg) visit(assistantMsgs);
  if (!bestOutputFileImg && !bestOutputFile && !bestImage) visit(extraFiles);
  return bestOutputFileImg || bestOutputFile || bestImage || bestTextFileUrl;
}

async function renderWithManus(provider, sofaImages, roomImage, modelName) {
  const base = provider.baseUrl.replace(/\/$/, '');
  const attachments = [
    { filename: 'room.jpg', fileData: `data:image/jpeg;base64,${roomImage.toString('base64')}` },
    ...sofaImages.slice(0, 3).map((img, i) => ({
      filename: `sofa${i}.jpg`,
      fileData: `data:image/jpeg;base64,${img.toString('base64')}`,
    })),
  ];
  const prompt =
    RENDER_PROMPT +
    `\nSofa model: ${modelName}. ` +
    (sofaImages.length > 0
      ? 'First attached image (room.jpg) is the room; the following image(s) are the sofa reference. '
      : 'Attached image (room.jpg) is the room. ') +
    'Return the rendered photorealistic image as an output file.';

  const createRes = await fetch(`${base}/tasks`, {
    method: 'POST',
    headers: { API_KEY: provider.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt,
      agentProfile: provider.model || 'manus-1.6-lite',
      attachments,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!createRes.ok) throw new Error(`Manus HTTP ${createRes.status}`);
  const created = await createRes.json();
  const taskId = created?.task_id || created?.id || created?.data?.task_id || created?.data?.id;
  if (!taskId) throw new Error('Manus did not return a task_id');

  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const pollRes = await fetch(`${base}/tasks/${encodeURIComponent(taskId)}`, {
      headers: { API_KEY: provider.apiKey },
      signal: AbortSignal.timeout(30_000),
    });
    if (!pollRes.ok) throw new Error(`Manus poll HTTP ${pollRes.status}`);
    const task = await pollRes.json();
    const status = String(task?.status || '').toLowerCase();
    if (status === 'failed' || status === 'error' || status === 'cancelled') {
      throw new Error(`Manus ${status}`);
    }
    if (status === 'completed' || status === 'succeeded') {
      let imageUrl = extractManusImageUrl(task);
      let v2Data = null;
      if (!imageUrl) {
        const v2Base = base.replace(/\/v1$/i, '/v2');
        const v2Res = await fetch(
          `${v2Base}/task.listMessages?task_id=${encodeURIComponent(taskId)}&order=desc&limit=10`,
          {
            headers: {
              'x-manus-api-key': provider.apiKey.trim(),
              API_KEY: provider.apiKey.trim(),
            },
            signal: AbortSignal.timeout(30_000),
          },
        );
        if (v2Res.ok) {
          v2Data = await v2Res.json().catch(() => null);
          if (v2Data) imageUrl = extractManusImageUrl(v2Data);
        }
      }
      if (!imageUrl) {
        // "Completed" without an image usually means the account's daily
        // free image quota (10/10) is exhausted — classify it so the
        // failover loop can move to the next key.
        if (manusTaskHitQuota(task) || manusTaskHitQuota(v2Data)) {
          throw new Error('Manus quota: daily image generation limit reached for this account');
        }
        throw new Error('Manus completed without an output image');
      }
      console.log('[manus] selected output URL:', imageUrl);
      const imgRes = await fetch(imageUrl, { signal: AbortSignal.timeout(30_000) });
      if (!imgRes.ok) throw new Error(`Manus image download HTTP ${imgRes.status}`);
      return Buffer.from(await imgRes.arrayBuffer());
    }
  }
  throw new Error('Manus task timed out');
}

async function render(provider, sofaImages, roomImage, modelName) {
  if (provider.kind === 'manus') {
    return await renderWithManus(provider, sofaImages, roomImage, modelName);
  }
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (provider.kind === 'gemini') return await renderWithGemini(provider, sofaImages, roomImage, modelName);
      return await renderWithOpenAiCompat(provider, sofaImages, roomImage, modelName);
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

// Tell the bot that a Manus key hit its daily quota: markManusKey marks it
// unusable until the next 00:00 UTC reset and notifies the admin once.
async function markManusKeyExhausted(providerId) {
  if (!TGCLOUD_TOKEN || !providerId) return false;
  try {
    if (!_markClient) _markClient = makeClient(TGCLOUD_TOKEN);
    const result = await runJobModule(_markClient, 'lib/cron/markManusKey', {
      providerId,
      resetAt: nextQuotaResetSec(),
    });
    if (!result.ok) {
      console.warn(`markManusKey(${providerId}) failed: ${result.error?.message || 'unknown'}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`markManusKey(${providerId}) error: ${err.message}`);
    return false;
  }
}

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

    // Manus quota failover: the assigned key first, then the rest of the
    // pool (job.manusPool from listPending). A quota-exhausted key moves
    // the render to the next account.
    const chain = manusFailoverChain(provider, job.manusPool);
    let image = null;
    let renderErr = null;
    for (let i = 0; i < chain.length; i++) {
      try {
        console.log(`${tag} rendering with ${chain[i].kind}/${chain[i].model} (key #${i})…`);
        image = await render(chain[i], sofa, room, job.modelName || job.modelKey);
        renderErr = null;
        break;
      } catch (err) {
        renderErr = err;
        if (!isManusQuotaError(err.message) || i === chain.length - 1) throw err;
        console.warn(`${tag} key #${i} (${chain[i].name || chain[i].id || 'manus'}) hit its daily quota — failing over to the next key`);
        await markManusKeyExhausted(chain[i].id);
      }
    }
    if (!image && renderErr) throw renderErr;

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
      const userText = isManusQuotaError(err.message)
        ? 'ظرفیت رایگان امروزِ همه‌ی حساب‌های مانوس پر شده (هر حساب ۱۰ رندر در روز) 🕐\nسهمیه هر شب ساعت ۳:۳۰ بامداد به وقت ایران شارژ می‌شود؛ بعد از آن دوباره امتحان کن.'
        : 'ساختن تصویر این بار نشد 😔\nیه بار دیگه امتحان کن؛ اگه باز هم نشد، عکس اتاق رو با نور بهتر و زاویه‌ی روبه‌رو دوباره بفرست.';
      await tg('sendMessage', { chat_id: job.chatId, text: userText });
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
  // Each job may carry its own provider override (Manus key rotation —
  // every new Manus chat runs with the next key in the pool).
  for (const job of jobs) await runJob(job, job.provider || payload.provider);
}

// Only run when executed directly (importing this file in tests runs nothing).
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop());
if (isMain) main().catch((err) => { console.error(err); process.exit(1); });
