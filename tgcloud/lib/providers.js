// Pure AI-provider logic (no 'sdk' import — testable with plain node).
// Provider configs live in the `settings` table (see lib/db.js) and are
// entered by the admin from inside the bot (/admin) — no redeploy.
// A key is NEVER logged or echoed; display uses maskKey (last 4 chars).

export const PRESETS = {
  gemini: {
    name: 'Gemini',
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash-image',
    hint: 'فقط کلید API گوگل (AI Studio) لازم است.',
  },
  openai: {
    name: 'OpenAI',
    kind: 'openai_compat',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-image-1',
    hint: 'فقط کلید API اوپن‌ای‌آی لازم است.',
  },
  openrouter: {
    name: 'OpenRouter',
    kind: 'openai_compat',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash-image',
    hint: 'فقط کلید OpenRouter لازم است؛ مدل را می‌توان عوض کرد.',
  },
  manus: {
    name: 'Manus',
    kind: 'manus',
    baseUrl: 'https://api.manus.ai/v1',
    model: 'manus-1.6-lite',
    hint: 'فقط ادمین کلید اضافه می‌کند — هر اکانت ~۱۰ رندر در روز؛ کلیدها به ترتیب از بالا تا پرشدن سهمیه استفاده می‌شوند، بعد کلید بعدی.',
  },
  custom: {
    name: 'کاستوم',
    kind: 'openai_compat',
    baseUrl: '',
    model: '',
    hint: 'هر سه فیلد (Base URL، مدل، کلید) را خودت وارد کن.',
  },
};

export function maskKey(key) {
  if (!key) return '(خالی)';
  if (key.length <= 4) return '****';
  return '****' + key.slice(-4);
}

const HTTP_URL_RE = /^https?:\/\/[^\s/$.?#][^\s]*$/i;

// Returns a Persian error string, or null when valid.
export function validateBaseUrl(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!HTTP_URL_RE.test(raw)) {
    return 'Base URL معتبر نیست (باید با http:// یا https:// شروع شود).';
  }
  if (typeof URL === 'function') {
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return 'Base URL معتبر نیست (باید با http:// یا https:// شروع شود).';
      }
    } catch {
      return 'Base URL معتبر نیست (باید با http:// یا https:// شروع شود).';
    }
  }
  return null;
}

export function providerRoles(p) {
  return Array.isArray(p?.roles) ? p.roles : ['image', 'chat'];
}

export function hasProviderRole(p, role) {
  return providerRoles(p).includes(role);
}

export function toggleRoleOnProvider(p, role) {
  const cur = providerRoles(p);
  const next = cur.includes(role) ? cur.filter((r) => r !== role) : [...cur, role];
  return { ...p, roles: next };
}

export function sortProviders(providers) {
  return [...(providers || [])].sort(
    (a, b) => (a.order ?? a.createdAt ?? 0) - (b.order ?? b.createdAt ?? 0),
  );
}

export function filterProvidersByRole(providers, role) {
  return sortProviders(providers).filter((p) => hasProviderRole(p, role));
}

export function removeRoleFromProvider(p, role) {
  const remaining = providerRoles(p).filter((r) => r !== role);
  if (remaining.length === 0) return { deleted: true, provider: null };
  return { deleted: false, provider: { ...p, roles: remaining } };
}

export function reorderProviderUp(providers, id, role) {
  const list = filterProvidersByRole(providers, role);
  const idx = list.findIndex((p) => p.id === id);
  if (idx <= 0) return null;
  const normalized = list.map((p, i) => ({ ...p, order: i + 1 }));
  const prev = normalized[idx - 1];
  const curr = normalized[idx];
  const tmp = prev.order;
  prev.order = curr.order;
  curr.order = tmp;
  return normalized;
}

export const MODEL_SUGGESTIONS = {
  gemini: {
    image: ['gemini-2.5-flash-image', 'gemini-2.0-flash-exp-image-generation'],
    chat: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
  },
  openai: {
    image: ['gpt-image-1', 'dall-e-3'],
    chat: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
  },
  openrouter: {
    image: ['google/gemini-2.5-flash-image', 'openai/gpt-image-1'],
    chat: ['deepseek/deepseek-chat-v3-0324:free', 'google/gemini-2.5-flash', 'openai/gpt-4o-mini'],
  },
  manus: {
    image: ['manus-1.6-lite', 'manus-1.6'],
    chat: ['manus-1.6-lite'],
  },
};

export function suggestedModelsForPreset(presetId, roles) {
  const entry = MODEL_SUGGESTIONS[presetId];
  if (!entry) return [];
  const isChatOnly = Array.isArray(roles) && roles.includes('chat') && !roles.includes('image');
  return isChatOnly ? (entry.chat || []) : (entry.image || []);
}

