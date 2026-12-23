import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  defineCheck,
  ForbiddenError,
  Input,
  Output,
  pipeline,
  provider,
  registry,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { Post, Status } from '@leyyo/common-http';
import { PaymentMemory } from '@leyyo/payment/testing';
import { PaymentWebhook } from '@leyyo/payment-http';
import { Controller, httpServer, MemoryHttpProvider, type HttpReply } from '@leyyo/server';

/**
 * A rule that asks for a caller and finds none, as `@Authenticate` of `@leyyo/security` on a call
 * without a credential: tagged `security` only. 403, so it is told apart from the 401 of a
 * signature.
 */
const signedInDef = defineCheck({
  fqn: 'payment-test.opener.SignedIn',
  contexts: ['http'],
  tags: ['security'],
  failure: ForbiddenError,
  defaultCallback: () => false,
});
const SignedIn = signedInDef.factory(() => signedInDef.decorate(undefined));

/** A decorator tagged `opens-security`, as `@Public` of `@leyyo/security` is. */
const openDef = registry.define({
  fqn: 'payment-test.opener.Open',
  targets: ['class', 'method'],
  tags: ['security', 'opens-security'],
});
const Open = openDef.factory(() => openDef.decorate());

/** The routes whose handlers ran, in order. */
const seen: string[] = [];

/** The rule on the controller: every route of it takes the provider's notifications only. */
@Controller({ path: '/provider-notifications' })
@PaymentWebhook('memory')
@SignedIn()
class ProviderNotificationController {
  @Post('/opened')
  @Open()
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  opened(): void {
    seen.push('opened');
  }

  @Post('/closed')
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  closed(): void {
    seen.push('closed');
  }
}

/** The rule on the route, the opener beside it. */
@Controller({ path: '/route-notifications' })
class RouteNotificationController {
  @Post('/opened')
  @Open()
  @PaymentWebhook('memory')
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  opened(): void {
    seen.push('route-opened');
  }

  @Post('/closed')
  @PaymentWebhook('memory')
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  closed(): void {
    seen.push('route-closed');
  }
}

let server: MemoryHttpProvider;
let memory: PaymentMemory | undefined;

/** A notification of a new payment, as the provider would sign it. */
async function notificationOf(
  reference: string,
): Promise<{ headers: Record<string, string>; body: string }> {
  assert.ok(memory !== undefined);
  const made = await memory.create({
    amount: { value: 1050, currency: 'EUR' },
    paymentMethod: 'memory-card',
    reference,
  });
  const notification = memory.notificationOf(made.id);
  return {
    headers: notification.headers as Record<string, string>,
    body: notification.body as string,
  };
}

/** Posts a body with headers to a route. */
const post = (path: string, headers: Record<string, string>, body: string): Promise<HttpReply> =>
  server.inject({ method: 'POST', path, headers, rawBody: Buffer.from(body) });

beforeAll(async () => {
  config.load({ sources: [testTool.source({})] });
  memory = PaymentMemory.create('memory').configure({}).attach();
  await memory.connect();
  // Every route of the application asks for a caller.
  pipeline.use(signedInDef);
  server = MemoryHttpProvider.create().attach();
  httpServer.mount({
    controllers: [ProviderNotificationController, RouteNotificationController],
  });
});

afterAll(async () => {
  httpServer.$testReset();
  provider.$testClear('http-server');
  await testResets.$testRun();
  config.$testReset();
});

describe('@PaymentWebhook under an opener (@Public of @leyyo/security)', () => {
  test("[payment-t492] @PaymentWebhook on the controller stays under a method's @Public(): an unsigned or changed notification is 401 and never reaches the handler, a verified one passes without a user; a route without @Public() is asked for a user", async () => {
    const notification = await notificationOf('R-492');
    testMatch.like(
      await post(
        '/provider-notifications/opened',
        { 'content-type': 'application/json' },
        notification.body,
      ),
      { status: 401, body: { name: 'leyyo.payment.PaymentSignatureError' } },
    );
    testMatch.like(
      await post(
        '/provider-notifications/opened',
        notification.headers,
        notification.body.replace('1050', '1'),
      ),
      { status: 401, body: { name: 'leyyo.payment.PaymentSignatureError' } },
    );
    assert.deepEqual(seen, []);
    // The caller rules of the application and of the class are gone, the signature check is not.
    testMatch.like(
      await post('/provider-notifications/opened', notification.headers, notification.body),
      { status: 204 },
    );
    assert.deepEqual(seen, ['opened']);
    // The control: without `@Public()` a verified notification is asked for a user.
    testMatch.like(
      await post('/provider-notifications/closed', notification.headers, notification.body),
      { status: 403, body: { name: 'leyyo.core.ForbiddenError' } },
    );
    assert.deepEqual(seen, ['opened']);
  });

  test('[payment-t493] @Public() beside @PaymentWebhook on the route drops the caller rule of the application and never the signature check; without it the route asks for a user too', async () => {
    seen.length = 0;
    const notification = await notificationOf('R-493');
    testMatch.like(
      await post(
        '/route-notifications/opened',
        { 'content-type': 'application/json' },
        notification.body,
      ),
      { status: 401, body: { name: 'leyyo.payment.PaymentSignatureError' } },
    );
    testMatch.like(
      await post('/route-notifications/opened', notification.headers, notification.body),
      { status: 204 },
    );
    testMatch.like(
      await post('/route-notifications/closed', notification.headers, notification.body),
      { status: 403, body: { name: 'leyyo.core.ForbiddenError' } },
    );
    assert.deepEqual(seen, ['route-opened']);
  });
});
