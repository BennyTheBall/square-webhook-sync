import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { pages, shopFeed, shopOrder, amazonOrder, walmartOrder } from '../preview/feeds.js';
import { squareFeed, countsFor } from '../preview/squareFeed.js';
import { reconcile, sources } from '../preview/reconcile.js';
import { notificationApp, pollQueue } from '../preview/notifications.js';
import { schedule, cycle } from '../preview/store.js';
import { recheck } from '../preview/recheck.js';

const now = Date.parse('2026-12-10T15:00:00Z');
const since = '2026-12-09T00:00:00Z';
const catalog = [{ SKU: 's', GTIN: '123', AmazonSKU: 'a', Token: 'v' }];
const locationId = 'shop';
const shop = (id, n = 1) => ({
  id,
  name: '#' + id,
  createdAt: since,
  updatedAt: since,
  lineItems: {
    pageInfo: { hasNextPage: false },
    nodes: [{ currentQuantity: n, sku: 's', variant: { barcode: '123' } }],
  },
});
const order = (id) => shopOrder('shopify', 'site', shop(id));
const stock = (quantity) => ({
  type: 'count',
  locationId,
  variationId: 'v',
  quantity,
  version: now,
  includedReceipts: [],
  calculated: now,
});
const feeds = Object.fromEntries(sources.map((s) => [s, async () => []]));
const options = { feeds, previous: [], countsFor: async () => [stock(4)], catalog, now, since, locationId };

test('report verifies exact live SKU and Square deduction without changing the saved review', async () => {
  const receipt = { type:'receipt',receiptId:'r',locationId,version:1,transactions:['tx'],
    reference:'Shopify #1',completed:true,completedAt:now,items:[{variationId:'v',quantity:1}] };
  const sale = { type:'sale',id:'a',transaction:'tx',variationId:'v',quantity:1,occurred:now-100 };
  const previous = [order('1'),receipt,sale];
  const opts = {...options,previous,catalog:[]};
  const { report, journal } = await reconcile(opts);
  const readers = {order:async()=>order('1'),receipt:async()=>receipt,variation:async()=>({sku:'s'})};
  const run = () => recheck({...opts,report,journal,readers});
  assert.deepEqual((await run()).matchedReceipts,['r']);
  assert.equal(report.review.length,2);
  readers.variation = async()=>({sku:'wrong'});
  assert.equal((await run()).review.length,2);
  readers.variation = async()=>({sku:'s'});
  sale.quantity = 2;
  assert.equal((await run()).review[0].reason,'Awaiting Square deduction');
  readers.order = async()=>{throw new Error('unavailable')};
  assert.equal((await run()).complete,false);
});

test('direct order recheck reads a repaired variant SKU even with unchanged timestamp', async () => {
  const row = shop('4020');
  row.lineItems.nodes[0] = { sku:null,currentQuantity:1,variant:{sku:'s',barcode:'123'} };
  const store = {domain:'site',key:'strawberry',accessMethod:'admin_token',accessToken:'test'};
  const fresh = await shopFeed(store,{},null,async()=>({data:{order:row}}),'4020');
  assert.equal(fresh.items[0].sku,'s');
});

test('zeroed supplier lines in the saved journal need no catalog mapping', async () => {
  const previous = [{ ...order('3850'), items: [{ sku: 'external', supplier: false, quantity: 0 }] }];
  const { report } = await reconcile({ ...options, previous });
  assert.deepEqual(report.review, []);
  assert.deepEqual(report.holds, []);
});

test('mixed Collective baskets keep the local line and exclude only assigned supplier units', async () => {
  const row = shop('mixed');
  row.lineItems.nodes.push({ id: 'ext', sku: 'external', currentQuantity: 1 });
  row.fulfillmentOrders = { pageInfo: {}, nodes: [{
    assignedLocation: { name: 'Supplier via Shopify Collective' },
    lineItems: { pageInfo: {}, nodes: [{ lineItem: { id: 'ext' }, totalQuantity: 1 }] },
  }] };
  const { report } = await reconcile({ ...options, previous: [shopOrder('shopify', 'site', row)] });
  assert.equal(report.exclusions.supplierLines, 1);
  assert.equal(report.holds.length, 1);
  assert.equal(report.complete, true);
});

