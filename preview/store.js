import { escapeId } from 'mysql2';
import { reconcile } from './reconcile.js';

export function schedule(now, previous, fullDay, pending) {
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(now);
  const [day, time] = local.split(' ');
  const full = time >= '07:00' && fullDay !== day;
  const since = Math.min(previous || now, full || !previous ? now - 14 * 86400000 : now) - 15 * 60000;
  return {
    day,
    full,
    since: new Date(since).toISOString(),
    email: time >= '23:55',
    due: full || !previous || now - previous >= 300000 || pending,
  };
}

export async function wake(pool, channel) {
  await pool.execute('INSERT INTO shadow_wake VALUES (?,1) ON DUPLICATE KEY UPDATE revision=revision+1', [
    channel,
  ]);
}

export function summary(report) {
  return [
    'SHADOW ONLY - no inventory writes',
    'Source records: ' + JSON.stringify(report.stats),
    'Pooled register receipts: ' + report.pooled.length,
    'Open reservations: ' + report.holds.length,
    ...report.holds.map((h) => h.key + ' ' + h.token + ' x' + h.quantity),
    'Needs review: ' + report.review.length,
    ...report.review.map((r) => JSON.stringify(r)),
    'Variation | Square | Held | Available',
    ...report.inventory.map((i) => [i.token, i.square ?? '?', i.reserved, i.available ?? '?'].join(' | ')),
  ].join('\n');
}

export async function cycle({ db, config, feeds, countsFor, send, force = false, now = Date.now() }) {
  const conn = await db.pool.getConnection();
  const locationId = config.square.locationId;
  try {
    const [[lock]] = await conn.query("SELECT GET_LOCK('reservation_shadow',0) AS acquired");
    if (!lock.acquired) return;
    const [[last]] = await conn.query(
      'SELECT location_id,started_ms FROM shadow_runs ORDER BY id DESC LIMIT 1',
    );
    if (last && last.location_id !== locationId) throw new Error('Wrong shadow location');
    const [[{ fullDay }]] = await conn.query(
      'SELECT CAST(MAX(full_day) AS CHAR) AS fullDay FROM shadow_runs',
    );
    const [requests] = await conn.query('SELECT channel, revision FROM shadow_wake');
    const plan = schedule(now, last?.started_ms, fullDay, requests.length > 0);
    const [mail] = await conn.execute('SELECT report_day FROM shadow_email WHERE report_day=?', [plan.day]);
    const email = send && plan.email && !mail.length;
    if (!force && !plan.due && !email) return;

    const [catalog] = await conn.query(
      'SELECT Token,GTIN,SKU,AmazonSKU FROM ' + escapeId(config.tables.skuTemp) + ' WHERE Deleted IS NULL',
    );
    const [events] = await conn.query('SELECT payload FROM shadow_events');
    const previous = events.map((e) => (typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload));
    const { changes, report } = await reconcile({
      previous,
      feeds,
      catalog,
      countsFor,
      locationId,
      now,
      since: plan.since,
    });
    const success = Object.keys(report.stats).length === 5;
    await conn.beginTransaction();
    const rows = Array.from(changes, ([id, row]) => [id, JSON.stringify(row)]);
    for (let i = 0; i < rows.length; i += 100) {
      await conn.query(
        'INSERT INTO shadow_events (event_key,payload) VALUES ? ON DUPLICATE KEY UPDATE payload=VALUES(payload)',
        [rows.slice(i, i + 100)],
      );
    }
    // A failed source must never advance the shared cursor past unread orders.
    await conn.execute('INSERT INTO shadow_runs (started_ms,location_id,full_day,report) VALUES (?,?,?,?)', [
      success ? now : last?.started_ms || 0,
      locationId,
      success && plan.full ? plan.day : null,
      JSON.stringify(report),
    ]);
    for (const { channel, revision } of requests) {
      await conn.execute('DELETE FROM shadow_wake WHERE channel=? AND revision=?', [channel, revision]);
    }
    await conn.commit();
    if (email) {
      await send(plan.day, summary(report));
      await conn.execute('INSERT INTO shadow_email (report_day) VALUES (?)', [plan.day]);
    }
    return report;
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    try {
      await conn.query("SELECT RELEASE_LOCK('reservation_shadow')");
    } finally {
      conn.release();
    }
  }
}
