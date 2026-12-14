import test from 'node:test';
import assert from 'node:assert/strict';
import {
  uniqueModels, findByMessageId, findByText,
  mainPriceMillion, installmentMillion, priceBlock,
  mergeSofaFileIds, planForwardedChannelPost, claimMediaGroupWith,
  parseSyncedChannelPost, findCodedItem, itemsForModel,
} from '../tgcloud/lib/catalog.js';
import { modelsListKeyboard, modelCardNavKeyboard } from '../tgcloud/lib/keyboards.js';
import { BY_MESSAGE_ID } from '../tgcloud/lib/seed_data.js';

test('catalog: includes base 8 models and expanded Helen Web catalog', () => {
  const models = uniqueModels();
  assert.ok(models.length >= 45);
  assert.ok(Object.keys(BY_MESSAGE_ID).length >= 110);
  const keys = new Set(models.map((m) => m.key));
  for (const k of [
    'mehragin', 'nadia', 'combo-queen-french', 'carlo',
    'combo-queen-chester', 'two-sofa-set-8', 'zhino', 'bedoon-taj',
  ]) {
    assert.ok(keys.has(k), `missing base model ${k}`);
  }
  // Sorted newest first (highest telegramMessageId / firstId descending)
  for (let i = 1; i < models.length; i++) {
    const prevId = models[i - 1].telegramMessageId || models[i - 1].firstId || 0;
    const currId = models[i].telegramMessageId || models[i].firstId || 0;
    assert.ok(prevId >= currId, `expected descending order at index ${i}`);
  }
});

test('catalog: every album member maps to its model', () => {
  assert.equal(findByMessageId(1541).key, 'mehragin');
  assert.equal(findByMessageId(1547).key, 'mehragin');
  assert.equal(findByMessageId(1558).key, 'mehragin'); // repost, same model
  assert.equal(findByMessageId(1600).key, 'zhino');
  assert.equal(findByMessageId(1604).key, 'carlo');
  assert.equal(findByMessageId(1615).key, 'bedoon-taj');
  assert.equal(findByMessageId(1583).key, 'combo-queen-chester');
  assert.equal(findByMessageId(1590).key, 'two-sofa-set-8');
});

test('catalog: gap ids (probably the album video) are unknown', () => {
  assert.equal(findByMessageId(1548), null);
  assert.equal(findByMessageId(1596), null);
  assert.equal(findByMessageId(1608), null);
  assert.equal(findByMessageId(9999), null);
});

test('catalog: text search Persian and latin', () => {
  assert.equal(findByText('ژینو').key, 'zhino');
  assert.equal(findByText(' ژینو ').key, 'zhino');
  assert.equal(findByText('کارلو').key, 'carlo');
  assert.equal(findByText('مهراگین').key, 'mehragin');
  assert.equal(findByText('carlo').key, 'carlo');
  assert.equal(findByText('zhino').key, 'zhino');
  assert.equal(findByText('مدل ناشناس'), null);
  assert.equal(findByText(''), null);
});

test('catalog: prices and installment', () => {
  const zhino = uniqueModels().find((m) => m.key === 'zhino');
  assert.equal(mainPriceMillion(zhino), 330);
  assert.equal(installmentMillion(zhino), 330 / 12);
  assert.match(priceBlock(zhino, 0), /330/);
  const nadia = uniqueModels().find((m) => m.key === 'nadia');
  assert.equal(mainPriceMillion(nadia), 309);
  assert.match(priceBlock(zhino, 100000), /معادل دلاری/);
  assert.doesNotMatch(priceBlock(zhino, 0), /معادل دلاری/);
});

test('catalog: forwarding a 7-item album (6 photos + 1 video) sends only 1 confirmation', () => {
  const model = findByMessageId(1610);
  assert.equal(model.key, 'bedoon-taj');

  let session = {};
  const confirmations = [];
  const unknownReplies = [];

  // 6 photos + 1 video (with hasPhoto=false, model=null) sharing the same media_group_id
  const items = [
    { mediaGroupId: 'mg-1610', hasPhoto: true, fileId: 'f1', model },
    { mediaGroupId: 'mg-1610', hasPhoto: true, fileId: 'f2', model },
    { mediaGroupId: 'mg-1610', hasPhoto: false, fileId: null, model: null }, // album video
    { mediaGroupId: 'mg-1610', hasPhoto: true, fileId: 'f3', model },
    { mediaGroupId: 'mg-1610', hasPhoto: true, fileId: 'f4', model },
    { mediaGroupId: 'mg-1610', hasPhoto: true, fileId: 'f5', model },
    { mediaGroupId: 'mg-1610', hasPhoto: true, fileId: 'f6', model },
  ];

  for (const item of items) {
    const plan = planForwardedChannelPost(session, item);
    if (plan.action === 'confirm') {
      session = plan.session;
      confirmations.push(item.fileId);
    } else if (plan.action === 'append') {
      session = plan.session;
    } else if (plan.action === 'unknown') {
      session = plan.session;
      unknownReplies.push(item);
    }
  }

  assert.equal(confirmations.length, 1);
  assert.equal(unknownReplies.length, 0);
  assert.equal(session.modelKey, 'bedoon-taj');
  assert.equal(session.lastMediaGroupId, 'mg-1610');
  assert.deepEqual(session.sofaFileIds, ['f1', 'f2', 'f3']); // capped at 3

  // Forwarding a different album with a new media_group_id confirms the new model cleanly
  const zhino = findByMessageId(1600);
  const nextPlan = planForwardedChannelPost(session, {
    mediaGroupId: 'mg-1600',
    hasPhoto: true,
    fileId: 'z1',
    model: zhino,
  });
  assert.equal(nextPlan.action, 'confirm');
  assert.equal(nextPlan.session.modelKey, 'zhino');
  assert.deepEqual(nextPlan.session.sofaFileIds, ['z1']);
  assert.equal(nextPlan.session.lastMediaGroupId, 'mg-1600');
});

