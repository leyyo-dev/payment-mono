import { createHash } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

/** The credentials of the tests: made up. */
export const KEYS = {
  clientId: 'velo-client',
  clientSecret: 'velo-secret',
  webhookId: 'WH-VELO-1',
};

/** The batch the fake knows. */
export const BATCH_ID = '3TRXJ4Z8XJ8QY';

/** The item of that batch. */
const ITEM_ID = '8AELMXH8UB2P8';

/**
 * The fake's stand-in for PayPal's RSA signature: the SHA-256 of the event as it came, so a
 * changed event fails as it would at PayPal.
 */
function signatureOf(event: string): string {
  return createHash('sha256').update(event).digest('hex');
}

/** A payout item as the Payouts API answers it (`payout_batch_items`). */
export function itemOf(
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    payout_item_id: ITEM_ID,
    transaction_id: '0C413693MN970190K',
    transaction_status: status,
    payout_item_fee: { currency: 'EUR', value: '0.25' },
    payout_batch_id: BATCH_ID,
    payout_item: {
      recipient_type: 'EMAIL',
      amount: { currency: 'EUR', value: '10.50' },
      note: 'Rental share',
      receiver: 'vendor@velo.example',
      sender_item_id: 'W-1001',
      recipient_wallet: 'PAYPAL',
    },
    time_processed: '2026-12-23T10:00:05Z',
    ...extra,
  };
}

/** A payout batch as `GET /v1/payments/payouts/{id}` answers it. */
export function batchOf(
  status: string,
  items: readonly Readonly<Record<string, unknown>>[],
): TestHttpReply {
  return {
    status: 200,
    body: {
      batch_header: {
        payout_batch_id: BATCH_ID,
        batch_status: status,
        time_created: '2026-12-23T10:00:00Z',
        sender_batch_header: { sender_batch_id: 'w-1001' },
        funding_source: 'BALANCE',
        amount: { currency: 'EUR', value: '10.50' },
        fees: { currency: 'EUR', value: '0.25' },
      },
      items,
    },
  };
}

/** PayPal's error answer: `{ name, message, debug_id, details }`. */
export function errorOf(status: number, name: string, issue?: string): TestHttpReply {
  return {
    status,
    body: {
      name,
      message: 'fake',
      debug_id: 'ca787bdf80d7a',
      ...(issue === undefined ? {} : { details: [{ issue }] }),
    },
  };
}

/** The raw `webhook_event` of a request to `verify-webhook-signature`. */
function eventOf(text: string): string {
  const at = text.indexOf('"webhook_event":');
  return text.slice(at + '"webhook_event":'.length, -1);
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest): TestHttpReply {
  const { path, method } = request;
  if (path === '/v1/oauth2/token') {
    return {
      status: 200,
      body: { access_token: 'A21-velo', token_type: 'Bearer', expires_in: 32400 },
    };
  }
  if (path === '/v1/notifications/verify-webhook-signature') {
    const body = request.body as Readonly<Record<string, unknown>>;
    const isValid =
      body['webhook_id'] === KEYS.webhookId &&
      body['transmission_sig'] === signatureOf(eventOf(request.text));
    return { status: 200, body: { verification_status: isValid ? 'SUCCESS' : 'FAILURE' } };
  }
  if (path === '/v1/payments/payouts' && method === 'POST') {
    const body = request.body as { sender_batch_header: Readonly<Record<string, unknown>> };
    return {
      status: 201,
      body: {
        batch_header: {
          payout_batch_id: BATCH_ID,
          batch_status: 'PENDING',
          sender_batch_header: body.sender_batch_header,
        },
        links: [],
      },
    };
  }
  if (path === `/v1/payments/payouts/${BATCH_ID}`) {
    return batchOf('SUCCESS', [itemOf('SUCCESS')]);
  }
  return errorOf(404, 'RESOURCE_NOT_FOUND');
}

/** A webhook as PayPal posts it: the event as JSON and the five `PAYPAL-*` headers. */
export function notificationOf(event: Readonly<Record<string, unknown>>): PaymentNotification {
  const body = JSON.stringify(event, null, 2);
  return {
    headers: {
      'PAYPAL-AUTH-ALGO': 'SHA256withRSA',
      'PAYPAL-CERT-URL': 'https://api-m.sandbox.paypal.com/v1/notifications/certs/CERT-velo',
      'PAYPAL-TRANSMISSION-ID': '69cd13f0-d67a-11e5-baa3-778b53f4ae55',
      'PAYPAL-TRANSMISSION-SIG': signatureOf(body),
      'PAYPAL-TRANSMISSION-TIME': '2026-12-23T10:00:00Z',
    },
    body,
  };
}

/** An event of a payout item: its resource is the item. */
export function itemEventOf(
  type: string,
  resource: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return {
    id: 'WH-2N242548W9943490U-1JU23391CS4765624',
    event_type: type,
    resource_type: 'payouts_item',
    create_time: '2026-12-23T10:00:06Z',
    resource,
  };
}
