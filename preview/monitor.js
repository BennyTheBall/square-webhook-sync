import { setTimeout as sleep } from 'node:timers/promises';
import nodemailer from 'nodemailer';
import { config } from '../src/config.js';
import mysql from 'mysql2/promise';
import { amazonFeed, walmartFeed, shopFeed } from './feeds.js';
import { countsFor, squareFeed } from './squareFeed.js';
import { cycle, wake } from './store.js';
import { reviewReaders } from './recheck.js';
import { notificationApp, sqsQueue, pollQueue } from './notifications.js';

const env = process.env;
if (
  env.RESERVATION_MODE !== 'shadow' ||
  !env.SHADOW_DATABASE ||
  env.SHADOW_DATABASE === config.mysql.database ||
  !config.square.locationId
) {
  throw new Error('Requires RESERVATION_MODE=shadow, separate SHADOW_DATABASE and Square location');
}
const stores = config.shopify.allStores;
const shop = (key) => {
  const store = stores.find((s) => s.key === key);
  if (!store?.domain) throw new Error('Missing store: ' + key);
  const token = env['SHADOW_' + key.toUpperCase() + '_TOKEN'];
  if (token) return { ...store, accessMethod: 'admin_token', accessToken: token };
  if (!['client_credentials', 'admin_token'].includes(store.accessMethod)) {
    throw new Error('Use a dedicated shadow read token for ' + key);
  }
  return store;
};
const strawberry = shop('strawberry');
const nwt = shop('nwt');
if (!env.SHADOW_CA_BASE64) throw new Error('Missing shadow database CA');
const pool = mysql.createPool({
  ...config.mysql, database: env.SHADOW_DATABASE, connectionLimit: 4,
  ssl: { ca: Buffer.from(env.SHADOW_CA_BASE64, 'base64').toString(), rejectUnauthorized: true, verifyIdentity: true },
});
const db = { pool, close: () => pool.end() };
const notify = async channel => {
  await wake(pool, channel);
  console.log('Shadow notification:', channel);
};
const feeds = {
  shopify: (since) => shopFeed(strawberry, db, since),
  nwt: (since) => shopFeed(nwt, db, since),
  amazon: (since) => amazonFeed(config.amazon, since),
  walmart: (since) => walmartFeed(config.walmart, since, Date.now()),
  square: (since) => squareFeed(config.square, since),
};

const { smtp, from } = config.summaryEmail;
const send = env.SHADOW_EMAIL_TO
  ? async ({ subject, text, html }) => {
      const { password, user, ...options } = smtp;
      const mailer = nodemailer.createTransport({
        ...options,
        auth: user ? { user, pass: password } : undefined,
      });
      await mailer.sendMail({ from, to: env.SHADOW_EMAIL_TO, subject, text, html });
    }
  : null;

async function run(force = false) {
  const report = await cycle({
    config,
    db,
    feeds,
    readers: reviewReaders(config, db, { shopify: strawberry, nwt }),
    force,
    send: force ? null : send,
    countsFor: (tokens, now) => countsFor(config.square, tokens, now),
  });
  if (report) {
    console.log('Shadow only:', report.stats, 'holds:', report.holds.length, 'review:', report.review.length);
    if (!report.complete) console.warn('Some targets suppressed. Check shadow_runs.report');
    return report;
  }
}

async function listen() {
  const queue = await sqsQueue(env.SHADOW_SQS_URL, env.AWS_REGION || config.amazon.region);
  while (true) {
    try {
      await pollQueue(queue, notify);
    } catch {
      console.error('Shadow SQS read failed');
      await sleep(30000);
    }
  }
}

if (process.argv.includes('--once')) {
  try {
    await run(true);
  } finally {
    await db.close();
  }
} else {
  if (env.SHADOW_PORT) {
    notificationApp({
      stores,
      notify,
      walmartAuth: env.SHADOW_WALMART_BASIC,
      squareAuth: { key: env.SHADOW_SQUARE_KEY, url: env.SHADOW_SQUARE_URL },
    }).listen(Number(env.SHADOW_PORT), env.SHADOW_BIND || '127.0.0.1');
  }
  if (env.SHADOW_SQS_URL) void listen();
  while (true) {
    let wait = 5000;
    try {
      const report = await run();
      if (report && Object.keys(report.stats).length < 5) wait = 60000;
    } catch (error) {
      console.error('Shadow run failed; retrying', error.code || error.name);
      wait = 60000;
    }
    await sleep(wait);
  }
}
