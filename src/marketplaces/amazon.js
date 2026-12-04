import crypto from 'node:crypto';

const SERVICE = 'execute-api';
const identifierTypes = { 8: 'GTIN', 12: 'UPC', 13: 'EAN', 14: 'GTIN' };
const accessTokens = new WeakMap();

export function amazonAdvertisedQuantity({ skuRecord, quantity, random = Math.random }) {
  const vendor = skuRecord.Vendor || skuRecord.vendor || '';
  const cappedVendors = new Set(['Inis', 'TRF', 'Savannah Bee', 'Demdaco']);
  if (quantity > 2 && cappedVendors.has(vendor)) {
    return 2 + Math.floor(random() * Math.max(1, quantity - 1));
  }
  return quantity;
}

async function requestAmazonAccessToken(config) {
  const response = await fetch(config.lwaTokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: config.refreshToken,
      client_id: config.clientId,
      client_secret: config.clientSecret,
    }),
    signal: AbortSignal.timeout(15000),
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) {
    throw new Error(`Amazon LWA token failed: ${response.status} ${JSON.stringify(body).slice(0, 500)}`);
  }
  return { value: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 0) * 1000 };
}

async function getAmazonAccessToken(config) {
  let cached = accessTokens.get(config);
  if (cached && (cached.pending || cached.expiresAt > Date.now() + 60000)) {
    return (await cached.promise).value;
  }
  cached = { pending: true, promise: requestAmazonAccessToken(config) };
  accessTokens.set(config, cached);
  try {
    const token = await cached.promise;
    cached.expiresAt = token.expiresAt;
    return token.value;
  } catch (error) {
    accessTokens.delete(config);
    throw error;
  } finally {
    cached.pending = false;
  }
}

function hmac(key, value, encoding) {
  return crypto.createHmac('sha256', key).update(value).digest(encoding);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function signingKey(secretAccessKey, dateStamp, region) {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, SERVICE);
  return hmac(kService, 'aws4_request');
}

