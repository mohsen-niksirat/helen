import { WorkflowEntrypoint } from 'cloudflare:workers';
import {
  isManusQuotaError,
  manusFailoverChain,
  manusTaskHitQuota,
  nextQuotaResetSec,
} from '../../tgcloud/lib/rotation.js';

// Report to the bot through the Telegram Serverless management API (the
// same POST /run the GitHub worker uses via tgcloud-api): run the
// lib/cron/markManusKey module with dynamic args so the drained key is
// marked unusable until the reset and the admin gets notified.
function tgcronEntrySource(jobModule) {
  return [
    '// Generated for a single /run call. Never deployed.',
    `import job from '../${jobModule}.js';`,
    '',
    'export default function (input) {',
    '  return job(input.args, input.tick);',
    '}',
    '',
  ].join('\n');
}

async function tgcloudRunModule(token, jobModule, args) {
  const base = (globalThis.TG_CLOUD_API_URL || 'https://cloud.telegram.org').replace(/\/+$/, '');
  const appId = String(token).split(':')[0];
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const getRes = await fetch(`${base}/${appId}/manage/get`, {
    headers,
    signal: AbortSignal.timeout(30_000),
  });
  if (!getRes.ok) throw new Error(`tgcloud GET /get HTTP ${getRes.status}`);
  const deployed = await getRes.json();
  const modules = deployed?.result?.canonical_modules || {};
  const entry = 'endpoints/tgcron_entry';
  const sources = { ...modules, [entry]: tgcronEntrySource(jobModule) };
  const runRes = await fetch(`${base}/${appId}/manage/run`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      module: entry,
      sources,
      args: { args, tick: { job: jobModule.split('/').pop(), runId: `cfworker-${Date.now()}` } },
      ctx: {},
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!runRes.ok) throw new Error(`tgcloud POST /run HTTP ${runRes.status}`);
  return runRes.json();
}

const TG_API = 'https://api.telegram.org';
const RENDER_TIMEOUT_MS = 150_000;

function buildRenderPrompt(sofaCount, modelName, productUrl = null) {
  const refNote =
    typeof productUrl === 'string' && productUrl.trim()
      ? ` Reference product page (for extra angles/details if needed): ${productUrl.trim()}.`
      : '';
  if (sofaCount > 0) {
    return (
      `Edit the room photo (room.jpg) by placing the EXACT sofa set (${modelName}) shown in the reference image(s) (sofa0.jpg, etc.) into the room. ` +
      'You MUST copy the exact wood frame, carving, armrests, legs, backrest shape, fabric color, and cushion pattern from the reference sofa photo(s) 1:1 — do NOT invent or substitute a different sofa style. ' +
      'If the room has people or an old sofa in the seating area, remove them and cleanly place this exact reference sofa in their place, matching room lighting, shadows, scale, and perspective. ' +
      "Preserve the room's walls, floor, ceiling, windows, curtains, and background architecture. Photorealistic interior photo." +
      refNote
    );
  }
  return (
    `Generate a new edited photo of the living room by placing a luxury classic/neoclassical sofa set (${modelName}) into the living area. ` +
    'Carefully remove any people sitting on the old sofa or present in the living area, and remove any existing old sofa or seating from that area so it is cleanly replaced by the new luxury sofa set (or placed naturally on the floor if the space is empty). ' +
    "Keep the sofa set's classic design, proportions, upholstery, and colors cohesive and unchanged. " +
    "Take the room's natural lighting, floor, walls, and camera perspective into account so the sofa has realistic scale, perspective, and shadows. " +
    "Preserve the room's walls, floor, ceiling, windows, curtains, and background architecture. Photorealistic interior photo." +
    refNote
  );
}

