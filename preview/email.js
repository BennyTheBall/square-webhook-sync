import { receiptChannels } from './reservations.js';

const names = {
  shopify: 'Strawberry Shop',
  nwt: 'New With Tags',
  walmart: 'Walmart',
  amazon: 'Amazon',
  square: 'Square',
};
const eastern = { timeZone: 'America/New_York' };
const day = new Intl.DateTimeFormat('en-US', { ...eastern, dateStyle: 'medium' });
const shortDate = new Intl.DateTimeFormat('en-US', { ...eastern, month: 'short', day: 'numeric' });
const clock = new Intl.DateTimeFormat('en-US', { ...eastern, timeStyle: 'short' });
const escape = (value) =>
  String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const units = (rows) => rows.reduce((total, line) => total + line.quantity, 0);
const reasons = {
  'Missing or ambiguous mapping': 'Check the SKU or barcode against Square.',
  'No matching basket': 'No open order matched all items on this receipt.',
  'Unverified basket mapping': 'Verify the receipt items against the catalog.',
  'Awaiting Square deduction': 'Square has not confirmed the stock deduction.',
  'Missing Square count': 'No current stock count from Square.',
  'No unique order match': 'Check the order number on the Square receipt.',
};

export function buildEmail(report, events, catalog, now) {
  const orders = new Map();
  const byId = new Map();
  const receipts = new Map();
  for (const event of events) {
    if (event.type === 'order') {
      orders.set(JSON.stringify([event.channel, event.account, event.orderId]), event);
      byId.set(event.orderId, event);
    }
    if (event.type === 'receipt') receipts.set(event.receiptId, event);
  }
  const products = new Map(catalog.map((p) => [p.Token, p]));
  function product(token) {
    const p = products.get(token);
    if (!p) return 'Unknown product';
    const variant = p.VarName?.split(',')
      .map((s) => s.trim())
      .filter((s) => s && !['NS', 'NC'].includes(s))
      .join(', ');
    const title = [p.ItemName, variant].filter(Boolean).join(' / ');
    return [title, p.SKU || p.GTIN].filter(Boolean).join('\n') || 'Unknown product';
  }
  function orderName(o) {
    if (!o) return 'Unknown order';
    return [names[o.channel], o.orderNumber || o.orderId.split('/').at(-1)].join('\n');
  }
  const today = day.format(now);
  const posted = [...receipts.values()].filter(
    (r) => r.completed && r.completedAt && day.format(r.completedAt) === today,
  );
  const matched = new Set([...(report.matchedReceipts ?? []), ...report.pooled.map((p) => p.receiptId)]);
  const confirmed = posted.filter((r) => matched.has(r.receiptId));
  const zero = report.inventory.filter((i) => i.square > 0 && i.available === 0 && i.reserved > 0);
  const issueCount = report.review.length;
  const subject =
    'Inventory check | ' + today + ' | ' + (issueCount ? issueCount + ' to review' : 'No exceptions');
  const text = [subject, clock.format(now) + ' ET'];
  let html =
    '<div style="max-width:660px;margin:auto;font:15px/1.5 Arial,sans-serif;color:#182e37">' +
    '<div style="padding:16px;background:#12493f;color:white"><b style="font-size:21px">Strawberry Shop | Inventory check</b><br>' +
    today +
    ' at ' +
    clock.format(now) +
    ' ET</div>';
  function note(message, alert = false) {
    text.push(message);
    html +=
      '<p style="padding:10px;background:' +
      (alert ? '#fff0cf' : '#edf6f3') +
      '">' +
      escape(message) +
      '</p>';
  }
  function table(title, headers, rows) {
    if (!rows.length) return;
    text.push('', title, headers.join(' | '));
    html +=
      '<h2 style="font-size:17px;margin:22px 0 6px">' +
      escape(title) +
      '</h2>' +
      '<table cellspacing="0" width="100%" style="font:14px/1.4 Arial,sans-serif;border-collapse:collapse;text-align:left">';
    for (const [index, row] of [headers, ...rows].entries()) {
      if (index) text.push(row.map((v) => String(v).replaceAll('\n', ' / ')).join(' | '));
      const tag = index ? 'td' : 'th';
      html +=
        '<tr style="background:' +
        (!index ? '#dceae6' : index % 2 ? '#ffffff' : '#f4f7f7') +
        '">' +
        row
          .map(
            (v) =>
              '<' +
              tag +
              ' style="padding:7px;vertical-align:top;overflow-wrap:anywhere">' +
              escape(v).replaceAll('\n', '<br>') +
              '</' +
              tag +
              '>',
          )
          .join('') +
        '</tr>';
    }
    html += '</table>';
  }
  const missing = Object.keys(names).filter((k) => !Object.hasOwn(report.stats, k));
  if (missing.length)
    note('Incomplete data: ' + missing.map((k) => names[k]).join(', ') + ' could not refresh.', true);
  note('Shadow mode only. The monitor does not change inventory.');
  note(
    posted.length
      ? 'Today: ' +
          confirmed.length +
          ' of ' +
          posted.length +
          ' online sales recorded in Square matched reservations (' +
          units(confirmed.flatMap((r) => r.items)) +
          ' units matched).'
      : 'No completed online sales found in Square so far today.',
    posted.length !== confirmed.length,
  );
  const holds = report.holds
    .map((h) => ({ ...h, order: orders.get(h.key) }))
    .sort((a, b) => (b.order?.createdAt || 0) - (a.order?.createdAt || 0));
  const shipped = holds.filter((h) => h.order?.shippedAt);
  const open = holds.filter((h) => !h.order?.shippedAt);
  note(
    'Units reserved: ' +
      units(holds) +
      ' across ' +
      new Set(holds.map((h) => h.key)).size +
      ' orders. Units on shipped orders: ' +
      units(shipped) +
      '. Exceptions to review: ' +
      issueCount +
      '.',
  );
  table(
    'Would show sold out online',
    ['Product / SKU', 'Square', 'Held', 'Left'],
    zero.map((i) => [product(i.token), i.square, i.reserved, i.available]),
  );
  if (zero.length)
    note(
      'These are estimates, not live listings. Check older holds before treating these products as sold out.',
    );
  table(
    'Needs review',
    ['Date', 'Order or receipt', 'What to check'],
    report.review.map((issue) => {
      const r = receipts.get(issue.receiptId);
      const o = orders.get(issue.key) || byId.get(issue.orderId);
      const when = o?.createdAt || r?.completedAt || issue.createdAt;
      const label = o
        ? orderName(o)
        : r
          ? (r.reference || names[receiptChannels(r)[0]] || 'Square') +
            (r.completedAt ? '\n' + clock.format(r.completedAt) : '')
          : names[issue.source] || 'Square';
      const info =
        issue.detail ||
        issue.sku ||
        issue.barcode ||
        (issue.token && product(issue.token)) ||
        r?.items.map((i) => product(i.variationId)).join(', ');
      return [
        when ? shortDate.format(when) : 'Today',
        label,
        [info, reasons[issue.reason] || issue.reason].filter(Boolean).join('\n'),
      ];
    }),
  );
  for (const [title, rows, field] of [
    ['Open or partially shipped orders', open, 'createdAt'],
    ['Shipped, still reserved', shipped, 'shippedAt'],
  ]) {
    table(
      title,
      [field === 'createdAt' ? 'Ordered' : 'Shipped', 'Order', 'Product / SKU', 'Qty'],
      rows.map((h) => [
        h.order?.[field] ? shortDate.format(h.order[field]) : 'Unknown',
        orderName(h.order),
        product(h.token),
        h.quantity,
      ]),
    );
  }
  note(
    'Reservations include prior days. A shipped order stays reserved until the monitor matches its Square deduction. Check the receipt before entering any sale again.',
  );
  return { subject, text: text.join('\n'), html: html + '</div>' };
}
