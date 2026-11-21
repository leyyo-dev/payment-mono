import { createHmac } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up. */
export const KEYS = {
  accessToken: 'velo-sandbox-token',
  locationId: 'LVELO',
  webhookSecret: 'velo-signature-key',
  webhookUrl: 'https://velo.example/webhooks/square',
};

/** A Payment as Square answers it. */
export function paymentOf(
  id: string,
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    status: 200,
    body: {
      payment: {
        id,
        status,
        amount_money: { amount: 1050, currency: 'EUR' },
        total_money: { amount: 1050, currency: 'EUR' },
        reference_id: 'R-1001',
        ...extra,
      },
    },
  };
}

/** Square's error answer: `{ errors: [{ category, code, detail }] }`. */
export function errorOf(status: number, category: string, code: string): TestHttpReply {
  return { status, body: { errors: [{ category, code, detail: 'fake' }] } };
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path } = request;
  if (path === '/v2/online-checkout/payment-links') {
    const id = `PL${String(count)}`;
    return {
      status: 200,
      body: {
        payment_link: { id, url: `https://square.link/u/${id}`, order_id: `O${String(count)}` },
      },
    };
  }
  if (path === '/v2/refunds') {
    const body = request.body as { amount_money: unknown; payment_id: string };
    return {
      status: 200,
      body: {
        refund: {
          id: `R${String(count)}`,
          status: 'PENDING',
          amount_money: body.amount_money,
          payment_id: body.payment_id,
        },
      },
    };
  }
  if (path === '/v2/payments') {
    const body = request.body as { autocomplete: boolean };
    return paymentOf(`P${String(count)}`, body.autocomplete ? 'COMPLETED' : 'APPROVED');
  }
  const id = /^\/v2\/payments\/([^/]+)/.exec(path)?.[1] ?? 'P0';
  if (path.endsWith('/complete')) {
    return paymentOf(id, 'COMPLETED');
  }
  if (path.endsWith('/cancel')) {
    return paymentOf(id, 'CANCELED');
  }
  return paymentOf(id, 'COMPLETED');
}

/** A webhook as Square sends it: base64 HMAC-SHA256 of the URL and the body. */
export function notificationOf(
  event: Readonly<Record<string, unknown>>,
  secret = KEYS.webhookSecret,
  url = KEYS.webhookUrl,
): PaymentNotification {
  const body = JSON.stringify(event);
  const signature = createHmac('sha256', secret).update(`${url}${body}`).digest('base64');
  return { headers: { 'x-square-hmacsha256-signature': signature }, body };
}

/** An event of a payment that was completed. */
export const UPDATED = {
  merchant_id: 'MVELO',
  type: 'payment.updated',
  event_id: 'e-1',
  created_at: '2026-11-21T10:00:00Z',
  data: {
    type: 'payment',
    id: 'P1',
    object: {
      payment: {
        id: 'P1',
        status: 'COMPLETED',
        amount_money: { amount: 1050, currency: 'EUR' },
        reference_id: 'R-1001',
      },
    },
  },
};
