import test from 'node:test';
import assert from 'node:assert/strict';
import { preview } from '../preview/reservations.js';

const locationId = 'shop';
const variationId = 'A';
const items = (quantity, token = variationId) => [{ variationId: token, quantity }];
const order = (orderId, quantity = 1, channel = 'shopify', version = 1) => ({
  type: 'order',
  channel,
  account: 'main',
  orderId,
  items: items(quantity),
  version,
});
const count = (quantity, version = 1, ...includedReceipts) => ({
  type: 'count',
  locationId,
  variationId,
  quantity,
  version,
  includedReceipts,
});
const receipt = (receiptId, reference, quantity = 1) => ({
  type: 'receipt',
  locationId,
  receiptId,
  reference,
  completed: true,
  items: items(quantity),
  version: 1,
});
const link = (receiptId, orderId) => ({
  type: 'link',
  locationId,
  receiptId,
  orderId,
  account: 'main',
  channel: 'shopify',
});
const run = (...events) => preview(events, locationId);
const first = (...events) => run(...events).inventory[0];

function register(...labels) {
  return { ...receipt('pos', null), adjustments: labels.map((label) => ({ label })) };
}

test('shipping and adjustment markers suggest only exact same-channel baskets', () => {
  for (const [channel, label] of [
    ['shopify', 'Website Shipping'],
    ['amazon', 'Amazon Adjustment'],
    ['amazon', 'Amazon Price Adjustment'],
    ['walmart', 'Walmart Shipping'],
    ['nwt', 'NWT Adjustment'],
  ]) {
    const events = [
      count(4, 1, 'pos'),
      register(label),
      order('1', 1, channel),
      order('2', 2, channel),
      order('3', 1, channel === 'amazon' ? 'shopify' : 'amazon'),
    ];
    const result = run(...events);
    assert.deepEqual(result.review[0].candidates, [JSON.stringify([channel, 'main', '1'])]);
    assert.equal(result.inventory[0].reserved, 4);
    assert.equal(run(...events, order('4', 1, channel)).review[0].candidates.length, 2);
  }
});

test('manual confirmation requires consistent markers and deduction', () => {
  const events = [order('1'), register('Website Adjustment', 'Website Shipping'), link('pos', '1')];
  assert.equal(first(...events, count(4)).reserved, 1);
  assert.equal(first(...events, count(3, 2, 'pos')).reserved, 0);
  for (const sale of [register('Amazon Shipping'), register('Website Shipping', 'Amazon Shipping')]) {
    const result = run(order('1'), sale, count(3, 2, 'pos'), link('pos', '1'));
    assert.equal(result.review[0].reason, 'Conflicting channel evidence');
    assert.equal(result.inventory[0].reserved, 1);
  }
});

test('four overnight orders stay sold out through all Square postings and restock', () => {
  const events = [count(4), ...['1', '2', '3', '4'].map((n) => order(n))];
  const ids = [];
  for (let i = 1; i <= 4; i++) {
    const sale = receipt('r' + i, 'Shopify ' + i);
    ids.push(sale.receiptId);
    const snapshot = count(4 - i, i + 1, ...ids);
    for (const event of i % 2 ? [sale, snapshot] : [snapshot, sale]) {
      events.push(event, event);
      assert.equal(first(...events).available, 0);
    }
    assert.equal(first(...events).reserved, 4 - i);
  }
  assert.equal(first(...events, count(10, 6, ...ids)).available, 10);
});

test('all channels share inventory; same order numbers remain distinct', () => {
  const events = ['shopify', 'nwt', 'amazon', 'walmart'].map((channel) => order('1', 1, channel));
  assert.deepEqual(first(count(7), ...events).targets, { shopify: 3, nwt: 3, amazon: 3, walmart: 3 });
  const posted = ['Shopify', 'NWT', 'Amazon', 'Walmart'].map((label) => receipt(label, label + ' 1'));
  assert.equal(first(count(3, 2, ...posted.map((r) => r.receiptId)), ...events, ...posted).reserved, 0);
});

test('manual register sale needs explicit link, not just matching quantity', () => {
  const events = [count(3, 2, 'pos'), order('1'), receipt('pos', null)];
  assert.equal(first(...events).available, 2);
  assert.equal(first(...events, link('pos', '1'), link('pos', '1')).available, 3);
  assert.throws(() => run(...events, link('pos', '1'), link('pos', '2')), /already assigned/);
});

test('shipment and completed payment are not proof of a Square inventory deduction', () => {
  const events = [count(5), { ...order('1', 2), shipped: true }, receipt('r', 'Shopify 1', 2)];
  assert.equal(first(...events).available, 3);
  assert.equal(first(...events, count(3, 2, 'r')).reserved, 0);
});

test('partial posting, partial cancellation, full cancellation and stale order', () => {
  const events = [count(5, 2, 'r'), order('1', 3), receipt('r', 'Shopify 1')];
  assert.equal(first(...events).reserved, 2);
  assert.equal(first(...events, order('1', 2, 'shopify', 2)).reserved, 1);
  assert.equal(first(count(6), order('1', 0, 'shopify', 2), order('1')).available, 6);
});

test('ambiguous reference, mismatched item and excess postings cannot release holds', () => {
  const events = [order('1'), count(4, 2, 'r', 's')];
  const sale = receipt('r', 'Shopify 1');
  assert.equal(first(...events, sale, { ...order('1'), account: 'other' }).reserved, 2);
  assert.equal(first(...events, { ...sale, items: items(1, 'B') }).reserved, 1);
  assert.equal(first(...events, sale, receipt('s', 'Shopify 1')).reserved, 1);
  assert.throws(() => run(...events, sale, link('r', '2')), /conflicts/);
});

test('retry ignores old target and late count; missing count has no targets', () => {
  assert.equal(
    first(count(1, 2), count(8), order('1'), { type: 'retry', locationId, variationId, quantity: 8 })
      .available,
    0,
  );
  assert.deepEqual(first(order('1')).targets, {});
  assert.equal(first(count(-1)).available, 0);
});

test('reject conflicts, invalid quantities and wrong location', () => {
  assert.throws(() => run(order('1'), order('1', 2)), /Conflicting/);
  assert.throws(() => run(order('1', -1)), /Invalid units/);
  assert.throws(() => run({ ...count(9), locationId: 'elsewhere' }), /Wrong Square/);
});

test('1,000 duplicated and out-of-order sales reconcile without overselling', () => {
  const events = [];
  const ids = [];
  for (let i = 0; i < 1000; i++) {
    ids.push(String(i));
    const sale = receipt(String(i), 'Shopify ' + i);
    events.push(sale, order(String(i)), sale, order(String(i)));
  }
  assert.equal(first(...events, count(1000)).available, 0);
  assert.equal(first(...events, count(500, 2, ...ids.slice(0, 500))).available, 0);
  assert.equal(first(...events, count(0, 3, ...ids)).reserved, 0);
});