export function defaultModelForPreset(presetId, roles) {
  const list = suggestedModelsForPreset(presetId, roles);
  if (list.length > 0) return list[0];
  return PRESETS[presetId]?.model || '';
}

export function createProviderDraft(
  presetId,
  suffix = Math.random().toString(36).slice(2, 6),
  roles = ['image', 'chat'],
) {
  const preset = PRESETS[presetId];
  if (!preset) return null;
  const resolvedRoles = Array.isArray(roles) && roles.length ? roles : ['image', 'chat'];
  return {
    id: `${presetId}-${Date.now()}-${suffix}`,
    preset: presetId,
    name: preset.name,
    kind: preset.kind,
    baseUrl: preset.baseUrl,
    model: defaultModelForPreset(presetId, resolvedRoles),
    apiKey: '',
    roles: resolvedRoles,
  };
}

// Returns a Persian error string, or null when valid.
export function validateProvider(cfg) {
  if (!cfg) return 'ارائه‌دهنده‌ای انتخاب نشده.';
  if (cfg.kind !== 'gemini' && cfg.kind !== 'openai_compat' && cfg.kind !== 'manus') {
    return 'نوع ارائه‌دهنده نامعتبر است.';
  }
  const urlErr = validateBaseUrl(cfg.baseUrl);
  if (urlErr) return urlErr;
  if (!String(cfg.model || '').trim()) return 'نام مدل خالی است.';
  if (!String(cfg.apiKey || '').trim()) return 'کلید API خالی است.';
  return null;
}

export function providerSummary(cfg) {
  return (
    `${cfg.name} | ${cfg.kind}\n` +
    `Base: ${cfg.baseUrl}\n` +
    `Model: ${cfg.model}\n` +
    `Key: ${maskKey(cfg.apiKey)}`
  );
}

// English prompt sent to the image model with the photos attached.
export const RENDER_PROMPT =
  'Place the exact sofa from the reference image(s) into the room photo. ' +
  "Keep the sofa's exact shape, design, fabric pattern and colors unchanged. " +
  "Scale it realistically to fit the room, use correct perspective, and match " +
  "the room's lighting and shadows. Put the sofa on the floor in the free " +
  'space of the room. Photorealistic interior photo. Do not change the room\'s ' +
  "walls, floor, or other furniture.";

// Pure request builders (shared by the GH Actions worker and tests).
export function buildGeminiBody(sofaImages, roomImage, modelNameFa) {
  const parts = [{
    text: RENDER_PROMPT + `\nSofa model: ${modelNameFa}. ` +
      'First image is the room, the following images are the sofa reference.',
  }];
  for (const img of [roomImage, ...sofaImages]) {
    parts.push({ inline_data: { mime_type: 'image/jpeg', data: img.toString('base64') } });
  }
  return {
    contents: [{ parts }],
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
  };
}

export function buildOpenAiFields(model) {
  return { model, prompt: RENDER_PROMPT, n: '1', size: '1024x1024' };
}

// Lightweight connectivity check: GET {base}/models (no image generated).
// fetchImpl defaults to global fetch; callers in tgcloud pass fetch from 'sdk'. Returns { ok, msg }.
export async function testProvider(
  cfg,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  timeoutMs = 20000,
) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, msg: 'امکان ارسال درخواست شبکه در این محیط وجود ندارد.' };
  }
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl && typeof setTimeout === 'function'
    ? setTimeout(() => ctrl.abort(), timeoutMs)
    : null;
  try {
    const base = String(cfg.baseUrl).trim().replace(/\/$/, '');
    const url = cfg.kind === 'manus' ? `${base}/tasks?limit=1` : `${base}/models`;
    const headers = cfg.kind === 'gemini'
      ? { 'x-goog-api-key': cfg.apiKey }
      : cfg.kind === 'manus'
        ? { API_KEY: cfg.apiKey }
        : { Authorization: `Bearer ${cfg.apiKey}` };
    const opts = ctrl ? { headers, signal: ctrl.signal } : { headers };
    const res = await fetchImpl(url, opts);
    if (res.status >= 200 && res.status < 300) return { ok: true, msg: 'اتصال برقرار شد ✅' };
    if (res.status === 401 || res.status === 403) {
      return { ok: false, msg: 'کلید قبول نشد (401/403) — کلید را بررسی کن.' };
    }
    return { ok: false, msg: `سرویس کد ${res.status} برگرداند.` };
  } catch (err) {
    if (err && err.name === 'AbortError') return { ok: false, msg: 'اتصال تایم‌اوت شد — Base URL را بررسی کن.' };
    return { ok: false, msg: 'به Base URL وصل نشد — آدرس را بررسی کن.' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