const FAILURE_MESSAGE_FA =
  'ساختن تصویر این بار نشد 😔\nیه بار دیگه امتحان کن؛ اگه باز هم نشد، عکس اتاق رو با نور بهتر و زاویه‌ی روبه‌رو دوباره بفرست.';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function bytesToBase64(bytes) {
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function resolveModelName(model) {
  if (typeof model === 'string') return model.trim();
  if (model && typeof model === 'object') {
    return String(model.nameFa || model.key || '').trim();
  }
  return '';
}

function isValidProvider(p) {
  return Boolean(
    p &&
      typeof p === 'object' &&
      (p.kind === 'gemini' || p.kind === 'openai_compat' || p.kind === 'manus') &&
      typeof p.baseUrl === 'string' &&
      /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(p.baseUrl.trim()) &&
      typeof p.model === 'string' &&
      p.model.trim() &&
      typeof p.apiKey === 'string' &&
      p.apiKey.trim(),
  );
}

function validatePayload(body) {
  if (!body || typeof body !== 'object') return 'invalid JSON payload';
  if (body.jobId === undefined || body.jobId === null || String(body.jobId).trim() === '') {
    return 'jobId is required';
  }
  if (body.chatId === undefined || body.chatId === null || String(body.chatId).trim() === '') {
    return 'chatId is required';
  }
  if (!resolveModelName(body.model)) {
    return 'model is required';
  }
  if (typeof body.roomFileId !== 'string' || !body.roomFileId.trim()) {
    return 'roomFileId is required';
  }
  if (
    body.sofaFileIds !== undefined &&
    (!Array.isArray(body.sofaFileIds) ||
      body.sofaFileIds.some((id) => typeof id !== 'string' || !id.trim()))
  ) {
    return 'sofaFileIds must be an array of non-empty strings';
  }
  const p = body.provider;
  if (!p || typeof p !== 'object') return 'provider is required';
  if (p.kind !== 'gemini' && p.kind !== 'openai_compat' && p.kind !== 'manus') {
    return 'provider.kind must be gemini, openai_compat, or manus';
  }
  if (typeof p.baseUrl !== 'string' || !/^https?:\/\/[^\s/$.?#][^\s]*$/i.test(p.baseUrl.trim())) {
    return 'provider.baseUrl must be a valid http(s) URL';
  }
  if (typeof p.model !== 'string' || !p.model.trim()) {
    return 'provider.model is required';
  }
  if (typeof p.apiKey !== 'string' || !p.apiKey.trim()) {
    return 'provider.apiKey is required';
  }
  if (body.caption !== undefined && typeof body.caption !== 'string') {
    return 'caption must be a string';
  }
  if (body.replyMarkup !== undefined && (typeof body.replyMarkup !== 'object' || body.replyMarkup === null)) {
    return 'replyMarkup must be an object';
  }
  if (body.isAdmin !== undefined && typeof body.isAdmin !== 'boolean') {
    return 'isAdmin must be a boolean';
  }
  if (body.manusTaskId !== undefined && body.manusTaskId !== null && typeof body.manusTaskId !== 'string') {
    return 'manusTaskId must be a string';
  }
  if (body.productUrl !== undefined && body.productUrl !== null && typeof body.productUrl !== 'string') {
    return 'productUrl must be a string';
  }
  if (body.fallbackProviders !== undefined && body.fallbackProviders !== null) {
    if (!Array.isArray(body.fallbackProviders) || body.fallbackProviders.length > 4) {
      return 'fallbackProviders must be an array of at most 4 providers';
    }
    for (const fp of body.fallbackProviders) {
      if (!isValidProvider(fp)) return 'fallbackProviders contains an invalid provider';
    }
  }
  return null;
}

async function tgCall(botToken, method, body, isForm = false) {
  const url = `${TG_API}/bot${botToken}/${method}`;
  const res = await fetch(
    url,
    isForm
      ? { method: 'POST', body }
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  );
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
  }
  return data.result;
}

async function downloadTelegramFileB64(botToken, fileId) {
  const file = await tgCall(botToken, 'getFile', { file_id: fileId });
  const res = await fetch(`${TG_API}/file/bot${botToken}/${file.file_path}`);
  if (!res.ok) {
    throw new Error(`Telegram file download failed: HTTP ${res.status}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  return bytesToBase64(bytes);
}

function buildGeminiBody(sofaB64s, roomB64, modelName, productUrl = null) {
  const parts = [
    {
      text:
        buildRenderPrompt(sofaB64s.length, modelName, productUrl) +
        (sofaB64s.length > 0
          ? ' First image is the room, the following images are the sofa reference.'
          : ' The attached image is the room.'),
    },
  ];
  for (const b64 of [roomB64, ...sofaB64s]) {
    parts.push({ inline_data: { mime_type: 'image/jpeg', data: b64 } });
  }
  return {
    contents: [{ parts }],
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
  };
}

function parseGeminiImageB64(data) {
  const candidates = data?.candidates || [];
  for (const cand of candidates) {
    for (const part of cand?.content?.parts || []) {
      const inline = part.inlineData || part.inline_data;
      if (inline?.data) return inline.data;
    }
  }
  throw new Error('Gemini returned no image');
}

function sanitizeErrorMessage(msg, secrets = []) {
  let out = String(msg || 'unknown error');
  for (const s of secrets) {
    if (typeof s === 'string' && s.trim()) {
      out = out.split(s.trim()).join('[REDACTED]');
    }
  }
  out = out
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/sk-(?:proj-|or-v1-)?[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/bot\d+:[A-Za-z0-9_-]{10,}/g, 'bot[REDACTED]')
    .replace(/(?:x-goog-api-key|api_key)[:=]\s*\S+/gi, '[REDACTED_HEADER]')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > 200 ? `${out.slice(0, 197)}...` : out;
}

async function readErrorSnippet(res) {
  try {
    const text = await res.text();
    if (!text) return '';
    try {
      const parsed = JSON.parse(text);
      const msg = parsed?.error?.message || parsed?.message || parsed?.error;
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
    } catch {
      // Not JSON; fall through to raw snippet.
    }
    return text.trim().slice(0, 140);
  } catch {
    return '';
  }
}

async function renderWithGemini(provider, sofaB64s, roomB64, modelName, productUrl = null) {
  const url = `${provider.baseUrl.trim().replace(/\/$/, '')}/models/${provider.model.trim()}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'x-goog-api-key': provider.apiKey.trim(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(buildGeminiBody(sofaB64s, roomB64, modelName, productUrl)),
    signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
  });
  if (!res.ok) {
    const snippet = await readErrorSnippet(res);
    throw new Error(snippet ? `Gemini HTTP ${res.status}: ${snippet}` : `Gemini HTTP ${res.status}`);
  }
  return parseGeminiImageB64(await res.json());
}

function extractDataUriB64(url) {
  if (typeof url !== 'string') return '';
  const m = url.match(/^data:image\/[a-z0-9.+-]+;base64,(.+)$/i);
  return m ? m[1] : '';
}

function parseOpenRouterImageB64(data) {
  const msg = data?.choices?.[0]?.message;
  for (const img of msg?.images || []) {
    const url = img?.image_url?.url || img?.url;
    const b64 = extractDataUriB64(url);
    if (b64) return b64;
  }
  if (Array.isArray(msg?.content)) {
    for (const part of msg.content) {
      const b64 =
        extractDataUriB64(part?.image_url?.url) ||
        part?.inline_data?.data ||
        part?.inlineData?.data;
      if (b64) return b64;
    }
  }
  throw new Error('OpenRouter returned no image');
}

async function renderWithOpenRouter(provider, sofaB64s, roomB64, modelName, productUrl = null) {
  const url = `${provider.baseUrl.trim().replace(/\/$/, '')}/chat/completions`;
  const promptText =
    buildRenderPrompt(sofaB64s.length, modelName, productUrl) +
    (sofaB64s.length > 0
      ? ' First image is the room, the following images are the sofa reference.'
      : ' The attached image is the room.');

  const content = [
    { type: 'text', text: promptText },
    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${roomB64}` } },
    ...sofaB64s.slice(0, 3).map((b64) => ({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${b64}` },
    })),
  ];

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${provider.apiKey.trim()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: provider.model.trim(),
      modalities: ['image', 'text'],
      messages: [{ role: 'user', content }],
    }),
    signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
  });
  if (!res.ok) {
    const snippet = await readErrorSnippet(res);
    throw new Error(snippet ? `OpenRouter HTTP ${res.status}: ${snippet}` : `OpenRouter HTTP ${res.status}`);
  }
  return parseOpenRouterImageB64(await res.json());
}

