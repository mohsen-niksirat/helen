import test from 'node:test';
import assert from 'node:assert/strict';
import {
  uniqueModels, findByMessageId, findByText,
  mainPriceMillion, installmentMillion, priceBlock,
} from '../tgcloud/lib/catalog.js';
import { BY_MESSAGE_ID } from '../tgcloud/lib/seed_data.js';

test('catalog: 8 unique models, 65 message ids', () => {
  const models = uniqueModels();
  assert.equal(models.length, 8);
  assert.equal(Object.keys(BY_MESSAGE_ID).length, 65);
  assert.deepEqual(models.map((m) => m.key), [
    'mehragin', 'nadia', 'combo-queen-french', 'carlo',
    'combo-queen-chester', 'two-sofa-set-8', 'zhino', 'bedoon-taj',
  ]);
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