test('explicit reset hides previous shipments and receipts, retaining open and newly shipped orders', async () => {
  const baseline = { type: 'baseline', id: locationId, start: now, resetAt: now };
  const previous = [baseline, order('open'), { ...order('old'), shippedAt: now - 1 },
    { ...order('today'), shippedAt: now }, { type: 'receipt', receiptId: 'old', completedAt: now - 1 }];
  const { report } = await reconcile({ ...options, previous });
  assert.equal(report.holds.length, 2);
  assert.equal(report.exclusions.historicalOrders, 1);
  assert.equal(report.exclusions.historicalReceipts, 1);
});

test('missing live Shopify variant does not reject the entire order feed', async () => {
  const latest = order('1');
  delete latest.items[0].barcode;
  const run = () => reconcile({ ...options, previous: [order('1')], feeds: { ...feeds, shopify: async () => [latest,order('2')] } });
  const { report } = await run();
  assert.equal(report.stats.shopify, 2);
  assert.equal(report.holds.length, 2);
  latest.items[0].quantity++;
  assert.equal((await run()).report.stats.shopify, undefined);
});

test('Shopify catalog edits and Collective changes do not block other orders', async () => {
  const old = order('3977');
  old.items[0].barcode = null;
  const supplier = { ...order('4052'), items: [{ supplier: true, quantity: 4, barcode: 'old' }] };
  const incoming = [
    { ...old, items: [{ ...old.items[0], barcode: 'Flowers002' }] },
    { ...supplier, items: [{ supplier: true, quantity: 2 }] },
    order('new'),
  ];
  const { report, journal } = await reconcile({
    ...options, previous: [old, supplier], feeds: { ...feeds, shopify: async () => incoming },
  });
  assert.equal(report.stats.shopify, 3);
  assert.equal(report.holds.length, 2);
  assert.equal(report.review.length, 0);
  assert.equal([...journal.values()].find(o => o.orderId === '3977').items[0].barcode, null);
});

test('Collective-only edits in a mixed order are ignored but local units are checked', async () => {
  const mixed = order('mixed');
  mixed.items.push({ supplier: true, quantity: 1 });
  const changed = structuredClone(mixed);
  changed.items[1].quantity = 2;
  const run = () => reconcile({ ...options, previous: [mixed], feeds: { ...feeds, shopify: async () => [changed] } });
  assert.equal((await run()).report.holds.length, 1);
  changed.items[0].quantity = 2;
  assert.equal((await run()).report.stats.shopify, undefined);
});

test('a later scan cannot age out an outstanding shipment', async () => {
  const old = { ...order('old'), shippedAt: Date.parse(since) - 2 * 86400000 };
  const recent = { ...order('recent'), shippedAt: now };
  const first = await reconcile({ ...options, previous: [old, recent] });
  assert.equal(first.report.exclusions.historicalOrders, 1);
  const next = await reconcile({ ...options, previous: [...first.changes.values()], since: '2027-01-10T00:00:00Z' });
  assert.deepEqual(next.report.holds, first.report.holds);
  assert.equal(next.report.holds.length, 1);
});

test('unmapped standalone product does not prevent unrelated shadow calculations', async () => {
  const unknown = { ...order('unknown'), items: [{ sku: 'missing', quantity: 1 }] };
  const { report } = await reconcile({ ...options, previous: [unknown, order('known')] });
  assert.equal(report.complete, false);
  assert.equal(report.inventory[0].targets.shopify, 3);
});

test('a changed mapping retains the original hold and suppresses proposals', async () => {
  const first = await reconcile({ ...options, feeds: { ...feeds, shopify: async () => [order('1')] } });
  const next = await reconcile({
    ...options,
    previous: [...first.changes.values()],
    catalog: [{ ...catalog[0], Token: 'replacement' }],
  });
  assert.equal(next.report.holds[0].token, 'v');
  assert.equal(next.report.review[0].reason, 'Changed mapping');
  assert.deepEqual(next.report.inventory[0].targets, {});
});

test('large Shopify baskets are complete and consistent across line pages', async () => {
  const store = { domain: 'site', key: 'nwt', accessMethod: 'admin_token', accessToken: 'test' };
  const read = updatedAt => async (url, headers, { variables }) => {
    if (variables.id) return { data: { order: { updatedAt, lineItems: shop('1').lineItems } } };
    const row = shop('1');
    row.lineItems.pageInfo = { hasNextPage: true, endCursor: 'more' };
    return { data: { orders: { nodes: [row], pageInfo: { hasNextPage: false } } } };
  };
  const [row] = await shopFeed(store, {}, since, read(since));
  assert.equal(row.items.length, 2);
  await assert.rejects(shopFeed(store, {}, since, read('changed')), /basket changed/);
});