async function renderWithOpenAiCompat(provider, sofaB64s, roomB64, modelName, productUrl = null) {
  if (/openrouter\.ai/i.test(provider.baseUrl)) {
    return await renderWithOpenRouter(provider, sofaB64s, roomB64, modelName, productUrl);
  }
  const url = `${provider.baseUrl.trim().replace(/\/$/, '')}/images/edits`;
  const form = new FormData();
  form.append('image', new Blob([base64ToBytes(roomB64)], { type: 'image/jpeg' }), 'room.jpg');
  sofaB64s.slice(0, 3).forEach((b64, i) => {
    form.append('image', new Blob([base64ToBytes(b64)], { type: 'image/jpeg' }), `sofa${i}.jpg`);
  });
  form.append('model', provider.model.trim());
  form.append('prompt', buildRenderPrompt(sofaB64s.length, modelName, productUrl));
  form.append('n', '1');
  form.append('size', '1024x1024');

  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey.trim()}` },
    body: form,
    signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
  });
  if (!res.ok) {
    const snippet = await readErrorSnippet(res);
    throw new Error(snippet ? `image API HTTP ${res.status}: ${snippet}` : `image API HTTP ${res.status}`);
  }
  const data = await res.json();
  if (data?.data?.[0]?.b64_json) {
    return data.data[0].b64_json;
  }
  const imgUrl = data?.data?.[0]?.url;
  if (typeof imgUrl === 'string' && /^https?:\/\//i.test(imgUrl)) {
    const imgRes = await fetch(imgUrl, { signal: AbortSignal.timeout(30_000) });
    if (!imgRes.ok) throw new Error(`image URL download HTTP ${imgRes.status}`);
    return bytesToBase64(new Uint8Array(await imgRes.arrayBuffer()));
  }
  throw new Error('image API returned no image');
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp)(?:[?#].*)?$/i;
const INPUT_ATTACHMENT_RE = /^(?:room|sofa\d*)\.(?:jpe?g|png|webp)$/i;

function isInputAttachment(item, url) {
  const urlBase = String(url || '').split(/[?#]/)[0].split('/').pop() || '';
  const names = [item?.fileName, item?.filename, item?.name, urlBase];
  return names.some((n) => typeof n === 'string' && INPUT_ATTACHMENT_RE.test(n.trim()));
}

function isImageCandidate(item, url) {
  const mime = String(item?.mimeType || item?.mime_type || item?.content_type || '').toLowerCase();
  if (mime.startsWith('image/')) return true;
  if (item?.type === 'image') return true;
  const name = String(item?.fileName || item?.filename || item?.name || '');
  return IMAGE_EXT_RE.test(url) || IMAGE_EXT_RE.test(name);
}

function extractManusImageUrl(task) {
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
    if (!/^https?:\/\//i.test(url) || isInputAttachment(node, url)) return;
    const isImg = isImageCandidate(node, url);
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

    for (const key of ['content', 'attachments', 'files', 'assistant_message']) {
      if (node[key]) visit(node[key]);
    }
  };

  visit(outputMsgs);
  if (!bestOutputFileImg) visit(assistantMsgs);
  if (!bestOutputFileImg && !bestOutputFile && !bestImage) visit(extraFiles);
  return bestOutputFileImg || bestOutputFile || bestImage || bestTextFileUrl;
}

function summarizeManusOutput(task) {
  const tags = [];
  const describePart = (c) => {
    if (!c || typeof c !== 'object') return 'part';
    if (c.type === 'output_file') {
      const name = c.fileName || c.filename || c.name || '';
      const keys = Object.keys(c).slice(0, 6).join(',');
      return `output_file(${name ? `${name};` : ''}${keys})`;
    }
    return c.type || 'part';
  };
  const collect = (arr, label) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr.slice(0, 6)) {
      if (!item || typeof item !== 'object') continue;
      const role = item.role ? `${item.role}:` : '';
      const types = Array.isArray(item.content)
        ? item.content.map(describePart).slice(0, 4).join('+')
        : describePart(item);
      tags.push(`${label}[${role}${types}]`);
    }
  };
  collect(task?.output, 'out');
  collect(task?.messages, 'msg');
  collect(task?.files, 'file');
  return tags.length ? tags.join(' ').slice(0, 180) : `keys:${Object.keys(task || {}).slice(0, 6).join(',')}`;
}

async function renderWithManus(provider, roomB64, sofaB64s, modelName, step, existingTaskId = null, onTaskCreated = null, attempt = 0, productUrl = null) {
  const base = provider.baseUrl.trim().replace(/\/$/, '');
  const noRetry = { retries: { limit: 0, delay: '1 second' } };
  const isContinue = typeof existingTaskId === 'string' && existingTaskId.trim().length > 0;

  const createTask = (withContinue) =>
    step.do(withContinue ? 'manus-continue-task' : `manus-create-task-${attempt}`, noRetry, async () => {
      const prompt = withContinue
        ? 'Please regenerate a better photorealistic version of the edited room with the same sofa model and attach the final image as an output file.\n' +
          'IMPORTANT: You MUST generate and attach the final edited room image as an output image file (e.g. result.png). Do not reply with text only.'
        : buildRenderPrompt(sofaB64s.length, modelName, productUrl) +
          (sofaB64s.length > 0
            ? ' First attached image (room.jpg) is the room; the following image(s) are the sofa reference. '
            : ' Attached image (room.jpg) is the room. ') +
          'Return the rendered photorealistic image as an output file.' +
          '\nIMPORTANT: You MUST generate and attach the final edited room image as an output image file (e.g. result.png). Do not reply with text only.';

      const body = {
        prompt,
        agentProfile: (provider.model && provider.model.trim()) || 'manus-1.6-lite',
      };
      if (withContinue) {
        body.taskId = existingTaskId.trim();
      } else {
        body.attachments = [
          { filename: 'room.jpg', fileData: `data:image/jpeg;base64,${roomB64}` },
          ...sofaB64s.slice(0, 3).map((b64, i) => ({
            filename: `sofa${i}.jpg`,
            fileData: `data:image/jpeg;base64,${b64}`,
          })),
        ];
      }

      const res = await fetch(`${base}/tasks`, {
        method: 'POST',
        headers: {
          API_KEY: provider.apiKey.trim(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        const snippet = await readErrorSnippet(res);
        throw new Error(snippet ? `Manus HTTP ${res.status}: ${snippet}` : `Manus HTTP ${res.status}`);
      }
      const data = await res.json();
      const id = data?.task_id || data?.id || data?.data?.task_id || data?.data?.id;
      if (!id) throw new Error('Manus did not return a task_id');
      return String(id);
    });

  // Continuing an existing chat requires the SAME account that created it
  // (key rotation may have moved on) — if the continuation is rejected,
  // fall back to opening a fresh chat with the current key.
  let taskId = null;
  if (isContinue) {
    try {
      taskId = await createTask(true);
    } catch (err) {
      console.warn(`[manus] continue of task ${existingTaskId} failed (${err.message}) — creating a new chat`);
    }
  }
  if (!taskId) taskId = await createTask(false);

  if (typeof onTaskCreated === 'function') onTaskCreated(taskId);

  let completedWaitCount = 0;
  for (let i = 0; i < 29; i++) {
    await step.sleep(`manus-wait-${attempt}-${i}`, '5 seconds');
    const poll = await step.do(`manus-poll-${attempt}-${i}`, noRetry, async () => {
      const res = await fetch(`${base}/tasks/${encodeURIComponent(taskId)}`, {
        headers: { API_KEY: provider.apiKey.trim() },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        const snippet = await readErrorSnippet(res);
        throw new Error(snippet ? `Manus poll HTTP ${res.status}: ${snippet}` : `Manus poll HTTP ${res.status}`);
      }
      const task = await res.json();
      const status = String(task?.status || '').toLowerCase();
      if (status === 'failed' || status === 'error' || status === 'cancelled') {
        const reason = task?.error || task?.message || 'task failed';
        throw new Error(`Manus ${status}: ${reason}`);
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
          // A "completed" task can still have no image: the account's
          // daily free image quota (10/10) was exhausted. Detect it so
          // the failover loop can move to the next key.
          if (manusTaskHitQuota(task) || manusTaskHitQuota(v2Data)) {
            throw new Error('Manus quota: daily image generation limit reached for this account');
          }
          return { done: false, completedEmpty: true, summary: summarizeManusOutput(task) };
        }
        console.log('[manus] selected output URL:', imageUrl);
        // Never return image bytes from a step (1 MiB step-output cap):
        // only the tiny URL goes through; send_photo downloads it.
        return { done: true, imageUrl };
      }
      return { done: false };
    });
    if (poll.done) {
      return { imageUrl: poll.imageUrl, taskId };
    }
    if (poll.completedEmpty) {
      completedWaitCount++;
      if (completedWaitCount > 5) {
        throw new Error(`Manus completed without an output image (outputTypes: ${poll.summary})`);
      }
    }
  }

  throw new Error('Manus task timed out after 120s');
}

function buildAgainCallbackData(jobId, manusTaskId) {
  const full = manusTaskId ? `again:${jobId}:${manusTaskId}` : `again:${jobId}`;
  return full.length <= 64 ? full : `again:${jobId}`;
}

function withManusAgainButton(markup, jobId, manusTaskId) {
  const againData = buildAgainCallbackData(jobId, manusTaskId);
  if (!markup || !Array.isArray(markup.inline_keyboard)) {
    return {
      inline_keyboard: [
        [{ text: '🔄 دوباره بساز', callback_data: againData }],
        [{ text: '🛋 مدل‌های دیگه', callback_data: 'm:models' }],
      ],
    };
  }
  const baseData = `again:${jobId}`;
  return {
    ...markup,
    inline_keyboard: markup.inline_keyboard.map((row) =>
      Array.isArray(row)
        ? row.map((btn) =>
            btn && btn.callback_data === baseData ? { ...btn, callback_data: againData } : btn,
          )
        : row,
    ),
  };
}

async function fetchProductRefPhotosB64(productUrl) {
  try {
    const res = await fetch(productUrl, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    const html = await res.text();
    const rawUrls = [];
    for (const m of html.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
      if (/\/images\/products\//i.test(m[1])) rawUrls.push(m[1]);
    }
    if (rawUrls.length === 0) {
      const og = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
      if (og) rawUrls.push(og[1]);
    }
    const seen = new Set();
    const out = [];
    for (const raw of rawUrls) {
      let abs;
      try {
        abs = new URL(raw, productUrl).href;
      } catch {
        continue;
      }
      if (seen.has(abs)) continue;
      seen.add(abs);
      try {
        const imgRes = await fetch(abs, { signal: AbortSignal.timeout(10_000) });
        if (!imgRes.ok) continue;
        out.push(bytesToBase64(new Uint8Array(await imgRes.arrayBuffer())));
        if (out.length >= 2) break;
      } catch {
        // Skip failed image download.
      }
    }
    return out;
  } catch {
    return [];
  }
}

export class RenderWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const {
      jobId,
      chatId,
      model,
      roomFileId,
      sofaFileIds,
      provider,
      caption,
      replyMarkup,
      statusMessageId,
      isAdmin,
      manusTaskId,
      productUrl,
    } = event.payload;

    const modelName = resolveModelName(model);
    const resolvedProductUrl =
      typeof productUrl === 'string' && productUrl.trim()
        ? productUrl.trim()
        : model && typeof model === 'object' && typeof model.productUrl === 'string' && model.productUrl.trim()
          ? model.productUrl.trim()
          : null;
    const botToken = String(this.env.BOT_TOKEN || '').trim();
    if (!botToken) {
      throw new Error('BOT_TOKEN secret is not configured');
    }

    let stage = 'download_room';
    let lastManusTaskId = typeof manusTaskId === 'string' && manusTaskId.trim() ? manusTaskId.trim() : null;
    const noRetry = { retries: { limit: 0, delay: '1 second' } };

    try {
      stage = 'download_room';
      const roomB64 = await step.do('download_room', noRetry, async () => {
        return await downloadTelegramFileB64(botToken, roomFileId);
      });

      stage = 'download_sofa';
      const sofaIds = Array.isArray(sofaFileIds) ? sofaFileIds : [];
      const sofaB64s = [];
      for (let si = 0; si < sofaIds.length; si++) {
        // One step per photo so no single step output nears the 1 MiB cap.
        sofaB64s.push(
          await step.do(`download_sofa_${si}`, noRetry, async () =>
            downloadTelegramFileB64(botToken, sofaIds[si]),
          ),
        );
      }

      if (sofaB64s.length === 0 && resolvedProductUrl) {
        const refPhotos = await step.do('fetch_product_ref_photos', noRetry, async () =>
          fetchProductRefPhotosB64(resolvedProductUrl),
        );
        if (Array.isArray(refPhotos)) sofaB64s.push(...refPhotos);
      }

      stage = 'ai_render';
      // Image bytes must never leave a step (1 MiB step-output cap), so the
      // render result is either a tiny URL (Manus) or rendered inside the
      // send_photo step itself (Gemini / OpenAI-compatible / OpenRouter).
      let renderedImageUrl = null;
      if (provider.kind === 'manus') {
        // Manus drain policy — when a key hits its daily quota (10/10),
        // mark it unusable in the bot (admin gets notified) and fail over
        // to the next usable key from the pool.
        const chain = manusFailoverChain(
          provider,
          (Array.isArray(event.payload.fallbackProviders) ? event.payload.fallbackProviders : []),
        );
        let lastErr = null;
        for (let i = 0; i < chain.length; i++) {
          try {
            const res = await renderWithManus(
              chain[i],
              roomB64,
              sofaB64s,
              modelName,
              step,
              lastManusTaskId,
              (id) => {
                lastManusTaskId = id;
              },
              i,
              resolvedProductUrl,
            );
            renderedImageUrl = res.imageUrl;
            if (res.taskId) lastManusTaskId = res.taskId;
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            if (!isManusQuotaError(err?.message) || i === chain.length - 1) throw err;
            console.warn(`[job ${jobId}] Manus key #${i} (${chain[i].name || chain[i].id || 'manus'}) hit its daily quota — failing over to the next key`);
            if (chain[i].id && this.env.TGCLOUD_TOKEN) {
              try {
                await tgcloudRunModule(this.env.TGCLOUD_TOKEN, 'lib/cron/markManusKey', {
                  providerId: chain[i].id,
                  resetAt: nextQuotaResetSec(),
                });
              } catch (markErr) {
                console.warn(`[job ${jobId}] markManusKey failed: ${markErr.message}`);
              }
            }
          }
        }
        if (!renderedImageUrl && lastErr) throw lastErr;
      }

      stage = provider.kind === 'manus' ? 'send_photo' : 'ai_render';
      await step.do('send_photo', { retries: { limit: 0, delay: '1 second' }, timeout: '5 minutes' }, async () => {
        let imageBytes;
        let renderedMime = 'image/png';
        if (renderedImageUrl) {
          const imgRes = await fetch(renderedImageUrl, { signal: AbortSignal.timeout(30_000) });
          if (!imgRes.ok) throw new Error(`Manus image download HTTP ${imgRes.status}`);
          renderedMime = (imgRes.headers.get('content-type') || 'image/png').split(';')[0].trim();
          imageBytes = new Uint8Array(await imgRes.arrayBuffer());
        } else {
          const b64 =
            provider.kind === 'gemini'
              ? await renderWithGemini(provider, sofaB64s, roomB64, modelName, resolvedProductUrl)
              : await renderWithOpenAiCompat(provider, sofaB64s, roomB64, modelName, resolvedProductUrl);
          imageBytes = base64ToBytes(b64);
          stage = 'send_photo';
        }
        const ext = renderedMime === 'image/jpeg' ? 'jpg' : 'png';
        const form = new FormData();
        form.append('chat_id', String(chatId));
        form.append('photo', new Blob([imageBytes], { type: renderedMime }), `sofa-in-room.${ext}`);
        form.append('caption', caption || `مدل «${modelName}» توی اتاق شما ✨`);
        form.append('parse_mode', 'HTML');
        form.append('reply_markup', JSON.stringify(withManusAgainButton(replyMarkup, jobId, lastManusTaskId)));
        await tgCall(botToken, 'sendPhoto', form, true);

        if (statusMessageId) {
          try {
            await tgCall(botToken, 'deleteMessage', {
              chat_id: chatId,
              message_id: statusMessageId,
            });
          } catch {
            // Non-fatal if status message was already deleted.
          }
        }
      });

      console.log(`[job ${jobId}] delivered`);
      return { ok: true, jobId };
    } catch (err) {
      const safeDetail = sanitizeErrorMessage(err?.message || 'unknown error', [
        botToken,
        provider?.apiKey,
        String(this.env.WORKER_SECRET || '').trim(),
      ]);
      console.error(`[job ${jobId}] FAILED [${stage}]: ${safeDetail}`);

      const quotaFail = isManusQuotaError(err?.message);
      const errorText = quotaFail
        ? 'ظرفیت رایگان امروزِ همه‌ی حساب‌های مانوس پر شده (هر حساب ۱۰ رندر در روز) 🕐\nسهمیه هر شب ساعت ۳:۳۰ بامداد به وقت ایران شارژ می‌شود؛ بعد از آن «دوباره بساز» را بزن.'
        : isAdmin
          ? `${FAILURE_MESSAGE_FA}\n\nجزئیات فنی [${stage}]: ${safeDetail}`
          : FAILURE_MESSAGE_FA;

      const notifyFailure = async () => {
        if (statusMessageId) {
          try {
            await tgCall(botToken, 'deleteMessage', {
              chat_id: chatId,
              message_id: statusMessageId,
            });
          } catch {
            // Non-fatal if status message was already deleted.
          }
        }
        await tgCall(botToken, 'sendMessage', {
          chat_id: chatId,
          text: errorText,
          ...(jobId
            ? {
                reply_markup: {
                  inline_keyboard: [
                    [{ text: '🔄 دوباره بساز', callback_data: buildAgainCallbackData(jobId, lastManusTaskId) }],
                  ],
                },
              }
            : {}),
        });
      };

      try {
        await step.do('notify_failure', noRetry, notifyFailure);
      } catch {
        try {
          await notifyFailure();
        } catch {
          // Best-effort notification.
        }
      }
      throw err;
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/' && url.pathname !== '/render') {
      return json({ ok: false, error: 'not found' }, 404);
    }
    if (request.method !== 'POST') {
      return json({ ok: false, error: 'method not allowed' }, 405);
    }
    const workerSecret = String(env.WORKER_SECRET || '').trim();
    if (!workerSecret) {
      return json({ ok: false, error: 'worker secret not configured' }, 500);
    }

    const auth = request.headers.get('Authorization') || '';
    const token = (auth.startsWith('Bearer ') ? auth.slice(7) : '').trim();
    if (!timingSafeEqual(token, workerSecret)) {
      return json({ ok: false, error: 'unauthorized' }, 401);
    }

    let payload;
    try {
      payload = await request.json();
    } catch {
      return json({ ok: false, error: 'invalid JSON body' }, 400);
    }

    const validationErr = validatePayload(payload);
    if (validationErr) {
      return json({ ok: false, error: validationErr }, 400);
    }

    const instance = await env.RENDER_WORKFLOW.create({
      params: {
        jobId: payload.jobId,
        chatId: payload.chatId,
        model: payload.model,
        roomFileId: payload.roomFileId,
        sofaFileIds: Array.isArray(payload.sofaFileIds) ? payload.sofaFileIds : [],
        provider: payload.provider,
        caption: payload.caption,
        replyMarkup: payload.replyMarkup,
        statusMessageId: payload.statusMessageId,
        isAdmin: Boolean(payload.isAdmin),
        manusTaskId: typeof payload.manusTaskId === 'string' && payload.manusTaskId.trim() ? payload.manusTaskId.trim() : null,
        productUrl: typeof payload.productUrl === 'string' && payload.productUrl.trim() ? payload.productUrl.trim() : null,
        fallbackProviders: Array.isArray(payload.fallbackProviders) ? payload.fallbackProviders : [],
      },
    });

    return json({ ok: true, id: instance.id }, 202);
  },
};
