import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHmac } from 'node:crypto';
import { config, Input, Output, provider, testResets, type HandlerContext } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { HttpApi, Post, Status } from '@leyyo/common-http';
import { MemoryHttpClientProvider } from '@leyyo/http/testing';
import type { PaymentEvent } from '@leyyo/payment';
import { PaymentMemory } from '@leyyo/payment/testing';
import { PAYMENT_EVENTS, PaymentWebhook } from '@leyyo/payment-http';
import { PaymentPaytr } from '@leyyo/payment-paytr';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';

const PAYTR = { merchantId: '100001', merchantKey: 'velo-key', merchantSalt: 'velo-salt' };

/** The events each route's handler got. */
const seen: { memory: (readonly PaymentEvent[])[]; paytr: (readonly PaymentEvent[])[] } = {
  memory: [],
  paytr: [],
};

@HttpApi('/payments')
class NotificationApi {
  @Post('/memory/notifications')
  @PaymentWebhook('memory')
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  memory(_input: unknown, ctx?: HandlerContext): Promise<void> {
    seen.memory.push(ctx?.get(PAYMENT_EVENTS) ?? []);
    return Promise.resolve();
  }

  @Post('/paytr/notifications')
  @PaymentWebhook('paytr')
  @Input('unknown')
  @Output('string')
  @Status(200)
  paytr(_input: unknown, ctx?: HandlerContext): Promise<string> {
    seen.paytr.push(ctx?.get(PAYMENT_EVENTS) ?? []);
    return Promise.resolve('ignored');
  }
}

@Controller()
class NotificationController extends NotificationApi {}

let base = '';
let memory: PaymentMemory | undefined;

/** Posts a notification as the provider would. */
const post = (
  path: string,
  notification: { headers: Record<string, string>; body: string },
): Promise<Response> =>
  fetch(`${base}/payments${path}`, {
    method: 'POST',
    headers: notification.headers,
    body: notification.body,
  });

/** A PayTR callback form, hashed with the store's key and salt. */
const paytrCallback = (
  oid: string,
  key = PAYTR.merchantKey,
): { headers: Record<string, string>; body: string } => {
  const hash = createHmac('sha256', key)
    .update(`${oid}${PAYTR.merchantSalt}success1050`)
    .digest('base64');
  const body = new URLSearchParams({
    merchant_oid: oid,
    status: 'success',
    total_amount: '1050',
    hash,
    payment_type: 'card',
    currency: 'TL',
    payment_amount: '1050',
    test_mode: '1',
  }).toString();
  return { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body };
};

beforeAll(async () => {
  config.load({ sources: [testTool.source({})] });
  MemoryHttpClientProvider.create()
    .client({ timeoutMs: 1000 })
    .handle(() => ({ status: 500, headers: {}, body: new Uint8Array() }))
    .attach();
  memory = PaymentMemory.create('memory').configure({}).attach();
  await memory.connect();
  const paytr = PaymentPaytr.create('paytr').configure(PAYTR).attach();
  await paytr.connect();
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  httpServer.mount({ controllers: [NotificationController] });
  const address = await server.listen();
  base = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  provider.$testClear('http-client');
  await testResets.$testRun();
  config.$testReset();
});

describe('@PaymentWebhook', () => {
  test('[payment-t298] a verified notification reaches the handler with its events', async () => {
    assert.ok(memory !== undefined);
    const made = await memory.create({
      amount: { value: 1050, currency: 'EUR' },
      paymentMethod: 'memory-card',
      reference: 'R1',
    });
    const notification = memory.notificationOf(made.id);
    const answer = await post('/memory/notifications', {
      headers: notification.headers as Record<string, string>,
      body: notification.body as string,
    });
    assert.equal(answer.status, 204);
    assert.equal(seen.memory.at(-1)?.[0]?.paymentId, made.id);
  });

  test('[payment-t299] a changed or unsigned notification is refused with 401 before the handler', async () => {
    assert.ok(memory !== undefined);
    const made = await memory.create({
      amount: { value: 500, currency: 'EUR' },
      paymentMethod: 'memory-card',
      reference: 'R2',
    });
    const notification = memory.notificationOf(made.id);
    const count = seen.memory.length;
    const changed = await post('/memory/notifications', {
      headers: notification.headers as Record<string, string>,
      body: (notification.body as string).replace('500', '1'),
    });
    assert.equal(changed.status, 401);
    const unsigned = await post('/memory/notifications', {
      headers: { 'content-type': 'application/json' },
      body: notification.body as string,
    });
    assert.equal(unsigned.status, 401);
    assert.equal(seen.memory.length, count);
  });

  test('[payment-t300] PayTR gets its plain OK, whatever the handler gave', async () => {
    const answer = await post('/paytr/notifications', paytrCallback('R1001'));
    assert.equal(answer.status, 200);
    assert.match(answer.headers.get('content-type') ?? '', /^text\/plain/);
    assert.equal(await answer.text(), 'OK');
    assert.equal(seen.paytr.at(-1)?.[0]?.paymentId, 'R1001');
  });

  test('[payment-t301] a PayTR callback with another hash is refused and gets no OK', async () => {
    const count = seen.paytr.length;
    const answer = await post('/paytr/notifications', paytrCallback('R1002', 'other-key'));
    assert.equal(answer.status, 401);
    assert.notEqual(await answer.text(), 'OK');
    assert.equal(seen.paytr.length, count);
  });
});