test('Shopify full pagination, cancellation and line truncation protection', async () => {
  const rows = await shopFeed(
    { domain: 'site', key: 'nwt', accessMethod: 'admin_token', accessToken: 'test' },
    {},
    since,
    async (url, headers, { variables }) => ({
      data: {
        orders: {
          nodes: [variables.after ? { ...shop('2'), cancelledAt: since } : shop('1')],
          pageInfo: { hasNextPage: !variables.after, endCursor: 'next' },
        },
      },
    }),
  );
  assert.deepEqual(
    rows.map((r) => [r.channel, r.items[0].quantity]),
    [
      ['nwt', 1],
      ['nwt', 0],
    ],
  );
  const truncated = shop('3');
  truncated.lineItems.pageInfo.hasNextPage = true;
  assert.throws(() => shopOrder('nwt', 'site', truncated));
  await assert.rejects(pages(async () => [[], 'repeat']));
});

test('Amazon cancelled and merchant shipments and Walmart partial cancellation', () => {
  const amz = (status) =>
    amazonOrder('seller', {
      orderId: 'a1',
      createdTime: since,
      lastUpdatedTime: since,
      fulfillment: { fulfillmentStatus: status },
      orderItems: [{ product: { sellerSku: 'a' }, quantityOrdered: 3 }],
    });
  assert.equal(amz('CANCELLED').items[0].quantity, 0);
  assert.equal(amz('SHIPPED').items[0].quantity, 3);
  const line = {
    item: { sku: 's' },
    orderLineQuantity: { amount: '3' },
    orderLineStatuses: {
      orderLineStatus: [
        { status: 'Cancelled', statusQuantity: { amount: '1' } },
        { status: 'Shipped', statusQuantity: { amount: '2' } },
      ],
    },
  };
  const row = { purchaseOrderId: 'w', orderDate: now, orderLines: { orderLine: [line] } };
  assert.equal(walmartOrder('us', row, now).items[0].quantity, 2);
  line.orderLineQuantity.amount = '4';
  assert.throws(() => walmartOrder('us', row, now));
});

test('four sales through normalized Square search, adjustments and counts with mixed register and automated postings', async () => {
  let previous = [];
  for (let step = 0; step <= 4; step++) {
    const id = String(step);
    const read = async (url) => {
      if (url.includes('counts'))
        return {
          counts: [
            {
              catalog_object_id: 'v',
              location_id: locationId,
              state: 'IN_STOCK',
              quantity: String(4 - step),
              calculated_at: new Date(now).toISOString(),
            },
          ],
        };
      if (!step) return {};
      if (url.includes('changes'))
        return {
          changes: [
            {
              adjustment: {
                id,
                transaction_id: 'p' + id,
                from_location_id: locationId,
                from_state: 'IN_STOCK',
                to_state: 'SOLD',
                quantity: '1',
                catalog_object_id: 'v',
                occurred_at: new Date(now - 1000).toISOString(),
              },
            },
          ],
        };
      return {
        orders: [
          {
            id,
            version: 1,
            location_id: locationId,
            state: 'COMPLETED',
            closed_at: new Date(now - 1000).toISOString(),
            reference_id: step % 2 ? 'Shopify #' + id : null,
            tenders: [{ payment_id: 'p' + id }],
            discounts: [{ name: 'Website Shipping' }],
            line_items: [{ catalog_object_id: 'v', quantity: '1' }],
          },
        ],
      };
    };
    const config = { locationId, apiBaseUrl: 'mock' };
    const { report, changes } = await reconcile({
      ...options,
      previous,
      feeds: {
        ...feeds,
        shopify: async () => ['1', '2', '3', '4'].map(order),
        square: () => squareFeed(config, since, read),
      },
      countsFor: (tokens) => countsFor(config, tokens, now, read),
    });
    previous.push(...changes.values());
    assert.deepEqual(report.review, []);
    assert.equal(report.inventory[0].reserved, 4 - step);
    assert.equal(report.inventory[0].targets.shopify, 0);
    assert.equal(report.pooled.length, Math.floor(step / 2));
  }
});

