# Reservation monitor: shadow only

Nothing starts with the production app or worker. No marketplace inventory
writer is invoked. The separate monitor can read real orders and write its
own MySQL tables. The replay below stays entirely offline.

## Controlled test run (not yet deployed)

1. In an isolated test environment, install the root dependencies and run
   `npm ci --prefix preview`. Use Node 22 or later. Use a separate MySQL
   database with a test copy of SKU_Temp (Token, SKU, GTIN, AmazonSKU,
   Deleted). Apply preview/schema.sql there only. Grant the monitor SELECT on
   that catalog and read/write on shadow_* only. Use one location/account set
   per database. Supply MYSQL_HOST, MYSQL_PORT, MYSQL_USER, MYSQL_PASSWORD,
   SHADOW_DATABASE (different from MYSQL_DATABASE), RESERVATION_MODE=shadow.
2. Use dedicated read credentials in the existing config format. Set
   SHOPIFY_STORES=strawberry,nwt with both domains, SHADOW_STRAWBERRY_TOKEN
   and SHADOW_NWT_TOKEN (or admin_token/client_credentials config). Require
   order and product reads. Set Amazon seller/LWA credentials, Walmart
   credentials, and Square location, order and inventory read credentials.
   All five feeds are required regardless of production write flags.
3. From the repository root run `node preview/monitor.js --once`. This
   performs network reads, saves test data and exits without sending mail
   or consuming notifications. Inspect:

       SELECT id, started_ms, report FROM shadow_runs ORDER BY id DESC LIMIT 1;

   Initial and daily (07:00 Eastern) scans cover 14 days of updates plus
   15 minutes overlap. Check for older outstanding orders before starting.
   The monitor replays retained snapshots, including older holds. Do not
   treat a clean report as proof of complete historical coverage.
4. For continuous tests omit --once. Polls every five minutes. Notifications
   persist a wake signal for an earlier poll; they never directly set stock.
   Optional SHADOW_PORT binds loopback only. Behind a test HTTPS proxy
   preserving request bytes, subscribe Shopify orders/create, orders/updated
   and orders/cancelled to /shadow/shopify and /shadow/nwt with each app's
   client secret. Set SHADOW_WALMART_BASIC to a dedicated username:password
   for Walmart Basic notifications at /shadow/walmart. A separate Square
   subscription at /shadow/square uses SHADOW_SQUARE_KEY and SHADOW_SQUARE_URL
   (exact public URL). Never redirect the current production webhook.
   For Amazon use ORDER_CHANGE with a dedicated SHADOW_SQS_URL, AWS_REGION
   and AWS SDK credentials. The consumer deletes messages after saving a wake.
   Never share a production queue. Set SHADOW_EMAIL_TO only for a test inbox
   with existing summary SMTP and sender settings (23:55 Eastern).
5. Compare actual order availability, including identical baskets, cancellations,
   overlapping sales, returns, missing SKU mappings, and delayed adjustments.
   A channel marker plus an exact basket can provisionally offset an earlier
   hold only when per-variation sold adjustments match order/tender IDs and
   precede the stock calculation. Verify those IDs against real receipts;
   missing evidence stays held. Pooled results are not customer identification.
   Partial manual baskets need review. Feed failures suppress all targets.
   Mapping and receipt problems suppress affected variations only. An
   unidentified SKU may still overlap another listing: these are estimates,
   not instructions to publish. Verify unresolved items before any rollout.
   For Collective-tagged orders the monitor excludes only lines assigned
   entirely to a Collective supplier. Fully shipped orders more than a day
   before the initial scan boundary are counted separately, not proof of
   posting. The boundary stays fixed when the journal is replayed.
   Targets show shared availability before marketplace-specific listing rules.

This is a bounded pilot. Journal snapshots and reports are retained without
pruning. Test database growth, archiving, provider throttling, refund handling
and freshness before considering continuous production use. Do not enable
publishing without separate approval and live comparison.