function signRequest({ config, method, url, body, accessToken }) {
  const parsed = new URL(url);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const canonicalUri = parsed.pathname;
  const canonicalQueryString = [...parsed.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');

  const headers = {
    host: parsed.host,
    'content-type': 'application/json',
    'x-amz-access-token': accessToken,
    'x-amz-date': amzDate,
  };
  const signedHeaders = Object.keys(headers).sort().join(';');
  const canonicalHeaders = Object.keys(headers)
    .sort()
    .map((key) => `${key}:${headers[key]}\n`)
    .join('');
  const payloadHash = sha256(body);
  const canonicalRequest = [method, canonicalUri, canonicalQueryString, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const credentialScope = `${dateStamp}/${config.region}/${SERVICE}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256(canonicalRequest)].join('\n');
  const signature = hmac(signingKey(config.awsSecretAccessKey, dateStamp, config.region), stringToSign, 'hex');

  return {
    ...headers,
    Authorization: `AWS4-HMAC-SHA256 Credential=${config.awsAccessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function barcodeIdentifier(value) {
  const barcode = String(value ?? '').trim();
  const type = identifierTypes[barcode.length];
  if (!type || !/^\d+$/.test(barcode)) return null;
  const sum = [...barcode].reverse().reduce((total, digit, i) => total + Number(digit) * (i % 2 ? 3 : 1), 0);
  return sum % 10 === 0 ? { barcode, type } : null;
}

export async function findAmazonListingByBarcode({ config, skuRecord }) {
  const identifier = barcodeIdentifier(skuRecord.GTIN) || barcodeIdentifier(skuRecord.SKU);
  if (!identifier) return { message: 'Missing Amazon SKU; no valid barcode for listing lookup' };

  const url = new URL(`${config.endpoint}/listings/2021-08-01/items/${encodeURIComponent(config.sellerId)}`);
  url.search = new URLSearchParams({
    marketplaceIds: config.marketplaceId,
    identifiers: identifier.barcode,
    identifiersType: identifier.type,
    includedData: 'fulfillmentAvailability',
    pageSize: '2',
  });
  const response = await fetch(url, {
    headers: { 'x-amz-access-token': await getAmazonAccessToken(config) },
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(body?.items)) {
    throw new Error(`Amazon barcode lookup failed: ${response.status} ${JSON.stringify(body?.errors ?? []).slice(0, 500)}`);
  }
  if (body.items.length > 1 || body.numberOfResults > 1 || body.pagination?.nextToken) {
    return { message: 'Missing Amazon SKU; barcode matches multiple Amazon listings' };
  }
  const listing = body.items[0];
  if (!listing?.sku) return { message: 'Missing Amazon SKU; no Amazon listing found by barcode' };
  const channel = config.fulfillmentChannelCode || 'DEFAULT';
  const availability = listing.fulfillmentAvailability?.find((entry) => entry.fulfillmentChannelCode === channel);
  if (!availability) return { message: 'Missing Amazon SKU; listing has no matching seller-fulfilled channel' };
  return { amazonSku: listing.sku, liveQuantity: availability.quantity };
}

export async function syncAmazon({ config, skuRecord, quantity, saveMapping }) {
  if (!config.enabled) {
    return { status: 'skipped', message: 'Amazon disabled' };
  }
  if (!config.refreshToken || !config.clientId || !config.clientSecret || !config.awsAccessKeyId || !config.awsSecretAccessKey) {
    return { status: 'skipped', message: 'Missing Amazon credentials' };
  }

  let amazonSku = String(skuRecord.AmazonSKU || skuRecord.amazon_sku || '').trim();
  let discovered = false;
  if (!amazonSku) {
    if (!saveMapping) return { status: 'skipped', message: 'Missing Amazon SKU' };
    const lookup = await findAmazonListingByBarcode({ config, skuRecord });
    if (!lookup.amazonSku) return { status: 'skipped', message: lookup.message };
    if (!(await saveMapping(lookup.amazonSku))) {
      return { status: 'skipped', message: 'Missing Amazon SKU; mapping changed or conflicts with another active record' };
    }
    amazonSku = lookup.amazonSku;
    discovered = true;
  }

  const advertisedQuantity = amazonAdvertisedQuantity({ skuRecord, quantity });
  const body = JSON.stringify({
    productType: config.productType || 'PRODUCT',
    patches: [
      {
        op: 'merge',
        path: '/attributes/fulfillment_availability',
        value: [
          {
            fulfillment_channel_code: config.fulfillmentChannelCode || 'DEFAULT',
            quantity: advertisedQuantity,
          },
        ],
      },
    ],
  });

  const accessToken = await getAmazonAccessToken(config);
  const url = new URL(`${config.endpoint}/listings/2021-08-01/items/${encodeURIComponent(config.sellerId)}/${encodeURIComponent(amazonSku)}`);
  url.searchParams.set('marketplaceIds', config.marketplaceId);
  url.searchParams.set('issueLocale', 'en_US');
  const headers = signRequest({ config, method: 'PATCH', url: url.toString(), body, accessToken });

  const response = await fetch(url, { method: 'PATCH', headers, body, signal: AbortSignal.timeout(15000) });
  const submission = await response.json().catch(() => null);
  if (!response.ok || submission?.status !== 'ACCEPTED') {
    const details = submission?.issues || submission?.errors || [];
    throw new Error(`Amazon listings patch not accepted: ${response.status} ${submission?.status || ''} ${JSON.stringify(details).slice(0, 500)}`.trim());
  }

  const message = `Amazon accepted quantity ${advertisedQuantity}${discovered ? ' (seller SKU matched by barcode)' : ''}${submission.submissionId ? `; submission ${submission.submissionId}` : ''}`;
  return { status: 'success', externalId: amazonSku, quantity: advertisedQuantity, message };
}
