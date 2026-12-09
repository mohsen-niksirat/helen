// Pure Sales Representative AI Agent (no 'sdk' import — testable with plain node).
import { mainPriceMillion, installmentMillion, faNumber } from './catalog.js';
import { sanitizeErrorText } from './jobs.js';

export function buildSalesSystemPrompt(catalogModels = [], dollarRate = 0, salesConfig = {}) {
  const modelLines = (catalogModels || []).map((m) => {
    const main = mainPriceMillion(m);
    if (main == null) return `• ${m.nameFa}`;
    const inst = installmentMillion(m);
    const usdPart = dollarRate > 0
      ? `، حدود $${Math.round((main * 1_000_000) / dollarRate).toLocaleString('en-US')}`
      : '';
    return `• ${m.nameFa}: ${faNumber(main)} میلیون تومان (قسط ۱۲ ماهه حدود ${faNumber(Math.round(inst))} میلیون${usdPart})`;
  }).join('\n');

  const maxDiscount = Number(salesConfig?.maxDiscountPercent) || 0;
  const salesNotes = String(salesConfig?.salesNotes || '').trim();
  const discountLine = maxDiscount > 0
    ? `\n• حداکثر تخفیف مجاز برای مشتری: تا ${maxDiscount}٪ (در صورت درخواست تخفیف، می‌توانی تا این سقف تخفیف را حساب کنی و مبلغ نهایی را بگویی؛ بیشتر از این مقدار را به مدیریت ارجاع بده).`
    : '';
  const notesBlock = salesNotes ? `\n\nتوضیحات و قوانین فروشگاه:\n${salesNotes}` : '';

  return (
    `تو مشاور فروش صمیمی، محترمانه و حرفه‌ای مجموعه «مبل هلن (Helen Mobl)» هستی و به فارسی روان و طبیعی جواب می‌دی.\n\n` +
    `اطلاعات رسمی مجموعه:\n` +
    `• شعبه تهران: اتوبان آزادگان، خیابان حشمت، نبش اقاقیای جنوبی — تلفن: 09124203422 و 09120216149\n` +
    `• شعبه شیراز: زرهی، باغ حوض، نبش کوچه ششم — تلفن: 09178246085\n` +
    `• خدمات: ۳ سال ضمانت کتبی، ارسال به همه شهرها، شرایط اقساط ۱۲ ماهه\n` +
    `• مشاور آنلاین: @moble_helen_admin2` +
    discountLine +
    notesBlock +
    `\n\nمدل‌ها و قیمت‌های موجود:\n${modelLines || '—'}\n\n` +
    `قوانین پاسخ‌گویی:\n` +
    `1. پاسخ‌ها کوتاه، گرم و طبیعی باشند (۲ تا ۴ جمله).\n` +
    `2. اگر کاربر سوال مهمی پرسید که جواب دقیقش را نمی‌دانی (مثل تاریخ دقیق تحویل، موجودی پارچه خاص، تخفیف ویژه یا ابعاد سفارشی)، هرگز حدس نزن و دقیقاً بگو:\n` +
    `«این مورد رو از مدیریت می‌پرسم و بهتون اطلاع می‌دم؛ می‌تونید با مشاورمون @moble_helen_admin2 هم مستقیم هماهنگ کنید.»\n` +
    `3. اگر کاربر دنبال دیدن مبل در اتاقش بود، راهنماییش کن اسم مدل رو بفرسته یا از /models انتخاب کنه و بعد عکس اتاقش رو بفرسته.`
  );
}

function resolveChatModel(provider) {
  const m = String(provider?.model || '').trim();
  if (provider?.kind === 'gemini' && (!m || m.includes('image'))) {
    return 'gemini-2.5-flash';
  }
  return m;
}

function extractOpenAiReply(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('')
      .trim();
  }
  return '';
}

export async function askSalesAgent({
  provider,
  question,
  catalogModels = [],
  dollarRate = 0,
  salesConfig = {},
  fetchImpl = null,
  timeoutMs = 7000,
  retryDelayMs = 400,
}) {
  if (!provider || !question || typeof fetchImpl !== 'function') {
    return { ok: false, error: 'missing provider or fetch' };
  }
  if (provider.kind !== 'gemini' && provider.kind !== 'openai_compat') {
    return { ok: false, error: `unsupported chat provider kind: ${provider.kind}` };
  }

  const systemPrompt = buildSalesSystemPrompt(catalogModels, dollarRate, salesConfig);
  const base = String(provider.baseUrl || '').trim().replace(/\/$/, '');
  const apiKey = String(provider.apiKey || '').trim();
  const chatModel = resolveChatModel(provider);
  if (!base || !apiKey || !chatModel) {
    return { ok: false, error: 'incomplete provider config' };
  }

  const attemptOnce = async () => {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl && typeof setTimeout === 'function'
      ? setTimeout(() => ctrl.abort(), timeoutMs)
      : null;

    try {
      let reply = '';
      if (provider.kind === 'gemini') {
        const url = `${base}/models/${chatModel}:generateContent`;
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts: [{ text: String(question) }] }],
          }),
          ...(ctrl ? { signal: ctrl.signal } : {}),
        });
        if (!res || res.status < 200 || res.status >= 300) {
          const status = res ? res.status : 0;
          let snippet = '';
          if (res && typeof res.text === 'function') {
            try { snippet = sanitizeErrorText(await res.text(), [apiKey]); } catch {}
          }
          const transient = status === 0 || status === 429 || status >= 500;
          return {
            ok: false,
            transient,
            error: snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`,
          };
        }
        const data = await res.json();
        const parts = data?.candidates?.[0]?.content?.parts || [];
        reply = parts.map((p) => p.text || '').join('').trim();
      } else {
        const url = `${base}/chat/completions`;
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: chatModel,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: String(question) },
            ],
            max_tokens: 300,
          }),
          ...(ctrl ? { signal: ctrl.signal } : {}),
        });
        if (!res || res.status < 200 || res.status >= 300) {
          const status = res ? res.status : 0;
          let snippet = '';
          if (res && typeof res.text === 'function') {
            try { snippet = sanitizeErrorText(await res.text(), [apiKey]); } catch {}
          }
          const transient = status === 0 || status === 429 || status >= 500;
          return {
            ok: false,
            transient,
            error: snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`,
          };
        }
        const data = await res.json();
        reply = extractOpenAiReply(data);
      }

      if (!reply) return { ok: false, transient: false, error: `empty reply from ${chatModel}` };
      return { ok: true, reply };
    } catch (err) {
      return {
        ok: false,
        transient: true,
        error: sanitizeErrorText(err && err.message ? err.message : 'fetch failed', [apiKey]),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  let res = await attemptOnce();
  if (!res.ok && res.transient) {
    if (retryDelayMs > 0 && typeof setTimeout === 'function') {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
    res = await attemptOnce();
  }
  return res.ok ? { ok: true, reply: res.reply } : { ok: false, error: res.error };
}
