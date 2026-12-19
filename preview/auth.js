import { exchangeClientCredentials, tokenExpiryDate } from '../src/shopifyAuth.js';

const clientCredentialsCache = new Map();
const accessTokens = new WeakMap();

export async function getAccessToken(store) {
  if (store.accessMethod === 'admin_token') return store.accessToken;
  if (store.accessMethod === 'client_credentials') return getClientCredentialsToken(store);
  throw new Error('Unsupported shadow authentication');
}

async function getClientCredentialsToken(store) {
  const cached = clientCredentialsCache.get(store.key);
  if (cached?.accessToken && (!cached.expiresAt || cached.expiresAt.getTime() > Date.now() + 60_000)) {
    return cached.accessToken;
  }

  const token = await exchangeClientCredentials(store);
  const expiresAt = tokenExpiryDate(token.expires_in, 60);
  clientCredentialsCache.set(store.key, { accessToken: token.access_token, expiresAt });
  return token.access_token;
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
    throw new Error(`Amazon LWA token failed: ${response.status} ${'authentication rejected'}`);
  }
  return { value: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 0) * 1000 };
}

export async function getAmazonAccessToken(config) {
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


function walmartHeaders(config) {
  const auth = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64');
  return {
    Authorization: `Basic ${auth}`,
    Accept: 'application/json',
    'Content-Type': 'application/x-www-form-urlencoded',
    'WM_SVC.NAME': 'Walmart Marketplace',
    'WM_QOS.CORRELATION_ID': cryptoRandomId(),
  };
}


function cryptoRandomId() {
  return `square-sync-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export async function getWalmartToken(config) {
  const response = await fetch(`${config.baseUrl}/v3/token`, {
    method: 'POST',
    headers: walmartHeaders(config),
    body: new URLSearchParams({ grant_type: 'client_credentials' }),
  });

  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`Walmart token failed: ${response.status} ${'authentication rejected'}`);
  }

  try {
    return JSON.parse(bodyText).access_token;
  } catch {
    const match = bodyText.match(/<access_token>([^<]+)<\/access_token>/);
    return match?.[1] || null;
  }
}
