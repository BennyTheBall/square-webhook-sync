import { json, shopFeed } from './feeds.js';
import { normalizeReceipt } from './squareFeed.js';
import { reconcile, sources } from './reconcile.js';

export function reviewReaders(config, db, stores) {
  const square = (path) =>
    json(config.square.apiBaseUrl + '/v2/' + path, {
      Authorization: 'Bearer ' + config.square.accessToken,
      'Square-Version': config.square.apiVersion,
    });
  return {
    order: (row) => shopFeed(stores[row.channel], db, null, json, row.orderId),
    receipt: async (id) => {
      const { order } = await square('orders/' + encodeURIComponent(id));
      const receipt = {
        ...normalizeReceipt(order),
        state: order.state,
        createdAt: Date.parse(order.created_at),
      };
      if (order.state === 'OPEN' && order.tenders?.length === 1 && order.net_amount_due_money?.amount === 0) {
        const tender = order.tenders[0];
        const { payment } = await square('payments/' + encodeURIComponent(tender.payment_id || tender.id));
        receipt.paid = payment?.status === 'COMPLETED' && payment.order_id === order.id;
        receipt.prepared = order.fulfillments?.some((f) => f.state === 'PREPARED');
      }
      return receipt;
    },
    variation: async (token) => {
      const { object } = await square('catalog/object/' + encodeURIComponent(token));
      if (object?.id !== token || object.is_deleted || object.type !== 'ITEM_VARIATION') return null;
      return object.item_variation_data;
    },
  };
}

// Rebuild the email from a private copy. Never rewrite source revisions or grant
// a permanent catalog mapping based on a single historical receipt.
export async function recheck({ report, journal, catalog, readers, countsFor, locationId, now, emailRows }) {
  if (!report.review.length || !sources.every((s) => Object.hasOwn(report.stats, s))) return report;
  const rows = [...journal.values()];
  const receipts = new Set(report.review.map((i) => i.receiptId).filter(Boolean));
  const orders = new Set(report.review.map((i) => i.orderId).filter(Boolean));
  const failures = [];
  const extra = [];
  const status = new Map();
  const references = new Map();
  for (const row of rows) {
    if (row.type !== 'receipt' || !row.reference) continue;
    if (!references.has(row.reference)) references.set(row.reference, []);
    references.get(row.reference).push(row);
  }
  for (const [index, row] of rows.entries()) {
    if (row.type !== 'receipt' || !receipts.has(row.receiptId)) continue;
    try {
      const fresh = await readers.receipt(row.receiptId);
      if (fresh.receiptId !== row.receiptId || fresh.version < row.version || fresh.locationId !== locationId)
        throw new Error('Invalid receipt');
      rows[index] = fresh;
      status.set(row.receiptId, fresh);
    } catch {
      failures.push({ receiptId: row.receiptId, reason: 'Could not verify this receipt with Square.' });
    }
  }
  for (const [index, row] of rows.entries()) {
    if (row.type !== 'order' || !['shopify', 'nwt'].includes(row.channel)) continue;
    const ref = (row.channel === 'shopify' ? 'Shopify ' : 'NWT ') + (row.orderNumber || row.orderId);
    const linked = references.get(ref) ?? [];
    if (!orders.has(row.orderId) && !linked.some((r) => receipts.has(r.receiptId))) continue;
    try {
      const fresh = await readers.order(row);
      if (
        fresh.orderId !== row.orderId ||
        fresh.account !== row.account ||
        fresh.channel !== row.channel ||
        fresh.version < row.version
      )
        throw new Error('Invalid order');
      rows[index] = { ...fresh, mappings: row.mappings };
      status.set(row.orderId, fresh);
      const receipt = linked.length === 1 && status.get(linked[0].receiptId);
      if (!receipt?.completed || receipt.reference !== ref || receipt.items.length !== 1) continue;
      const lines = fresh.items.filter((i) => i.quantity && !i.supplier);
      const { variationId, quantity } = receipt.items[0];
      if (
        lines.length !== 1 ||
        !lines[0].sku ||
        lines[0].quantity !== quantity ||
        catalog.some((p) => p.Token === variationId || p.SKU === lines[0].sku)
      )
        continue;
      const variant = await readers.variation(variationId);
      if (variant?.sku === lines[0].sku)
        extra.push({ Token: variationId, SKU: variant.sku, VarName: variant.name, orderId: row.orderId });
    } catch {
      failures.push({
        source: row.channel,
        orderId: row.orderId,
        reason: 'Could not verify the latest order or catalog details.',
      });
    }
  }
  const refreshed = await reconcile({
    previous: rows,
    catalog,
    verified: extra,
    locationId,
    feeds: Object.fromEntries(sources.map((s) => [s, async () => []])),
    countsFor,
    now,
    since: new Date(now).toISOString(),
  });
  const result = refreshed.report;
  result.stats = report.stats;
  for (const issue of result.review) {
    const receipt = status.get(issue.receiptId);
    if (receipt) {
      issue.createdAt = receipt.createdAt;
      if (receipt.state === 'OPEN')
        issue.reason = receipt.paid
          ? 'Paid in Square. Check fulfillment' +
            (receipt.prepared ? ' (marked Prepared).' : ' (order still open).')
          : 'Square order is open. Verify its status before taking action.';
    }
    if (status.get(issue.orderId)?.onHold)
      issue.detail =
        'On hold in Shopify. ' +
        (!issue.sku && !issue.barcode ? 'No SKU or barcode on the variant.' : issue.sku || issue.barcode);
  }
  if (failures.length) {
    result.review.push(...failures);
    result.complete = false;
    for (const item of result.inventory) item.targets = {};
  }
  if (emailRows) emailRows.push(...rows);
  return result;
}
