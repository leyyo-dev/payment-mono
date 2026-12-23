import { createHmac } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

/** The HMAC key of Adyen's documented example. */
export const EXAMPLE_HMAC_KEY = '44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056';

/** The keys of the tests: made up, but the HMAC key of Adyen's example. */
export const KEYS = {
  apiKey: 'velo-api-key',
  merchantAccount: 'VeloECOM',
  hmacKey: EXAMPLE_HMAC_KEY,
  webhookUser: 'velo-hook',
  webhookPassword: 'velo-hook-password',
};

/** The `paymentMethod` of Drop-in for a card: encrypted fields of Adyen's test form. */
export const CARD = JSON.stringify({
  type: 'scheme',
  encryptedCardNumber: 'test_4111111111111111',
  encryptedExpiryMonth: 'test_03',
  encryptedExpiryYear: 'test_2030',
  encryptedSecurityCode: 'test_737',
});

/** Adyen's error answer: `{ status, errorCode, message, errorType }`. */
export function errorOf(
  status: number,
  errorType = 'validation',
  errorCode = '000',
): TestHttpReply {
  return { status, body: { status, errorCode, message: 'fake', errorType } };
}

/** A stored payment method as Adyen answers it (`/storedPaymentMethods`). */
export function storedOf(
  id: string,
  shopperReference: string,
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    expiryMonth: '03',
    expiryYear: '2030',
    holderName: 'Deniz Rider',
    id,
    brand: 'visa',
    lastFour: '1111',
    shopperReference,
    type: 'scheme',
    ...extra,
  };
}

/** The stored payment methods the fake keeps, by their shopper. */
const stored = new Map<string, string[]>();

/** The stored payment methods of the fake: stored, listed, deleted. */
function storedAnswerOf(request: TestHttpRequest, count: number): TestHttpReply | undefined {
  const { path, method } = request;
  const found = /^\/v72\/storedPaymentMethods(?:\/([^/?]+))?$/.exec(path);
  if (found === null) {
    return undefined;
  }
  if (method === 'POST') {
    const shopper = (request.body as { shopperReference?: string }).shopperReference ?? 'none';
    const id = `STORED${String(count).padStart(6, '0')}`;
    stored.set(shopper, [...(stored.get(shopper) ?? []), id]);
    return { status: 201, body: storedOf(id, shopper) };
  }
  const shopper = new URL(request.url, 'http://fake').searchParams.get('shopperReference') ?? '';
  if (method === 'DELETE') {
    stored.set(
      shopper,
      (stored.get(shopper) ?? []).filter((i) => i !== found[1]),
    );
    return { status: 204 };
  }
  return {
    status: 200,
    body: {
      merchantAccount: KEYS.merchantAccount,
      shopperReference: shopper,
      storedPaymentMethods: (stored.get(shopper) ?? []).map((i) => storedOf(i, shopper)),
    },
  };
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path } = request;
  const storedAnswer = storedAnswerOf(request, count);
  if (storedAnswer !== undefined) {
    return storedAnswer;
  }
  const body = request.body as {
    amount?: unknown;
    reference?: string;
    additionalData?: { manualCapture?: string };
  };
  if (path === '/v72/sessions') {
    return {
      status: 201,
      body: {
        id: `CS${String(count)}`,
        url: `https://checkoutshopper-test.adyen.com/checkoutshopper/v1/sessions/CS${String(count)}/payments`,
        sessionData: 'Ab02b4c0...',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        amount: body.amount,
      },
    };
  }
  if (path === '/v72/payments') {
    return {
      status: 200,
      body: {
        pspReference: `PSP${String(count)}`,
        resultCode: 'Authorised',
        merchantReference: body.reference,
        amount: body.amount,
      },
    };
  }
  const payment = /^\/v72\/payments\/([^/]+)\//.exec(path)?.[1] ?? 'PSP0';
  return {
    status: 201,
    body: {
      pspReference: `MOD${String(count)}`,
      paymentPspReference: payment,
      status: 'received',
      amount: body.amount,
      merchantAccount: KEYS.merchantAccount,
    },
  };
}

/** A notification item of an authorisation, signed with the key. */
export function itemOf(
  extra: Readonly<Record<string, unknown>> = {},
  key = EXAMPLE_HMAC_KEY,
): Readonly<Record<string, unknown>> {
  const item = {
    amount: { value: 1050, currency: 'EUR' },
    pspReference: 'PSP1',
    eventCode: 'AUTHORISATION',
    eventDate: '2026-11-21T10:00:00+01:00',
    merchantAccountCode: KEYS.merchantAccount,
    merchantReference: 'R-1001',
    success: 'true',
    ...extra,
  } as {
    amount: { value: number; currency: string };
    pspReference: string;
    originalReference?: string;
    merchantAccountCode: string;
    merchantReference: string;
    eventCode: string;
    success: string;
  };
  const signed = [
    item.pspReference,
    item.originalReference ?? '',
    item.merchantAccountCode,
    item.merchantReference,
    item.amount.value,
    item.amount.currency,
    item.eventCode,
    item.success,
  ].join(':');
  const hmacSignature = createHmac('sha256', Buffer.from(key, 'hex'))
    .update(signed)
    .digest('base64');
  return { ...item, additionalData: { hmacSignature } };
}

/** A notification as Adyen sends it, with the basic authentication of the webhook. */
export function notificationOf(
  items: readonly Readonly<Record<string, unknown>>[] = [itemOf()],
  live = 'false',
): PaymentNotification {
  const basic = Buffer.from(`${KEYS.webhookUser}:${KEYS.webhookPassword}`).toString('base64');
  return {
    headers: { authorization: `Basic ${basic}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      live,
      notificationItems: items.map((i) => ({ NotificationRequestItem: i })),
    }),
  };
}
