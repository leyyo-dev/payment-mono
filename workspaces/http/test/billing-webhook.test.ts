import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, Input, Output, provider, testResets, type HandlerContext } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { HttpApi, Post, Status } from '@leyyo/common-http';
import type { BillingEvent } from '@leyyo/billing';
import { BillingMemory } from '@leyyo/billing/testing';
import { BILLING_EVENTS, BillingWebhook } from '@leyyo/payment-http/billing';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';

const seen: (readonly BillingEvent[])[] = [];

@HttpApi('/billing')
class NotificationApi {
  @Post('/notifications')
  @BillingWebhook('memory')
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  take(_input: unknown, ctx?: HandlerContext): Promise<void> {
    seen.push(ctx?.get(BILLING_EVENTS) ?? []);
    return Promise.resolve();
  }
}

@Controller()
class NotificationController extends NotificationApi {}

let address = '';
let billing: BillingMemory | undefined;

beforeAll(async () => {
  config.load({ sources: [testTool.source({})] });
  billing = BillingMemory.create('memory').configure({}).attach();
  await billing.connect();
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  httpServer.mount({ controllers: [NotificationController] });
  const { port } = await server.listen();
  address = `http://127.0.0.1:${String(port)}/billing/notifications`;
});

afterAll(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  await testResets.$testRun();
  config.$testReset();
});

describe('@BillingWebhook', () => {
  test('[payment-t537] a verified notification reaches the handler with its events; a changed, an unsigned and a multipart one are refused with 401 before it', async () => {
    assert.ok(billing !== undefined);
    const made = await billing.subscribe({
      customerId: 'cus_1',
      items: [{ priceId: 'price_pro' }],
      reference: 'S-1',
    });
    const notification = billing.notificationOf(made.id, 'created');
    const headers = notification.headers as Record<string, string>;
    const body = notification.body as string;
    const post = async (given: RequestInit): Promise<number> =>
      (await fetch(address, { method: 'POST', ...given })).status;
    assert.equal(await post({ headers, body }), 204);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.[0]?.subscriptionId, made.id);
    assert.equal(seen[0][0].kind, 'created');
    assert.equal(await post({ headers, body: body.replace('S-1', 'S-2') }), 401);
    assert.equal(await post({ headers: { 'content-type': 'application/json' }, body }), 401);
    const form = new FormData();
    form.set('body', body);
    assert.equal(await post({ headers, body: form }), 401);
    assert.equal(seen.length, 1);
  });
});
