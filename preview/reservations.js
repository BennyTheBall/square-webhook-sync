import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const labels = { shopify: 'Shopify', nwt: 'NWT', amazon: 'Amazon', walmart: 'Walmart' };

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function id(value) {
  check(typeof value === 'string' && value.trim() && value === value.trim(), 'Invalid identifier');
  return value;
}

function units(value) {
  check(Number.isSafeInteger(value) && value >= 0, 'Invalid units');
  return value;
}

function orderKey(order) {
  check(Object.hasOwn(labels, id(order.channel)), 'Unknown channel');
  return JSON.stringify([order.channel, id(order.account), id(order.orderId)]);
}

// Match WebOrdersToSquare/square-post.js, including its long-reference fallback.
function reference(order, key) {
  const number = order.orderNumber?.trim() || order.orderId;
  const label = labels[order.channel] + ' ' + number;
  if (label.length <= 40) return label;
  if (number.length <= 40) return number;
  return number.slice(0, 27) + '-' + createHash('sha256').update(key).digest('hex').slice(0, 12);
}

export function receiptChannels(receipt) {
  const channels = new Set();
  for (const { label } of receipt.adjustments ?? []) {
    const match = label
      ?.trim()
      .toLowerCase()
      .match(/^(website|amazon|walmart|nwt)\s+(?:shipping|(?:price\s+)?adjustment)$/);
    if (match) channels.add(match[1] === 'website' ? 'shopify' : match[1]);
  }
  return [...channels];
}

function totals(items) {
  check(Array.isArray(items) && items.length, 'Missing merchandise');
  const result = new Map();
  for (const item of items) {
    const token = id(item.variationId);
    result.set(token, units((result.get(token) || 0) + units(item.quantity)));
  }
  return result;
}

function latest(map, key, event) {
  check(units(event.version) > 0, 'Missing revision');
  const old = map.get(key);
  if (old?.version === event.version) {
    check(isDeepStrictEqual(old, event), 'Conflicting revision');
  }
  if (!old || event.version > old.version) map.set(key, event);
}

