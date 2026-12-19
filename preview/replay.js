import { readFile } from 'node:fs/promises';
import { preview } from './reservations.js';

const locationId = 'demo';
const variationId = 'shared-item';
const items = [{ variationId, quantity: 1 }];
const count = (version, quantity, includedReceipts) => ({
  type: 'count',
  locationId,
  variationId,
  version,
  quantity,
  includedReceipts,
});

function example() {
  const events = [count(1, 4, [])];
  const included = [];
  for (let i = 1; i <= 4; i++) {
    events.push({
      type: 'order',
      channel: 'shopify',
      account: 'strawberry',
      orderId: String(i),
      version: 1,
      items,
    });
  }
  for (let i = 1; i <= 4; i++) {
    const receiptId = 'sale-' + i;
    const manual = i % 2 === 0;
    events.push({
      type: 'receipt',
      locationId,
      receiptId,
      completed: true,
      version: 1,
      reference: manual ? null : 'Shopify ' + i,
      items,
    });
    included.push(receiptId);
    events.push(count(i + 1, 4 - i, [...included]));
    if (manual)
      events.push({
        type: 'link',
        locationId,
        receiptId,
        channel: 'shopify',
        account: 'strawberry',
        orderId: String(i),
      });
  }
  events.push(count(6, 10, included));
  return { locationId, events };
}

const input = process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8')) : example();
const journal = [];
const rows = [];
let result;
for (const event of input.events) {
  journal.push(event);
  result = preview(journal, input.locationId);
  for (const { token, square, reserved, available } of result.inventory) {
    rows.push({
      step: journal.length,
      event: event.type,
      token,
      square,
      reserved,
      available,
      review: result.review.length,
    });
  }
}
console.table(rows);
console.log(JSON.stringify(result, null, 2));
