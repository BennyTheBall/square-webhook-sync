import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { evidence } from './squareFeed.js';
import { preview } from './reservations.js';

export const sources = ['shopify', 'nwt', 'amazon', 'walmart', 'square'];

function key(row) {
  const identity = row.type === 'order' ? [row.channel, row.account, row.orderId] : [row.receiptId ?? row.id];
  if (identity.some((v) => !v)) throw new Error('Missing identifier');
  return createHash('sha256')
    .update(JSON.stringify([row.type, ...identity]))
    .digest('hex');
}

function catalogIndex(catalog) {
  const index = new Map();
  for (const { Token, GTIN, SKU, AmazonSKU } of catalog) {
    for (const [name, field] of [
      ['sku:', GTIN],
      ['sku:', SKU],
      ['amazon:', AmazonSKU],
    ]) {
      const value = String(field ?? '').trim();
      if (!value || !Token) continue;
      if (!index.has(name + value)) index.set(name + value, new Set());
      index.get(name + value).add(Token);
    }
  }
  return (channel, item) => {
    const ids = new Set();
    const keys = [item.sku, item.barcode].filter(Boolean).map((value) => 'sku:' + value);
    if (channel === 'amazon' && item.sku) keys.push('amazon:' + item.sku);
    for (const name of keys) for (const token of index.get(name) ?? []) ids.add(token);
    return [...ids];
  };
}

function comparableOrder(row) {
  // Shopify returns the current variant barcode, not a historical order field.
  // Keep the saved barcode for matching. Without a SKU the barcode is identity.
  const items = row.items.filter(item => !item.supplier).map(item => {
    const { barcode, ...line } = item;
    return item.sku ? line : item;
  });
  return items.length ? { ...row, items } : null;
}

export async function reconcile({ previous, feeds, catalog, countsFor, locationId, now, since, verified = [] }) {
  const journal = new Map(previous.map((row) => [key(row), row]));
  const changes = new Map();
  const review = [];
  const blocked = new Set();
  const exclusions = { supplierLines: 0, historicalOrders: 0, historicalReceipts: 0 };
  // Never advance the initial boundary when replaying an unresolved hold.
  const baseline = previous.find(r => r.type === 'baseline') ??
    { type: 'baseline', id: locationId, start: Date.parse(since) };
  if (!journal.has(key(baseline))) changes.set(key(baseline), baseline);
  const stats = {};
  for (const source of sources) {
    try {
      const rows = await feeds[source](since);
      const updates = new Map();
      for (const row of rows) {
        const id = key(row);
        const old = updates.get(id) ?? journal.get(id);
        if (old && old.version > row.version) continue;
        if (old && old.version === row.version) {
          const { mappings, ...snapshot } = old;
          const incoming = JSON.parse(JSON.stringify(row));
          const shop = source === 'shopify' || source === 'nwt';
          const same = shop
            ? isDeepStrictEqual(comparableOrder(incoming), comparableOrder(snapshot))
            : isDeepStrictEqual(incoming, snapshot);
          if (!same) throw new Error('Conflicting revision');
          continue;
        }
        updates.set(id, JSON.parse(JSON.stringify({ ...row, mappings: old?.mappings })));
      }
      for (const [id, row] of updates) {
        journal.set(id, row);
        changes.set(id, row);
      }
      stats[source] = rows.length;
    } catch {
      review.push({ source, reason: 'Feed failed or inconsistent; retry required' });
    }
  }

  const resolve = catalogIndex(catalog);
  const orders = [];
  const receipts = [];
  const sales = [];
  const tokens = new Set();
  for (const row of journal.values()) {
    if (row.type === 'receipt') {
      if (row.completedAt > 0 && row.completedAt < baseline.start) exclusions.historicalReceipts++;
      else receipts.push(row);
    }
    if (row.type === 'sale') sales.push(row);
    if (row.type !== 'order') continue;
    const shipmentCutoff = baseline.resetAt ?? baseline.start - 86400000;
    if (row.shippedAt > 0 && row.shippedAt < shipmentCutoff) {
      exclusions.historicalOrders++;
      continue;
    }
    const local = row.items.filter(item => !item.supplier && item.quantity > 0);
    exclusions.supplierLines += row.items.filter(item => item.supplier).length;
    if (!local.length) continue;
    const items = [];
    const mappings = new Map(row.mappings);
    for (const item of local) {
      const identity = JSON.stringify([item.sku, item.barcode]);
      const candidates = resolve(row.channel, item);
      const exact = verified.find(v => v.orderId === row.orderId && v.SKU === item.sku);
      if (exact && !candidates.includes(exact.Token)) candidates.push(exact.Token);
      const resolved = candidates.length === 1 ? candidates[0] : null;
      const variationId = mappings.get(identity) || resolved;
      if (!resolved || resolved !== variationId) {
        candidates.forEach(token => blocked.add(token));
        if (variationId) blocked.add(variationId);
        review.push({
          source: row.channel,
          orderId: row.orderId,
          sku: item.sku,
          barcode: item.barcode,
          reason: resolved ? 'Changed mapping' : 'Missing or ambiguous mapping',
        });
        if (!variationId) continue;
      }
      mappings.set(identity, variationId);
      tokens.add(variationId);
      items.push({ variationId, quantity: item.quantity });
    }
    if (mappings.size !== (row.mappings?.length ?? 0))
      changes.set(key(row), { ...row, mappings: [...mappings] });
    const incomplete = items.length !== local.length;
    if (incomplete) items.forEach(i => blocked.add(i.variationId));
    if (items.length) orders.push({ ...row, items, incomplete });
  }
  let counts = [];
  try {
    counts = await countsFor([...tokens], now);
  } catch {
    review.push({ source: 'square', reason: 'Count refresh failed' });
  }
  evidence(receipts, sales, counts);
  const feedsReady = sources.every(source => Object.hasOwn(stats, source));
  const result = preview([...orders, ...receipts, ...counts], locationId, { poolManual: feedsReady, blocked });
  const complete = !review.length && !result.review.length;
  const receiptIndex = new Map(receipts.map(r => [r.receiptId, r]));
  for (const issue of result.review) {
    if (issue.token) blocked.add(issue.token);
    for (const item of receiptIndex.get(issue.receiptId)?.items ?? []) blocked.add(item.variationId);
    for (const token of issue.tokens ?? []) blocked.add(token);
  }
  for (const item of result.inventory) {
    if (!feedsReady || blocked.has(item.token)) item.targets = {};
  }
  return {
    changes,
    journal,
    report: { mode: 'shadow', complete, stats, exclusions, ...result, review: [...review, ...result.review] },
  };
}
