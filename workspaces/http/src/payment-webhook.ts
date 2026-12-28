import { defineInterceptor, token, type HandlerContext } from '@leyyo/core';
import { PaymentSignatureError, payments, type PaymentEvent } from '@leyyo/payment';
import { HTTP_REQUEST, HTTP_RESPONSE } from '@leyyo/server';
import { FQN } from './leyyo/namespace.ts';

/**
 * The events of the notification a route of `@PaymentWebhook` took, verified:
 * `ctx.get(PAYMENT_EVENTS)` in its handler.
 */
export const PAYMENT_EVENTS = token<readonly PaymentEvent[]>(FQN.of('PaymentEvents'));

/** The options of `@PaymentWebhook`: the connection by its name in `payments`, `main` by default. */
type WebhookConnection = string | undefined;

const def = defineInterceptor<WebhookConnection>({
  fqn: FQN.of('PaymentWebhook'),
  contexts: ['http'],
  // The provider's signature is the call's credential: the route needs no other security, and no
  // security layer either (`secures-itself`: no `leyyo.core.security.none` for it, common-1378).
  // Only on a route: the whole application never takes one sender's signature (common-1752).
  tags: ['security', 'secures-itself', 'route-only'],
  // Around the checks and the input pipeline: nothing reads a call before it is verified.
  wraps: 'call',
  callback: async (
    ctx: HandlerContext,
    connection: WebhookConnection,
    call: () => Promise<unknown>,
  ): Promise<unknown> => {
    const request = ctx.find(HTTP_REQUEST);
    const payment = payments.get(connection);
    if (request?.rawBody === undefined) {
      // Not over HTTP, or a body without raw bytes (multipart): nothing to verify, never run.
      throw new PaymentSignatureError({
        connection: payment.name,
        driver: payment.tech,
        op: 'verify',
        reason: 'no raw body',
      });
    }
    const events = await payment.verify({
      headers: request.headers,
      body: request.rawBody,
      query: request.query,
    });
    ctx.set(PAYMENT_EVENTS, events);
    const result = await call();
    const answer = payment.notificationAnswer;
    if (answer === undefined) {
      return result;
    }
    // The provider takes this answer only (PayTR's plain OK), whatever the handler gave.
    ctx.find(HTTP_RESPONSE)?.setContentType(answer.contentType);
    return answer.body;
  },
});

/**
 * Takes a route only for the verified notifications (webhooks) of a payment connection:
 * `@PaymentWebhook('stripe')` (`main` without a name). It hands the raw body of the call
 * (`HttpRequest.rawBody` of `@leyyo/server`) and its headers to the driver's `verify` before the
 * other checks and the input pipeline, so a forged notification never reaches the handler
 * (`PaymentSignatureError`, 401); the handler reads the events with `ctx.get(PAYMENT_EVENTS)`.
 * When the provider requires an answer of its own (PayTR's plain `OK`), it is sent after the
 * handler ran, whatever the handler gave; the route declares `@Output('string')` for it. It is the
 * route's security (tags `security` and `secures-itself`); on an application that secures every
 * route, put `@Public()` of `@leyyo/security` (2.0.49 or later) next to it, which drops that
 * `@Authenticate` and never this check. Put on a controller, it stays under a method's
 * `@Public()` too (`@leyyo/core` 2.0.277 or later).
 */
export const PaymentWebhook = def.factory((connection?: string) => def.decorate(connection));
