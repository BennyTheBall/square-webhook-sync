import { pages, json } from './feeds.js';
import { receiptChannels } from './reservations.js';

function square(config, path, fields, key, read) {
  return pages(async (cursor) => {
    const body = await read(
      config.apiBaseUrl + '/v2/' + path,
      {
        Authorization: 'Bearer ' + config.accessToken,
        'Square-Version': config.apiVersion,
        'Content-Type': 'application/json',
      },
      { ...fields, cursor },
    );
    if (body.errors?.length) throw new Error('Square read failed');
    return [body[key] ?? [], body.cursor];
  });
}

export function normalizeReceipt(row) {
  const adjustments = (row.discounts ?? []).map((d) => ({ label: d.name }));
  const items = [];
  for (const line of row.line_items ?? []) {
    if (/^(Website|Amazon|NWT|Walmart) (?:Shipping|(?:Price )?Adjustment|Fees?)$/i.test(line.name?.trim())) {
      adjustments.push({ label: line.name });
    } else {
      items.push({ variationId: line.catalog_object_id, quantity: Number(line.quantity) });
    }
  }
  const reference = row.reference_id || null;
  if (!receiptChannels({ adjustments }).length && !/^(Shopify|Amazon|Walmart|NWT) /.test(reference))
    return null;
  if (
    !items.length ||
    items.some((i) => !i.variationId || !Number.isSafeInteger(i.quantity) || i.quantity < 1)
  )
    throw new Error('Incomplete Square merchandise');
  return {
    type: 'receipt',
    receiptId: row.id,
    version: row.version,
    reference,
    adjustments,
    items,
    locationId: row.location_id,
    completedAt: Date.parse(row.closed_at),
    completed: row.state === 'COMPLETED' && !row.returns?.length && !row.refunds?.length,
    transactions: [row.id, ...(row.tenders ?? []).flatMap((t) => [t.payment_id, t.id])].filter(Boolean),
  };
}

export async function squareFeed(config, since, read = json) {
  const location_ids = [config.locationId];
  const orders = await square(
    config,
    'orders/search',
    {
      location_ids,
      query: {
        filter: { date_time_filter: { updated_at: { start_at: since } } },
        sort: { sort_field: 'UPDATED_AT', sort_order: 'ASC' },
      },
    },
    'orders',
    read,
  );
  const changes = await square(
    config,
    'inventory/changes/batch-retrieve',
    { location_ids, updated_after: since, types: ['ADJUSTMENT'] },
    'changes',
    read,
  );
  const sales = changes
    .map((c) => c.adjustment)
    .filter(
      (a) =>
        a?.transaction_id &&
        (a.from_location_id ?? a.location_id) === config.locationId &&
        a.from_state === 'IN_STOCK' &&
        a.to_state === 'SOLD',
    )
    .map((a) => ({
      type: 'sale',
      id: a.id,
      transaction: a.transaction_id,
      variationId: a.catalog_object_id,
      quantity: Number(a.quantity),
      occurred: Date.parse(a.occurred_at),
    }));
  return [...orders.map(normalizeReceipt).filter(Boolean), ...sales];
}

export async function countsFor(config, tokens, version, read = json) {
  const rows = [];
  for (let i = 0; i < tokens.length; i += 500) {
    const batch = await square(
      config,
      'inventory/counts/batch-retrieve',
      {
        location_ids: [config.locationId],
        states: ['IN_STOCK'],
        catalog_object_ids: tokens.slice(i, i + 500),
      },
      'counts',
      read,
    );
    for (const c of batch) {
      if (c.location_id !== config.locationId || c.state !== 'IN_STOCK') continue;
      if (!/^-?\d+$/.test(c.quantity)) throw new Error('Invalid stock');
      rows.push({
        type: 'count',
        variationId: c.catalog_object_id,
        quantity: Number(c.quantity),
        version,
        locationId: config.locationId,
        calculated: Date.parse(c.calculated_at),
        includedReceipts: [],
      });
    }
  }
  return rows;
}

// A sale adjustment must belong to exactly one receipt. Never infer from a drop in stock.
export function evidence(receipts, sales, counts) {
  const owners = new Map();
  for (const receipt of receipts) {
    for (const ref of new Set(receipt.transactions)) owners.set(ref, owners.has(ref) ? null : receipt);
  }
  const byToken = new Map(counts.map((c) => [c.variationId, c]));
  const sums = new Map();
  for (const sale of new Map(sales.map((s) => [s.id, s])).values()) {
    const owner = owners.get(sale.transaction);
    if (!owner || !sale.id || !Number.isSafeInteger(sale.quantity) || sale.quantity <= 0) continue;
    const count = byToken.get(sale.variationId);
    if (!count || !(sale.occurred > 0 && sale.occurred <= count.calculated)) continue;
    if (!sums.has(owner)) sums.set(owner, new Map());
    const totals = sums.get(owner);
    totals.set(count, (totals.get(count) || 0) + sale.quantity);
  }
  for (const [receipt, totals] of sums) {
    for (const [count, quantity] of totals) {
      const expected = receipt.items.reduce(
        (n, i) => n + (i.variationId === count.variationId ? i.quantity : 0),
        0,
      );
      if (expected === quantity) count.includedReceipts.push(receipt.receiptId);
    }
  }
}