test('missing evidence, different channels or later sales cannot consume a hold', async () => {
  const receipt = {
    type: 'receipt',
    receiptId: 'r',
    transactions: ['r'],
    version: 1,
    locationId,
    completed: true,
    completedAt: now - 100,
    adjustments: [{ label: 'Website Shipping' }],
    items: [{ variationId: 'v', quantity: 1 }],
  };
  const sale = { type: 'sale', id: 't', transaction: 'r', variationId: 'v', quantity: 1, occurred: now - 10 };
  for (const previous of [
    [order('1'), receipt],
    [order('1'), receipt, { ...sale, occurred: now + 1 }],
    [{ ...order('1'), createdAt: now }, receipt, sale],
    [{ ...order('1'), channel: 'nwt' }, receipt, sale],
  ]) {
    const { report } = await reconcile({ ...options, previous });
    assert.equal(report.inventory[0].reserved, 1);
    assert.deepEqual(report.inventory[0].targets, {});
  }
});

test('outage, mapping conflicts and stale revisions are conservative', async () => {
  const previous = [order('1')];
  const { report } = await reconcile({
    ...options,
    previous,
    feeds: {
      ...feeds,
      amazon: async () => {
        throw Error();
      },
      shopify: async () => [{ ...order('1'), version: 1, items: [] }],
    },
  });
  assert.equal(report.inventory[0].reserved, 1);
  assert.equal(report.complete, false);
  assert.deepEqual(report.inventory[0].targets, {});
  const bad = await reconcile({ ...options, previous, catalog: [...catalog, { SKU: 's', Token: 'other' }] });
  assert.match(bad.report.review[0].reason, /ambiguous/);
});

test('Shopify HMAC, Square signature and Walmart Basic gate notification writes', async (t) => {
  const calls = [];
  const url = 'https://example.org/shadow/square';
  const app = notificationApp({
    stores: [{ domain: 'site', key: 'strawberry', clientSecret: 'secret' }],
    notify: async (s) => calls.push(s),
    walmartAuth: 'u:p',
    squareAuth: { key: 'key', url },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const post = async (source, headers) =>
    (
      await fetch('http://127.0.0.1:' + server.address().port + '/shadow/' + source, {
        method: 'POST',
        body: '{}',
        headers,
      })
    ).status;
  assert.equal(await post('shopify', {}), 401);
  assert.equal(
    await post('shopify', {
      'x-shopify-shop-domain': 'site',
      'x-shopify-hmac-sha256': createHmac('sha256', 'secret').update('{}').digest('base64'),
    }),
    200,
  );
  assert.equal(
    await post('square', {
      'x-square-hmacsha256-signature': createHmac('sha256', 'key')
        .update(url + '{}')
        .digest('base64'),
    }),
    200,
  );
  assert.equal(await post('walmart', { authorization: 'Basic dTpw' }), 200);
  assert.deepEqual(calls, ['shopify', 'square', 'walmart']);
});

test('SQS messages acknowledged only after successful wake', async () => {
  const deleted = [];
  const queue = { receive: async () => [{ ReceiptHandle: '1' }], remove: async (id) => deleted.push(id) };
  await assert.rejects(
    pollQueue(queue, async () => {
      throw Error();
    }),
  );
  assert.deepEqual(deleted, []);
  await pollQueue(queue, async (source) => assert.equal(source, 'amazon'));
  assert.deepEqual(deleted, ['1']);
});

test('Eastern morning reconciliation, five-minute fallback and night report', () => {
  assert.equal(schedule(now, now - 1000, null, false).full, true);
  assert.equal(schedule(now, now - 1000, '2026-12-10', false).due, false);
  assert.equal(schedule(now, now - 300000, '2026-12-10', false).due, true);
  assert.equal(schedule(Date.parse('2026-12-11T04:56:00Z'), now, null, false).email, true);
});

test('SQL transaction rolls back and unlocks on failed report insert', async () => {
  const calls = [];
  const conn = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
      if (sql.includes('MAX')) return [[{ fullDay: null }]];
      return [[]];
    },
    execute: async (sql) => {
      if (sql.includes('INSERT INTO shadow_runs')) throw Error('test insert failure');
      return [[]];
    },
    beginTransaction: async () => calls.push('begin'),
    rollback: async () => calls.push('rollback'),
    release: () => calls.push('release'),
  };
  await assert.rejects(
    cycle({
      ...options,
      config: { square: { locationId }, tables: { skuTemp: 'SKU_Temp' } },
      db: { pool: { getConnection: async () => conn } },
    }),
    /test insert failure/,
  );
  assert.equal(calls.at(-5), 'begin');
  assert.match(calls.at(-4), /^INSERT INTO shadow_events/);
  assert.deepEqual(calls.slice(-3), [
    'rollback',
    "SELECT RELEASE_LOCK('reservation_shadow')",
    'release',
  ]);
});
