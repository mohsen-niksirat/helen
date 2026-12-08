import { api } from 'sdk';
import { uniqueModels, findByText } from '../lib/catalog.js';
import { formatModelCard } from '../lib/formatters.js';

export default async function (inlineQuery) {
  if (!inlineQuery || !inlineQuery.id) return;
  const qId = inlineQuery.id;
  const rawQuery = (inlineQuery.query || '').trim();
  const results = [];
  try {
    let models = uniqueModels();
    if (rawQuery) {
      const one = findByText(rawQuery, models);
      models = one ? [one] : models.filter((m) => m.nameFa.includes(rawQuery));
    }
    for (const m of models) {
      results.push({
        type: 'article',
        id: `model_${m.key}`,
        title: `🛋 ${m.nameFa}`,
        description: (m.caption || '').slice(0, 100),
        input_message_content: {
          message_text: formatModelCard(m, 0),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        },
        reply_markup: {
          inline_keyboard: [[
            { text: '🛋 این مبل رو تو خونم ببین', url: `https://t.me/Helen_moblbot?start=model_${m.key}` },
          ]],
        },
      });
    }
    await api.answerInlineQuery({
      inline_query_id: qId,
      results: results.slice(0, 50),
      cache_time: 10,
      is_personal: true,
    });
  } catch (err) {
    console.error('Error answering inline query:', err);
    try {
      await api.answerInlineQuery({ inline_query_id: qId, results: [], cache_time: 2 });
    } catch {}
  }
}
