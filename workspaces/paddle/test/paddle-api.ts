import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import { createHmac } from 'node:crypto';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up, a sandbox key's form. */
export const KEYS = {
  apiKey: 'pdl_sdbx_apikey_velo',
  webhookSecret: 'pdl_ntfset_velo',
};

/** A transaction as Paddle answers it, under `data`. */
export function transactionOf(
  id: string,
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    status: 200,
    body: {
      data: {
        id,
        status,
        currency_code: 'EUR',
        custom_data: { reference: 'R-1001' },
        checkout: { url: `https://velo.example/pay?_ptxn=${id}` },
        details: {
          totals: { total: '1050', grand_total: '1050', currency_code: 'EUR' },
          line_items: [
            { id: 'txnitm_1', totals: { total: '600' } },
            { id: 'txnitm_2', totals: { total: '450' } },
          ],
        },
        adjustments: [],
        ...extra,
      },
      meta: { request_id: 'velo-request' },
    },
  };
}

/** Paddle's error answer: `{ error: { type, code, detail } }`. */
export function errorOf(status: number, code: string): TestHttpReply {
  return {
    status,
    body: { error: { type: 'request_error', code, detail: 'fake' }, meta: { request_id: 'r' } },
  };
}

/** How the fake answers every request: by the path and the method. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path, method } = request;
  if (path === '/transactions' && method === 'POST') {
    return transactionOf(`txn_${String(count)}`, 'ready');
  }
  if (path === '/adjustments') {
    const body = request.body as { transaction_id?: string; items?: { amount?: string }[] };
    const total = body.items?.reduce((sum, i) => sum + Number(i.amount ?? '0'), 0) ?? 1050;
    return {
      status: 201,
      body: {
        data: {
          id: `adj_${String(count)}`,
          action: 'refund',
          status: 'pending_approval',
          transaction_id: body.transaction_id,
          currency_code: 'EUR',
          totals: { total: String(total === 0 ? 1050 : total), currency_code: 'EUR' },
        },
      },
    };
  }
  const id = /^\/transactions\/([^/]+)/.exec(path)?.[1] ?? 'txn_0';
  if (method === 'PATCH') {
    return transactionOf(id, 'canceled');
  }
  return transactionOf(id, 'completed');
}

/** A notification as Paddle sends it: `Paddle-Signature` with `ts` and `h1`. */
export function notificationOf(
  event: Readonly<Record<string, unknown>>,
  secret = KEYS.webhookSecret,
  ts = Math.floor(Date.now() / 1000),
): PaymentNotification {
  const body = JSON.stringify(event);
  const h1 = createHmac('sha256', secret)
    .update(`${String(ts)}:${body}`)
    .digest('hex');
  return { headers: { 'Paddle-Signature': `ts=${String(ts)};h1=${h1}` }, body };
}

/** A notification of a completed transaction. */
export const COMPLETED = {
  event_id: 'evt_1',
  event_type: 'transaction.completed',
  occurred_at: '2026-11-21T10:00:00.000000Z',
  notification_id: 'ntf_1',
  data: {
    id: 'txn_1',
    status: 'completed',
    currency_code: 'EUR',
    custom_data: { reference: 'R-1001' },
    details: { totals: { total: '1050', grand_total: '1050' } },
  },
};
