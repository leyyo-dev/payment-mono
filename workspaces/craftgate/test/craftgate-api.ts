import { createHash, createHmac } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up. */
export const KEYS = {
  apiKey: 'velo-api-key',
  secretKey: 'velo-secret-key',
  webhookKey: 'velo-webhook-key',
};

/** A stored card of Craftgate's card storage: `<cardUserKey>:<cardToken>`, made up. */
export const STORED_CARD = 'velo-user:velo-card';

/** A payment shared among the members 11 (6.00, held) and 12 (4.50, approved). */
export const SPLIT_ID = 77;

/** The transactions of the shared payment, as Craftgate answers them. */
const SPLIT_TRANSACTIONS = [
  {
    id: 770,
    price: 6,
    subMerchantMemberId: 11,
    subMerchantMemberPrice: 5.5,
    transactionStatus: 'WAITING_FOR_APPROVAL',
  },
  {
    id: 771,
    price: 4.5,
    subMerchantMemberId: 12,
    subMerchantMemberPrice: 4,
    transactionStatus: 'APPROVED',
  },
];

/** The signature Craftgate expects of a request to `baseUrl`. */
export function signatureOf(request: TestHttpRequest, baseUrl: string): string {
  const rnd = String(request.headers['x-rnd-key']);
  return createHash('sha256')
    .update(
      `${baseUrl}${decodeURIComponent(request.url)}${KEYS.apiKey}${KEYS.secretKey}${rnd}${request.text}`,
    )
    .digest('base64');
}

/** A payment as Craftgate answers it, in its envelope. */
export function paymentOf(
  id: number,
  status = 'SUCCESS',
  phase = 'AUTH',
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    body: {
      data: {
        id,
        price: 10.5,
        paidPrice: 10.5,
        currency: 'TRY',
        conversationId: 'R-1001',
        paymentStatus: status,
        paymentPhase: phase,
        paymentTransactions: [{ id: id * 10, price: 10.5 }],
        ...extra,
      },
    },
  };
}

/** A refund as Craftgate answers it. */
function refundOf(id: number, price: number, type = 'REFUND'): TestHttpReply {
  return {
    body: {
      data: {
        id,
        status: 'SUCCESS',
        refundType: type,
        refundPrice: price,
        currency: 'TRY',
        paymentId: 1,
      },
    },
  };
}

/** Craftgate's error answer: `{ errors: { errorCode, errorDescription, errorGroup } }`. */
export function errorOf(status: number, code: string, group?: string): TestHttpReply {
  return {
    status,
    body: {
      errors: {
        errorCode: code,
        errorDescription: 'fake',
        ...(group === undefined ? {} : { errorGroup: group }),
      },
    },
  };
}

/** How the fake answers every request: by the method and the path. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { method, path } = request;
  const body = (request.body ?? {}) as Readonly<Record<string, unknown>>;
  if (path === '/payment/v1/checkout-payments/init') {
    return {
      body: {
        data: {
          token: `tok-${String(count)}`,
          pageUrl: `https://sandbox-checkout.craftgate.io/?token=tok-${String(count)}`,
          tokenExpireDate: '2030-01-01T00:00:00',
        },
      },
    };
  }
  if (path === '/payment/v1/card-payments' && method === 'POST') {
    return paymentOf(
      100 + count,
      'SUCCESS',
      typeof body['paymentPhase'] === 'string' ? body['paymentPhase'] : 'AUTH',
    );
  }
  if (path.endsWith('/post-auth')) {
    return paymentOf(Number(/(\d+)\/post-auth/.exec(path)?.[1] ?? 1), 'SUCCESS', 'POST_AUTH');
  }
  if (path === '/payment/v1/refunds') {
    return refundOf(count, 10.5, 'CANCEL');
  }
  if (/^\/settlement\/v1\/payment-transactions\/(dis)?approve$/.test(path)) {
    const ids = body['paymentTransactionIds'] as readonly number[];
    const items = ids.map((i) => ({ paymentTransactionId: i, approvalStatus: 'SUCCESS' }));
    return { body: { data: { size: items.length, items } } };
  }
  if (path === '/payment/v1/refund-transactions') {
    return refundOf(count, Number(body['refundPrice'] ?? 0));
  }
  const id = /^\/payment\/v1\/card-payments\/(\d+)$/.exec(path)?.[1];
  if (id !== undefined) {
    return Number(id) === SPLIT_ID
      ? paymentOf(SPLIT_ID, 'SUCCESS', 'AUTH', { paymentTransactions: SPLIT_TRANSACTIONS })
      : paymentOf(Number(id));
  }
  if (path.startsWith('/payment/v1/checkout-payments/')) {
    return paymentOf(7);
  }
  return errorOf(404, '1', undefined);
}

/** A webhook as Craftgate sends it, signed with the webhook key. */
export function webhookOf(
  eventType = 'API_AUTH',
  status = 'SUCCESS',
  payloadId = '1',
  key = KEYS.webhookKey,
): PaymentNotification {
  const eventTimestamp = 1_763_700_000;
  const signature = createHmac('sha256', key)
    .update(`${eventType}${String(eventTimestamp)}${status}${payloadId}`)
    .digest('base64');
  return {
    headers: { 'x-cg-signature-v1': signature, 'content-type': 'application/json' },
    body: JSON.stringify({
      eventType,
      eventTime: '2025-11-21T06:40:00',
      eventTimestamp,
      status,
      payloadId,
    }),
  };
}