## Offline replay

Run from SquareWebhookSync:

    node preview/replay.js
    node --test test/reservations.test.js
    node preview/replay.js /path/to/sanitized-case.json

The built-in case alternates automatic and manual receipts. The preview reads
only the supplied file, does not load credentials, and has no publishing path.
The production server, worker, SQL schema and Docker image do not use it.
The input file is the journal. Keep the full history for replay, including
already-matched orders and cancellation revisions. Use small cases for the
step-by-step display, which recalculates each prefix.

Example file (a register order for two units, one posted):

```json
{
  "locationId": "shop",
  "events": [
    {"type":"count","locationId":"shop","version":1,"variationId":"A","quantity":4,"includedReceipts":[]},
    {"type":"order","channel":"shopify","account":"main","orderId":"123","version":1,"items":[{"variationId":"A","quantity":2}]},
    {"type":"receipt","locationId":"shop","receiptId":"pos-1","version":1,"completed":true,"adjustments":[{"label":"Website Shipping"}],"items":[{"variationId":"A","quantity":1}]},
    {"type":"count","locationId":"shop","version":2,"variationId":"A","quantity":3,"includedReceipts":["pos-1"]},
    {"type":"link","locationId":"shop","receiptId":"pos-1","channel":"shopify","account":"main","orderId":"123"}
  ]
}
```

Expected: Square 3, held 1, available 2. A walk-in sale would have no link
and leave both units held. Unmatched candidate receipts appear under review.
Never infer a match from a barcode, a count decrease or shipping time alone.

## Input contract

For register receipts, put shipping discounts and adjustment lines in
`adjustments` as label objects, not in merchandise. Website means Strawberry
Shop Shopify in this preview. Amazon, Walmart and NWT have separate markers.
Without a reference, an exact full basket suggests candidates for review only.
Partial baskets like the example need an explicit link. Conflicting markers
block release. Use a sanitized normalized receipt; the preview does not read
raw Square orders or run the WebOrdersToSquare tender filter.

- Orders are complete snapshots, not deltas. Use WebOrdersToSquare channel
  names (shopify, nwt, amazon, walmart), account and orderId, plus orderNumber
  when used in the Square reference. Include only stock drawn from this
  location. Include unshipped and shipped units until posted. Exclude canceled
  unposted units; use zero for a fully canceled line. Never remove already
  posted units from the order total. Returns affect the Square count.
- Each item uses the exact Square variation ID and whole units. Repeated lines
  for the same variation are summed. Omit non-inventory adjustments.
- Version is a positive increasing source revision per order, receipt or
  variation count, NOT arrival order. A receipt uses the stable Square order
  ID, not a payment ID. Its optional reference is the Square order reference.
- includedReceipts is a **test assertion**, not a Square API field. Supply
  cumulative IDs for deductions verified in that variation's count, including
  prior deductions after restocks. Unknown deductions stay reserved. A missing
  count produces no targets. Review flags are not authorization to publish.
- A retry event has locationId and variationId. The preview recomputes from
  the latest supplied snapshots; it does not fetch a fresh count.

## Before connecting to production

1. Compare sanitized, chronological order and receipt samples for both entry
   paths. Verify how cashiers identify online orders. Validate deduction
   evidence independently for each variation; if unavailable require reviewed
   confirmation with a fresh Square count. Never expire holds at midnight.
2. Test capture at order creation, edits, cancellations and missed events across
   all four channels. A fulfilled-only feed is too late. Backfill outstanding
   commitments before comparing targets. Block increases for incomplete feeds,
   unresolved mappings and uncertain deductions.
3. Test durable deduplication, atomic per-variation updates and restart recovery
   across web and worker processes. Route retries and manual refreshes through
   the same calculation. Keep raw Square quantity separate from availability.
4. Compare shadow targets against actual listings without writes. Test a sale
   during publication, stale responses, and marketplace-specific inventory
   policies before enabling writes. Require separate rollout approval.
