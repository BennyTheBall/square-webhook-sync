import test from 'node:test';
import assert from 'node:assert/strict';
import { amazonAdvertisedQuantity, syncAmazon } from '../src/marketplaces/amazon.js';

test('keeps normal Amazon quantities unchanged', () => {
  assert.equal(amazonAdvertisedQuantity({ skuRecord: { Vendor: 'Other' }, quantity: 9 }), 9);
});

test('caps selected Amazon vendors to a random quantity between 2 and actual', () => {
  assert.equal(amazonAdvertisedQuantity({ skuRecord: { Vendor: 'Inis' }, quantity: 9, random: () => 0 }), 2);
  assert.equal(amazonAdvertisedQuantity({ skuRecord: { Vendor: 'Inis' }, quantity: 9, random: () => 0.99 }), 9);
});

test('does not randomize selected vendors at two or below', () => {
  assert.equal(amazonAdvertisedQuantity({ skuRecord: { Vendor: 'TRF' }, quantity: 2, random: () => 0.99 }), 2);
});

function mockAmazon(t, { listings = [], pagination, submission = { status: 'ACCEPTED', submissionId: 'submission' } } = {}) {
  const calls = [];
  const config = {
    enabled: true, clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh',
    awsAccessKeyId: 'key', awsSecretAccessKey: 'secret',
    lwaTokenUrl: 'https://auth.example/token', endpoint: 'https://listings.example',
    sellerId: 'seller', marketplaceId: 'market', region: 'us-east-1',
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const request = new URL(url);
    calls.push({ url: request, method: options.method || 'GET', body: options.body });
    if (request.hostname === 'auth.example') return Response.json({ access_token: 'token', expires_in: 3600 });
    if (options.method === 'PATCH') return Response.json(submission);
    return Response.json({ items: listings, pagination });
  });
  return { config, calls };
}

const matchedListing = {
  sku: 'day-to-day-seller-sku',
  fulfillmentAvailability: [{ fulfillmentChannelCode: 'DEFAULT', quantity: 2 }],
};

test('links a unique seller-fulfilled UPC match and updates only the configured inventory channel', async (t) => {
  const { config, calls } = mockAmazon(t, { listings: [matchedListing] });
  const mappings = [];
  const result = await syncAmazon({
    config, skuRecord: { SKU: '059584398638', AmazonSKU: ' ' }, quantity: 0,
    saveMapping: async (sku) => (mappings.push(sku), true),
  });
  assert.equal(result.status, 'success');
  assert.equal(result.externalId, matchedListing.sku);
  assert.deepEqual(mappings, [matchedListing.sku]);
  assert.deepEqual(calls.map(({ method }) => method), ['POST', 'GET', 'PATCH']);
  assert.equal(calls[1].url.searchParams.get('identifiers'), '059584398638');
  assert.equal(calls[1].url.searchParams.get('identifiersType'), 'UPC');
  assert.equal(calls[2].url.pathname, '/listings/2021-08-01/items/seller/day-to-day-seller-sku');
  assert.deepEqual(JSON.parse(calls[2].body).patches, [{
    op: 'merge', path: '/attributes/fulfillment_availability',
    value: [{ fulfillment_channel_code: 'DEFAULT', quantity: 0 }],
  }]);
});

test('does not auto-link missing, ambiguous, paginated, or Amazon-fulfilled matches', async (t) => {
  const cases = [
    { listings: [] },
    { listings: [matchedListing, { ...matchedListing, sku: 'other' }] },
    { listings: [matchedListing], pagination: { nextToken: 'more' } },
    { listings: [{ sku: 'amazon-fulfilled', fulfillmentAvailability: [{ fulfillmentChannelCode: 'AMAZON_NA' }] }] },
  ];
  for (const response of cases) {
    await t.test(JSON.stringify(response), async (st) => {
      const { config, calls } = mockAmazon(st, response);
      const result = await syncAmazon({
        config, skuRecord: { SKU: '190134234287' }, quantity: 4,
        saveMapping: () => assert.fail('must not save an unconfirmed mapping'),
      });
      assert.equal(result.status, 'skipped');
      assert.equal(calls.some(({ method }) => method === 'PATCH'), false);
    });
  }
});

test('does not patch an automatically matched listing if the database rejects the link', async (t) => {
  const { config, calls } = mockAmazon(t, { listings: [matchedListing] });
  const result = await syncAmazon({
    config, skuRecord: { SKU: '190134234287' }, quantity: 2, saveMapping: async () => false,
  });
  assert.equal(result.status, 'skipped');
  assert.equal(calls.some(({ method }) => method === 'PATCH'), false);
});

test('skips an invalid or internal barcode without calling Amazon', async (t) => {
  const { config, calls } = mockAmazon(t);
  const result = await syncAmazon({ config, skuRecord: { SKU: '190134234288' }, quantity: 1, saveMapping: async () => true });
  assert.equal(result.status, 'skipped');
  assert.deepEqual(calls, []);
});

test('uses an existing mapping directly and rejects HTTP 200 with an INVALID submission', async (t) => {
  const { config, calls } = mockAmazon(t, {
    submission: { status: 'INVALID', issues: [{ code: '90220', message: 'bad quantity' }] },
  });
  await assert.rejects(syncAmazon({
    config, skuRecord: { AmazonSKU: 'existing' }, quantity: 2,
    saveMapping: () => assert.fail('must not replace an existing mapping'),
  }), /200 INVALID.*90220/);
  assert.deepEqual(calls.map(({ method }) => method), ['POST', 'PATCH']);
});
