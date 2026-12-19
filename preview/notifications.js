import { createHmac, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { shopDomain } from '../src/shopifyAuth.js';

function equal(expected, supplied) {
  if (!expected || !supplied) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function notificationApp({ stores, walmartAuth, squareAuth, notify }) {
  const app = express();
  app.get('/health', (_req, res) => res.json({ mode: 'shadow', inventoryWrites: false }));
  app.post(
    '/shadow/:source',
    express.raw({ type: () => true, limit: '2mb', inflate: false }),
    async (req, res) => {
      const source = req.params.source;
      let valid = false;
      if (source === 'shopify' || source === 'nwt') {
        const store = stores.find((s) => s.key === (source === 'shopify' ? 'strawberry' : 'nwt'));
        if (
          store?.clientSecret &&
          req.get('x-shopify-shop-domain') === shopDomain(store.domain) &&
          Buffer.isBuffer(req.body)
        ) {
          const signature = createHmac('sha256', store.clientSecret).update(req.body).digest('base64');
          valid = equal(signature, req.get('x-shopify-hmac-sha256'));
        }
      } else if (source === 'walmart' && walmartAuth?.includes(':')) {
        valid = equal('Basic ' + Buffer.from(walmartAuth).toString('base64'), req.get('authorization'));
      } else if (source === 'square' && squareAuth?.key && squareAuth.url && Buffer.isBuffer(req.body)) {
        const signature = createHmac('sha256', squareAuth.key)
          .update(squareAuth.url)
          .update(req.body)
          .digest('base64');
        valid = equal(signature, req.get('x-square-hmacsha256-signature'));
      }
      if (!valid) return res.sendStatus(401);
      try {
        await notify(source);
        res.sendStatus(200);
      } catch {
        res.sendStatus(503);
      }
    },
  );
  return app;
}

// Use a dedicated queue. Acknowledge only after committing the wake-up to MySQL.
export async function pollQueue(queue, notify) {
  const messages = await queue.receive();
  if (!messages.length) return;
  await notify('amazon');
  for (const message of messages) await queue.remove(message.ReceiptHandle);
}

export async function sqsQueue(QueueUrl, region) {
  const { SQSClient, ReceiveMessageCommand, DeleteMessageCommand } = await import('@aws-sdk/client-sqs');
  const client = new SQSClient({ region });
  return {
    receive: async () =>
      (
        await client.send(
          new ReceiveMessageCommand({
            QueueUrl,
            MaxNumberOfMessages: 10,
            WaitTimeSeconds: 15,
          }),
        )
      ).Messages ?? [],
    remove: (ReceiptHandle) => client.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle })),
  };
}
