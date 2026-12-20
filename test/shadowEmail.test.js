import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEmail } from '../preview/email.js';

test('Eastern receipt totals, readable held items and safe HTML', () => {
  const now = Date.parse('2026-12-21T04:55:00Z');
  const order = {
    type: 'order',
    channel: 'shopify',
    account: 'private-store',
    orderId: 'internal',
    orderNumber: '#42',
    createdAt: now,
  };
  const receipt = {
    type: 'receipt',
    receiptId: 'a',
    completed: true,
    completedAt: now,
    items: [{ quantity: 2 }],
  };
  const report = {
    stats: {},
    inventory: [{ token: 'private-token', square: 1, reserved: 1, available: 0 }],
    holds: [
      { key: JSON.stringify(['shopify', 'private-store', 'internal']), token: 'private-token', quantity: 1 },
    ],
    pooled: [],
    matchedReceipts: ['a'],
    review: [],
  };
  const message = buildEmail(
    report,
    [order, receipt, { ...receipt, receiptId: 'b', completedAt: now - 86400000 }],
    [{ Token: 'private-token', ItemName: 'A & B <Gift>', SKU: '00123' }],
    now,
  );
  assert.match(message.subject, /Dec 20/);
  assert.match(message.html, /A &amp; B &lt;Gift&gt;/);
  assert.match(message.text, /1 of 1.*2 units/);
  assert.match(message.text, /Incomplete data/);
  assert.match(message.text, /#42/);
  assert.match(message.html, /00123/);
  assert.doesNotMatch(message.html, /private-|internal|<Gift>/);
  assert.doesNotMatch(message.text, /private-|internal/);
});
