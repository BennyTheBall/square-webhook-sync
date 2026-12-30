import { randomUUID } from 'node:crypto';
import { getAmazonAccessToken, getWalmartToken, getAccessToken } from './auth.js';
import { shopDomain } from '../src/shopifyAuth.js';

export async function json(url, headers, data) {
  const response = await fetch(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    ...(data && { method: 'POST', body: JSON.stringify(data) }),
  });
  if (!response.ok) throw new Error('Feed HTTP ' + response.status);
  return response.json();
}

export async function pages(read) {
  const seen = new Set();
  const rows = [];
  let cursor;
  do {
    const [batch, next] = await read(cursor);
    if (!Array.isArray(batch) || seen.has(next) || seen.size >= 1000) throw new Error('Invalid feed page');
    rows.push(...batch);
    seen.add(next);
    cursor = next;
  } while (cursor);
  return rows;
}

function qty(value) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid units');
  return Number(value);
}

function order(channel, account, orderId, created, updated, items, orderNumber) {
  const createdAt = new Date(created).getTime();
  const version = new Date(updated).getTime();
  if (!account || !orderId || !createdAt || !version || !items.length) throw new Error('Incomplete order');
  return { type: 'order', channel, account, orderId, createdAt, version, items, orderNumber };
}

function shippedAt(values) {
  const times = values.map(value => value && new Date(value).getTime());
  return times.length && times.every(t => t > 0) ? Math.max(...times) : null;
}

function supplierLines(row) {
  const assigned = new Map();
  if (row.fulfillmentOrders?.pageInfo.hasNextPage) return assigned;
  for (const group of row.fulfillmentOrders?.nodes ?? []) {
    if (group.status === 'CANCELLED') continue;
    if (group.lineItems.pageInfo.hasNextPage) return new Map();
    const external = /via Shopify Collective$/i.test(group.assignedLocation?.name ?? '');
    for (const line of group.lineItems.nodes) {
      const id = line.lineItem.id;
      const prior = assigned.get(id) ?? 0;
      assigned.set(id, external && prior >= 0 ? prior + qty(line.totalQuantity) : -1);
    }
  }
  return assigned;
}

export function shopOrder(channel, account, row) {
  if (row.lineItems.pageInfo.hasNextPage) throw new Error('Incomplete Shopify basket');
  const suppliers = supplierLines(row);
  const items = row.lineItems.nodes
    .filter((i) => !i.isGiftCard)
    .map((i) => ({
      sku: i.sku,
      barcode: i.variant?.barcode,
      quantity: row.cancelledAt ? 0 : qty(i.currentQuantity),
      supplier: Boolean(i.id && suppliers.get(i.id) > 0 && suppliers.get(i.id) === i.currentQuantity),
    }));
  if (!items.length) return null;
  const result = order(channel, account, row.id, row.createdAt, row.updatedAt, items, row.name);
  const shipments = row.fulfillments ?? [];
  if (row.displayFulfillmentStatus === 'FULFILLED' && shipments.length < 20)
    result.shippedAt = shippedAt(shipments.map(f => f.createdAt));
  return result;
}

export function amazonOrder(account, row) {
  const status = row.fulfillment?.fulfillmentStatus;
  if (!status) throw new Error('Missing Amazon status');
  const result = order(
    'amazon',
    account,
    row.orderId,
    row.createdTime,
    row.lastUpdatedTime,
    row.orderItems.map((i) => ({
      sku: i.product?.sellerSku,
      quantity: status === 'CANCELLED' ? 0 : qty(i.quantityOrdered),
    })),
  );
  if (status === 'SHIPPED') result.shippedAt = shippedAt((row.packages ?? []).map(p => p.shipTime));
  return result;
}

export function walmartOrder(account, row, sampledAt) {
  const result = order(
    'walmart',
    account,
    row.purchaseOrderId,
    row.orderDate,
    sampledAt,
    row.orderLines.orderLine.map((line) => {
      const parts = line.orderLineStatuses.orderLineStatus;
      const amount = qty(line.orderLineQuantity.amount);
      if (!parts.length || parts.reduce((n, p) => n + qty(p.statusQuantity.amount), 0) !== amount)
        throw new Error('Incomplete Walmart status');
      const canceled = parts
        .filter((p) => /^cancelled$|^canceled$/i.test(p.status))
        .reduce((n, p) => n + qty(p.statusQuantity.amount), 0);
      return { sku: line.item.sku, quantity: amount - canceled };
    }),
  );
  const parts = row.orderLines.orderLine.flatMap(line => line.orderLineStatuses.orderLineStatus);
  if (parts.every(p => /^(shipped|delivered)$/i.test(p.status)))
    result.shippedAt = shippedAt(parts.map(p => p.trackingInfo?.shipDateTime));
  return result;
}

const query = `query ShadowOrders($after:String,$filter:String!){
  orders(first:20,after:$after,query:$filter,sortKey:UPDATED_AT){
    pageInfo{hasNextPage endCursor}
    nodes{id name createdAt updatedAt cancelledAt test displayFulfillmentStatus fulfillments(first:20){createdAt}
      tags sourceName
      lineItems(first:40){pageInfo{hasNextPage endCursor} nodes{id sku currentQuantity isGiftCard variant{barcode}}}}
  }
}`;

