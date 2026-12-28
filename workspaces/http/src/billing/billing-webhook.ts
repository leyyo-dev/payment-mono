import { defineInterceptor, token, type HandlerContext } from '@leyyo/core';
import { billings, BillingSignatureError, type BillingEvent } from '@leyyo/billing';
import { HTTP_REQUEST } from '@leyyo/server';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The events of the notification a route of `@BillingWebhook` took, verified:
 * `ctx.get(BILLING_EVENTS)` in its handler.
 */
export const BILLING_EVENTS = token<readonly BillingEvent[]>(FQN.of('BillingEvents'));

/** The options of `@BillingWebhook`: the connection by its name in `billings`, `main` by default. */
type WebhookConnection = string | undefined;

const def = defineInterceptor<WebhookConnection>({
  fqn: FQN.of('BillingWebhook'),
  contexts: ['http'],
  // As `@PaymentWebhook`: the signature is the call's credential, on a route only.
  tags: ['security', 'secures-itself', 'route-only'],
  // Around the checks and the input pipeline: nothing reads a call before it is verified.
  wraps: 'call',
  callback: async (
    ctx: HandlerContext,
    connection: WebhookConnection,
    call: () => Promise<unknown>,
  ): Promise<unknown> => {
    const request = ctx.find(HTTP_REQUEST);
    const billing = billings.get(connection);
    if (request?.rawBody === undefined) {
      // Not over HTTP, or a body without raw bytes (multipart): nothing to verify, never run.
      throw new BillingSignatureError({
        connection: billing.name,
        driver: billing.tech,
        op: 'verify',
        reason: 'no raw body',
      });
    }
    ctx.set(
      BILLING_EVENTS,
      await billing.verify({
        headers: request.headers,
        body: request.rawBody,
        query: request.query,
      }),
    );
    return call();
  },
});

/**
 * Takes a route only for the verified notifications (webhooks) of a billing connection:
 * `@BillingWebhook('stripe')` (`main` without a name). It hands the raw body of the call and its
 * headers to `verify` of the connection before the other checks and the input pipeline, so a forged
 * notification never reaches the handler (`BillingSignatureError`, 401); the handler reads the
 * events with `ctx.get(BILLING_EVENTS)`. It is the route's security, as `@PaymentWebhook` is.
 */
export const BillingWebhook = def.factory((connection?: string) => def.decorate(connection));