// Replay the same journal for order updates, Square count refreshes and retries.
// Each count is an authoritative snapshot, never a delta or a prior sync target.
export function preview(events, locationId, { poolManual = false, blocked = new Set() } = {}) {
  id(locationId);
  const orders = new Map();
  const counts = new Map();
  const receipts = new Map();
  const links = new Map();
  for (const event of events) {
    if (event.type === 'order') {
      totals(event.items);
      latest(orders, orderKey(event), event);
      continue;
    }
    check(event.locationId === locationId, 'Wrong Square location');
    switch (event.type) {
      case 'count':
        check(Number.isSafeInteger(event.quantity), 'Invalid Square count');
        check(Array.isArray(event.includedReceipts), 'Missing deduction evidence');
        event.includedReceipts.forEach(id);
        latest(counts, id(event.variationId), event);
        break;
      case 'receipt':
        totals(event.items);
        latest(receipts, id(event.receiptId), event);
        break;
      case 'link': {
        const key = orderKey(event);
        const receipt = id(event.receiptId);
        check(!links.has(receipt) || links.get(receipt) === key, 'Receipt already assigned');
        links.set(receipt, key);
        break;
      }
      case 'retry':
        id(event.variationId);
        break;
      default:
        throw new Error('Unrecognized event');
    }
  }

  const references = new Map();
  const pending = new Map();
  for (const [key, order] of orders) {
    const ref = reference(order, key);
    references.set(ref, references.has(ref) ? null : key);
    pending.set(key, totals(order.items));
  }

  const review = [];
  const manual = [];
  const matches = new Map();
  const matchedReceipts = [];
  for (const [receiptId, receipt] of receipts) {
    const automatic = references.get(receipt.reference);
    const key = links.get(receiptId) ?? automatic;
    check(!automatic || key === automatic, 'Link conflicts with receipt reference');
    if (!receipt.completed) {
      review.push({ receiptId, reason: 'Not completed' });
      continue;
    }
    check(receipt.completed === true, 'Invalid receipt status');
    const channels = receiptChannels(receipt);
    if (
      channels.length > 1 ||
      (channels.length && orders.has(key) && orders.get(key).channel !== channels[0])
    ) {
      review.push({ receiptId, reason: 'Conflicting channel evidence', channels });
      continue;
    }
    if (!orders.has(key)) {
      if (channels.length && !receipt.reference && !links.has(receiptId)) {
        manual.push({ receipt, channel: channels[0] });
      } else {
        review.push({ receiptId, reason: 'No unique order match' });
      }
      continue;
    }
    if (!matches.has(key)) matches.set(key, []);
    matches.get(key).push(receipt);
  }

  for (const [key, candidates] of matches) {
    const remaining = pending.get(key);
    // Do not let duplicate postings or extra merchandise free any other hold.
    const posted = totals(candidates.flatMap((r) => r.items));
    if ([...posted].some(([token, qty]) => qty > (remaining.get(token) ?? 0))) {
      review.push({ key, tokens: [...remaining.keys(), ...posted.keys()], reason: 'Receipt quantities exceed order' });
      continue;
    }
    for (const receipt of candidates) {
      let confirmed = true;
      for (const [token, qty] of totals(receipt.items)) {
        if (!counts.get(token)?.includedReceipts.includes(receipt.receiptId)) {
          confirmed = false;
          review.push({ receiptId: receipt.receiptId, token, reason: 'Awaiting Square deduction' });
          continue;
        }
        remaining.set(token, remaining.get(token) - qty);
      }
      if (confirmed) matchedReceipts.push(receipt.receiptId);
    }
  }

  // Pool only complete, identical baskets sold before the register transaction.
  // Never assign a guessed customer identity to an ambiguous receipt.
  const pooled = [];
  manual.sort((a, b) => a.receipt.completedAt - b.receipt.completedAt || a.receipt.receiptId.localeCompare(b.receipt.receiptId));
  for (const { receipt, channel } of manual) {
    const basket = totals(receipt.items);
    if ([...basket.keys()].some(token => blocked.has(token))) {
      review.push({ receiptId: receipt.receiptId, reason: 'Unverified basket mapping' });
      continue;
    }
    const candidates = [];
    for (const [key, order] of orders) {
      if (order.incomplete || order.channel !== channel || matches.has(key)) continue;
      if (poolManual && !(order.createdAt > 0 && order.createdAt <= receipt.completedAt)) continue;
      const outstanding = new Map([...pending.get(key)].filter(([, qty]) => qty > 0));
      if (isDeepStrictEqual(basket, outstanding)) candidates.push(key);
    }
    if (poolManual && candidates.length) {
      if (
        ![...basket.keys()].every((token) => counts.get(token)?.includedReceipts.includes(receipt.receiptId))
      ) {
        review.push({ receiptId: receipt.receiptId, reason: 'Awaiting Square deduction' });
        continue;
      }
      const key = candidates.sort(
        (a, b) => orders.get(a).createdAt - orders.get(b).createdAt || a.localeCompare(b),
      )[0];
      pending.set(key, new Map([...basket.keys()].map((token) => [token, 0])));
      pooled.push({
        receiptId: receipt.receiptId,
        channel,
        candidates: candidates.length,
        items: receipt.items,
      });
      continue;
    }
    const reason =
      candidates.length === 1
        ? 'Confirm manual order match'
        : candidates.length
          ? 'Multiple matching orders'
          : 'No matching basket';
    review.push({ receiptId: receipt.receiptId, channel, candidates, reason });
  }

  const reserved = new Map();
  const holds = [];
  for (const [key, items] of pending) {
    for (const [token, quantity] of items) {
      reserved.set(token, units((reserved.get(token) || 0) + quantity));
      if (quantity) holds.push({ key, token, quantity });
    }
  }
  const inventory = [];
  for (const token of new Set([...counts.keys(), ...reserved.keys()])) {
    const square = counts.get(token)?.quantity ?? null;
    const held = reserved.get(token) || 0;
    if (square === null) review.push({ token, reason: 'Missing Square count' });
    const available = square === null ? null : Math.max(0, square - held);
    inventory.push({
      token,
      square,
      reserved: held,
      available,
      targets:
        available === null
          ? {}
          : { shopify: available, nwt: available, amazon: available, walmart: available },
    });
  }
  return { inventory, holds, review, pooled, matchedReceipts };
}