export async function shopFeed(store, db, since, read = json, orderId = null) {
  const domain = shopDomain(store.domain);
  const token = await getAccessToken(store, db);
  if (!token) throw new Error('Missing Shopify credentials');
  async function graphql(query, variables) {
    const body = await read(
      'https://' + domain + '/admin/api/' + store.apiVersion + '/graphql.json',
      { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
      { query, variables },
    );
    if (body.errors?.length) throw new Error('Shopify order query failed');
    return body.data;
  }
  const rows = orderId ? [(await graphql(`query Review($id:ID!){
    order(id:$id){id name createdAt updatedAt cancelledAt test displayFulfillmentStatus
      fulfillments(first:20){createdAt} tags sourceName
      lineItems(first:40){pageInfo{hasNextPage endCursor}
        nodes{id sku currentQuantity isGiftCard variant{sku barcode}}}}
  }`, { id: orderId })).order] : await pages(async (after) => {
    const { orders: { nodes, pageInfo } } = await graphql(query, { after, filter: "updated_at:>='" + since + "'" });
    if (pageInfo.hasNextPage && !pageInfo.endCursor) throw new Error('Missing cursor');
    return [nodes, pageInfo.hasNextPage && pageInfo.endCursor];
  });
  for (const row of rows) {
    if (/\bcollective\b/i.test([row.sourceName,...(row.tags ?? [])].join(' '))) {
      const { order } = await graphql(`query Assigned($id:ID!){
        order(id:$id){updatedAt fulfillmentOrders(first:10){pageInfo{hasNextPage}
          nodes{status assignedLocation{name} lineItems(first:50){
            pageInfo{hasNextPage} nodes{lineItem{id} totalQuantity}}}}}
      }`, { id: row.id });
      if (order.updatedAt !== row.updatedAt) throw new Error('Shopify assignment changed');
      row.fulfillmentOrders = order.fulfillmentOrders;
    }
    if (!row.lineItems.pageInfo.hasNextPage) continue;
    const nodes = await pages(async (after) => {
      let lines = row.lineItems;
      if (after) {
        const { order } = await graphql(`query MoreLines($id:ID!, $after:String!){
          order(id:$id){updatedAt lineItems(first:100,after:$after){
            pageInfo{hasNextPage endCursor} nodes{id sku currentQuantity isGiftCard variant{sku barcode}}}}
        }`, { id: row.id, after });
        if (order.updatedAt !== row.updatedAt) throw new Error('Shopify basket changed');
        lines = order.lineItems;
      }
      const { hasNextPage, endCursor } = lines.pageInfo;
      if (hasNextPage && !endCursor) throw new Error('Missing line cursor');
      return [lines.nodes, hasNextPage && endCursor];
    });
    row.lineItems = { nodes, pageInfo: { hasNextPage: false } };
  }
  if (orderId) {
    const row = rows[0];
    if (!row || row.id !== orderId || row.test) throw new Error('Order unavailable');
    for (const item of row.lineItems.nodes) item.sku ||= item.variant?.sku;
    const result = shopOrder(store.key === 'nwt' ? 'nwt' : 'shopify', domain, row);
    if (!result) throw new Error('Missing order lines');
    return { ...result, onHold: row.displayFulfillmentStatus === 'ON_HOLD' };
  }
  return rows
    .filter((row) => !row.test)
    .map((row) => shopOrder(store.key === 'nwt' ? 'nwt' : 'shopify', domain, row))
    .filter(Boolean);
}

export async function amazonFeed(config, since, read = json) {
  const token = await getAmazonAccessToken(config);
  const rows = await pages(async (cursor) => {
    const url = new URL('/orders/2026-01-01/orders', config.endpoint);
    url.search = new URLSearchParams({
      lastUpdatedAfter: since,
      marketplaceIds: config.marketplaceId,
      fulfilledBy: 'MERCHANT',
      includedData: 'FULFILLMENT,PACKAGES',
      ...(cursor && { paginationToken: cursor }),
    });
    const page = await read(url, { 'x-amz-access-token': token });
    return [page.orders, page.pagination?.nextToken ?? page.nextToken];
  });
  return rows.map((row) => amazonOrder(config.sellerId, row));
}

export async function walmartFeed(config, since, sampledAt, read = json) {
  const token = await getWalmartToken(config);
  if (!token) throw new Error('Missing Walmart token');
  const initial = new URL('/v3/orders', config.baseUrl);
  initial.search = new URLSearchParams({
    createdStartDate: new Date(sampledAt - 90 * 86400000).toISOString().slice(0, 10),
    lastModifiedStartDate: since,
    shipNodeType: 'SellerFulfilled',
    limit: '100',
  });
  const rows = await pages(async (cursor) => {
    const url = cursor ? new URL(cursor, initial) : initial;
    if (url.origin !== initial.origin || url.pathname !== initial.pathname) throw new Error('Invalid cursor');
    const { list } = await read(url, {
      'WM_SEC.ACCESS_TOKEN': token,
      'WM_QOS.CORRELATION_ID': randomUUID(),
      'WM_SVC.NAME': 'Walmart Marketplace',
      Accept: 'application/json',
      WM_MARKET: config.market,
    });
    const next = list.meta.nextCursor;
    return [
      list.elements?.order ?? (Number(list.meta.totalCount) === 0 ? [] : null),
      next === 'null' ? null : next,
    ];
  });
  return rows.map((row) => walmartOrder(config.market, row, sampledAt));
}
