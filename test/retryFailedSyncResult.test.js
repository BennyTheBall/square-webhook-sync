import test from "node:test";
import assert from "node:assert/strict";
import { retryFailedSyncResult } from "../src/processor.js";

test("retryFailedSyncResult retries only the failed marketplace row and updates it in place", async () => {
  const updates = [];
  const processedEvents = [];
  const db = {
    findSkuRecord: async (catalogObjectId) => {
      assert.equal(catalogObjectId, "square-token-1");
      return {
        ID: 1,
        Token: "square-token-1",
        SKU: "718806010009",
        ItemName: "Test Item",
        VarName: "Large",
        Quantity: 2,
        Vendor: "Vendor",
      };
    },
    updateSyncResult: async (result) => updates.push(result),
    hasFailedSyncResults: async (eventId) => {
      assert.equal(eventId, "event-1");
      return false;
    },
    markEventProcessed: async (eventId) => processedEvents.push(eventId),
  };

  const result = await retryFailedSyncResult({
    db,
    config: {
      walmart: { enabled: false },
      shopify: { stores: [], allStores: [] },
      amazon: { enabled: false },
    },
    result: {
      id: 42,
      event_id: "event-1",
      sku: "718806010009",
      square_catalog_object_id: "square-token-1",
      item_name: "Test Item",
      variant_name: "Large",
      vendor: "Vendor",
      quantity: 2,
      marketplace: "walmart",
      target: null,
      status: "failed",
      message: "previous failure",
    },
  });

  assert.deepEqual(result, {
    status: "skipped",
    marketplace: "walmart",
    eventId: "event-1",
    resultId: 42,
  });
  assert.deepEqual(updates, [{
    id: 42,
    status: "skipped",
    target: null,
    quantity: 2,
    message: "Walmart disabled",
  }]);
  assert.deepEqual(processedEvents, ["event-1"]);
});

test("Amazon retry fetches fresh Square inventory instead of replaying a stale quantity", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const host = new URL(url).hostname;
    requests.push({ host, body: options.body });
    if (host === "square.example") {
      return Response.json({ counts: [{ catalog_object_id: "square-token", state: "IN_STOCK", quantity: "0" }] });
    }
    if (host === "auth.example") return Response.json({ access_token: "token", expires_in: 3600 });
    return Response.json({ status: "ACCEPTED" });
  });
  const updates = [];
  const config = {
    square: { apiBaseUrl: "https://square.example", accessToken: "square-access", locationId: "square-location" },
    amazon: {
      enabled: true, endpoint: "https://listings.example", lwaTokenUrl: "https://auth.example/token",
      clientId: "client", clientSecret: "secret", refreshToken: "refresh", awsAccessKeyId: "key",
      awsSecretAccessKey: "secret", sellerId: "seller", marketplaceId: "market", region: "us-east-1",
    },
  };
  await retryFailedSyncResult({
    config,
    db: {
      findSkuRecord: async () => ({ Token: "square-token", SKU: "190134234287", AmazonSKU: "seller-sku" }),
      updateSyncResult: async (result) => updates.push(result),
    },
    result: { id: 43, marketplace: "amazon", event_id: "event-2", square_catalog_object_id: "square-token", quantity: 6 },
  });
  assert.equal(requests[0].host, "square.example");
  assert.deepEqual(JSON.parse(requests[0].body).location_ids, ["square-location"]);
  assert.equal(JSON.parse(requests[2].body).patches[0].value[0].quantity, 0);
  assert.equal(updates[0].quantity, 0);
});