test('catalog: mergeSofaFileIds deduplicates and caps at 3', () => {
  assert.deepEqual(mergeSofaFileIds(['a', 'b'], ['b', 'c', 'd']), ['a', 'b', 'c']);
});

test('catalog: claimMediaGroupWith grants atomic lock to exactly 1 of 5 concurrent updates', async () => {
  const seenKeys = new Set();
  const mockExec = async (sql, params) => {
    assert.match(sql, /^INSERT OR IGNORE INTO settings/);
    const k = params[':k'];
    if (seenKeys.has(k)) return { changes: 0 };
    seenKeys.add(k);
    return { changes: 1 };
  };

  const results = await Promise.all(
    [1, 2, 3, 4, 5].map(() => claimMediaGroupWith(mockExec, 65807806, 'mg-concurrent-1')),
  );
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(results.filter((r) => !r).length, 4);

  // When db.run omits `changes` (tgcloud driver), readFn token check still grants lock to exactly 1 of 5
  const kv = new Map();
  const noChangesExec = async (sql, params) => {
    const k = params[':k'];
    if (!kv.has(k)) kv.set(k, params[':v']);
    return {};
  };
  const readFn = async (k) => kv.get(k) ?? null;
  const results2 = await Promise.all(
    [1, 2, 3, 4, 5].map(() => claimMediaGroupWith(noChangesExec, 65807806, 'mg-no-changes', readFn)),
  );
  assert.equal(results2.filter(Boolean).length, 1);
  assert.equal(results2.filter((r) => !r).length, 4);
});

test('catalog: parseSyncedChannelPost extracts model name, priceToman, and telegramMessageId', () => {
  const parsed = parseSyncedChannelPost({
    fwdMid: 1705,
    caption: '🟢( مدل جدید ورساچه )\nست 8 نفره 420 میلیون\nضمانت 3 سال',
    fileId: 'photo-1705',
  });
  assert.equal(parsed.key, 'tg-1705');
  assert.equal(parsed.nameFa, 'جدید ورساچه');
  assert.equal(parsed.telegramMessageId, 1705);
  assert.equal(parsed.priceToman, 420_000_000);
  assert.deepEqual(parsed.sofaFileIds, ['photo-1705']);
});

test('catalog: every page of modelsListKeyboard has callback_data <= 64 UTF-8 bytes', () => {
  const models = uniqueModels();
  const totalPages = Math.ceil(models.length / 10);
  assert.ok(totalPages >= 3);
  for (let p = 0; p < totalPages; p++) {
    const kb = modelsListKeyboard(models, p, 10);
    for (const row of kb.inline_keyboard) {
      for (const btn of row) {
        if (btn.callback_data) {
          assert.ok(
            Buffer.byteLength(btn.callback_data, 'utf8') <= 64,
            `callback_data too long on page ${p}: ${btn.callback_data}`,
          );
        }
      }
    }
  }
  const lastKb = modelsListKeyboard(models, totalPages - 1, 10);
  const navRow = lastKb.inline_keyboard[lastKb.inline_keyboard.length - 2];
  assert.equal(navRow[navRow.length - 1].callback_data, 'models_page:0');
  assert.match(navRow[navRow.length - 1].text, /صفحه ۱/);

  const cardKb = modelCardNavKeyboard(0, models.length, 10);
  assert.equal(cardKb.inline_keyboard[0][0].callback_data, `model_idx:${models.length - 1}`);
  assert.equal(cardKb.inline_keyboard[0][1].callback_data, 'model_idx:1');
  assert.equal(cardKb.inline_keyboard[1][0].callback_data, 'models_page:0');
});

test('catalog: findCodedItem and itemsForModel return per-item deep-link entries', () => {
  const sofa = findCodedItem('mehragin_sofa');
  assert.equal(sofa.parentKey, 'mehragin');
  assert.equal(sofa.priceM, 385);
  assert.equal(sofa.telegramMessageId, 1541);
  assert.equal(findCodedItem('nonexistent'), null);

  const mehraginItems = itemsForModel('mehragin');
  assert.equal(mehraginItems.length, 3);
  assert.deepEqual(mehraginItems.map((i) => i.code), ['mehragin_sofa', 'mehragin_dining', 'mehragin_table']);
  assert.equal(itemsForModel('carlo').length, 6);
  assert.equal(itemsForModel('unknown').length, 0);

  for (const code of [
    'mehragin_sofa', 'carlo_sofa', 'dokane_sofa', 'tarkib_sofa', 'carlo1573_sofa',
    'nadia_sofa', 'abshari_sofa', 'marsey_sofa', 'z_sofa', 'sania_sofa', 'diba_sofa',
  ]) {
    const it = findCodedItem(code);
    assert.ok(it, `missing coded item ${code}`);
    assert.match(it.refPhotoUrl, /^https:\/\/mohsen-niksirat\.github\.io\/helen-web\/images\/products\/.+\.jpg$/);
  }
});
