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

/** A Dispute as Square answers it (the example of its reference, with made-up ids). */
export function disputeOf(
  id: string,
  state: string,
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return { status: 200, body: { dispute: { ...disputeBody(id, state), ...extra } } };
}

/** The body of a Dispute. */
function disputeBody(id: string, state: string): Readonly<Record<string, unknown>> {
  return {
    id,
    state,
    reason: 'NO_KNOWLEDGE',
    amount_money: { amount: 1050, currency: 'EUR' },
    due_at: '2026-12-31T00:00:00.000Z',
    disputed_payment: { payment_id: 'P1' },
    card_brand: 'VISA',
    version: 2,
    location_id: KEYS.locationId,
  };
}

/** A Card on file as Square answers it; the fake keeps the ones it made. */
interface FakeCard {
  readonly id: string;
  readonly customer_id?: string;
  readonly card_brand: string;
  readonly last_4: string;
  readonly exp_month: number;
  readonly exp_year: number;
  enabled: boolean;
}

/** The cards on file of the fake, by their id. */
const CARDS = new Map<string, FakeCard>();

/** How the fake answers a request of the Cards API; `undefined` for another path. */
function cardAnswerOf(request: TestHttpRequest, count: number): TestHttpReply | undefined {
  const { path, method } = request;
  if (path === '/v2/cards' && method === 'GET') {
    const owner = request.query.get('customer_id');
    const cards = [...CARDS.values()].filter((i) => i.enabled && i.customer_id === owner);
    return { status: 200, body: { cards } };
  }
  if (path === '/v2/cards') {
    const body = request.body as { card?: { customer_id?: string } };
    const card: FakeCard = {
      id: `ccof:card${String(count)}`,
      ...(body.card?.customer_id === undefined ? {} : { customer_id: body.card.customer_id }),
      card_brand: 'VISA',
      last_4: '1111',
      exp_month: 11,
      exp_year: 2030,
      enabled: true,
    };
    CARDS.set(card.id, card);
    return { status: 200, body: { card } };
  }
  const id = /^\/v2\/cards\/([^/]+)\/disable$/.exec(path)?.[1];
  if (id === undefined) {
    return undefined;
  }
  const card = CARDS.get(decodeURIComponent(id));
  if (card !== undefined) {
    card.enabled = false;
  }
  return { status: 200, body: { card: card ?? { id: decodeURIComponent(id), enabled: false } } };
}

/** How the fake answers a request of the Disputes API; `undefined` for another path. */
function disputeAnswerOf(request: TestHttpRequest): TestHttpReply | undefined {
  const [, id, action] = /^\/v2\/disputes\/([^/]+)(?:\/([a-z-]+))?$/.exec(request.path) ?? [];
  if (id === undefined) {
    return undefined;
  }
  if (action === 'evidence-text') {
    const body = request.body as { evidence_type?: string; evidence_text?: string };
    return {
      status: 200,
      body: { evidence: { id: 'EV1', dispute_id: id, ...body, idempotency_key: undefined } },
    };
  }
  const states: Readonly<Record<string, string>> = {
    accept: 'ACCEPTED',
    'submit-evidence': 'PROCESSING',
  };
  return disputeOf(id, states[action ?? ''] ?? 'EVIDENCE_REQUIRED');
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path } = request;
  const other = cardAnswerOf(request, count) ?? disputeAnswerOf(request);
  if (other !== undefined) {
    return other;
  }
  if (path === '/v2/customers') {
    const body = request.body as { reference_id?: string };
    return {
      status: 200,
      body: { customer: { id: `C${String(count)}`, reference_id: body.reference_id, version: 0 } },
    };
  }
  if (path.startsWith('/v2/customers/')) {
    return { status: 200, body: {} };
  }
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

/** An event of a dispute that waits for the seller's evidence. */
export const DISPUTED = {
  merchant_id: 'MVELO',
  type: 'dispute.created',
  event_id: 'e-9',
  created_at: '2026-12-01T10:00:00Z',
  data: {
    type: 'dispute',
    id: 'D1',
    object: { dispute: disputeBody('D1', 'EVIDENCE_REQUIRED') },
  },
};
