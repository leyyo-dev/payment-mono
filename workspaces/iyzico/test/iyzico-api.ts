import { createHmac } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentCustomer, PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up, in the shape of iyzico's sandbox keys. */
export const KEYS = {
  apiKey: 'sandbox-velo-api-key',
  secretKey: 'sandbox-velo-secret-key',
};

/** A customer with everything iyzico requires: made-up data of the `.example` domain. */
export const CUSTOMER: PaymentCustomer = {
  id: 'C-1',
  name: 'Deniz Rider',
  email: 'rider@velo.example',
  phone: '+905350000000',
  nationalId: '74300864791',
  ip: '203.0.113.10',
  address: { line: 'Moda Cd. 1', city: 'Istanbul', country: 'TR', postalCode: '34710' },
};

/** The keys of sub-merchants: made up; iyzico's are base64, with `/`, `+` and `=`. */
export const SELLERS = ['veloSub/One+1=', 'veloSub/Two+2='] as const;

/** A payment shared among `SELLERS`: 6.00, waiting for its approval, and 4.50, approved. */
export const SPLIT_ID = 77;

/** The items of the shared payment, as iyzico answers them. */
const SPLIT_ITEMS = [
  {
    itemId: SELLERS[0],
    paymentTransactionId: '770',
    transactionStatus: 1,
    price: 6,
    paidPrice: 6,
    subMerchantPrice: 5.5,
  },
  {
    itemId: SELLERS[1],
    paymentTransactionId: '771',
    transactionStatus: 2,
    price: 4.5,
    paidPrice: 4.5,
    subMerchantPrice: 4,
  },
];

/** The hex HMAC-SHA256 of `data` with the secret key, as iyzico signs. */
function hmacOf(data: string, key = KEYS.secretKey): string {
  return createHmac('sha256', key).update(data).digest('hex');
}

/** The `Authorization` iyzico expects of a request, computed here from the documented algorithm. */
export function authorizationOf(request: TestHttpRequest): string {
  const rnd = String(request.headers['x-iyzi-rnd']);
  const signature = hmacOf(`${rnd}${request.path}${request.text}`);
  const params = `apiKey:${KEYS.apiKey}&randomKey:${rnd}&signature:${signature}`;
  return `IYZWSv2 ${Buffer.from(params).toString('base64')}`;
}

/** A response signature: the parameters joined with `:`. */
function signed(params: readonly (string | number)[]): string {
  return hmacOf(params.map(String).join(':'));
}

/** A payment's detail as iyzico answers it, signed. */
export function paymentOf(
  id: number,
  extra: Readonly<Record<string, unknown>> = {},
  items = 1,
): TestHttpReply {
  const payment = {
    status: 'success',
    paymentId: String(id),
    paymentStatus: 'SUCCESS',
    fraudStatus: 1,
    price: 10.5,
    paidPrice: 10.5,
    currency: 'TRY',
    basketId: 'R-1001',
    conversationId: 'R-1001',
    phase: 'AUTH',
    // 10.50 over the items: 6.00, then 4.50 split evenly over the rest.
    itemTransactions: Array.from({ length: items }, (_v, i) => ({
      paymentTransactionId: String(id * 10 + i),
      paidPrice: items === 1 ? 10.5 : i === 0 ? 6 : 4.5 / (items - 1),
    })),
    ...extra,
  };
  return {
    body: {
      ...payment,
      signature: signed([
        payment.paymentId,
        payment.currency,
        payment.basketId,
        payment.conversationId,
        payment.paidPrice,
        payment.price,
      ]),
    },
  };
}

/** iyzico's error answer: `status: failure` with its code, here with HTTP 200. */
export function errorOf(code: string, group?: string, status = 200): TestHttpReply {
  return {
    status,
    body: {
      status: 'failure',
      errorCode: code,
      errorMessage: 'fake',
      ...(group === undefined ? {} : { errorGroup: group }),
    },
  };
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const body = (request.body ?? {}) as Readonly<Record<string, unknown>>;
  switch (request.path) {
    case '/payment/iyzipos/checkoutform/initialize/auth/ecom': {
      const token = `tok-${String(count)}`;
      const conversationId = String(body['conversationId']);
      return {
        body: {
          status: 'success',
          conversationId,
          token,
          tokenExpireTime: 1800,
          paymentPageUrl: `https://sandbox-cpp.iyzipay.com?token=${token}&lang=en`,
          signature: signed([conversationId, token]),
        },
      };
    }
    case '/payment/iyzipos/checkoutform/auth/ecom/detail': {
      const token = String(body['token']);
      const payment = {
        status: 'success',
        paymentId: '7',
        paymentStatus: 'SUCCESS',
        fraudStatus: 1,
        price: 10.5,
        paidPrice: 10.5,
        currency: 'TRY',
        basketId: 'R-1001',
        conversationId: 'R-1001',
        token,
      };
      return {
        body: {
          ...payment,
          signature: signed([
            payment.paymentStatus,
            payment.paymentId,
            payment.currency,
            payment.basketId,
            payment.conversationId,
            payment.paidPrice,
            payment.price,
            payment.token,
          ]),
        },
      };
    }
    case '/payment/detail':
      return Number(body['paymentId']) === SPLIT_ID
        ? paymentOf(SPLIT_ID, { itemTransactions: SPLIT_ITEMS })
        : paymentOf(Number(body['paymentId']));
    case '/payment/iyzipos/item/approve':
    case '/payment/iyzipos/item/disapprove':
      return {
        body: {
          status: 'success',
          conversationId: String(body['conversationId']),
          paymentTransactionId: String(body['paymentTransactionId']),
        },
      };
    case '/payment/cancel':
      return {
        body: {
          status: 'success',
          paymentId: String(body['paymentId']),
          price: 10.5,
          currency: 'TRY',
          conversationId: String(body['conversationId']),
        },
      };
    case '/v2/payment/refund': {
      const answer = {
        paymentId: String(body['paymentId']),
        price: Number(body['price']),
        currency: String(body['currency']),
        conversationId: String(body['conversationId']),
      };
      return {
        body: {
          status: 'success',
          ...answer,
          signature: signed([
            answer.paymentId,
            answer.price,
            answer.currency,
            answer.conversationId,
          ]),
        },
      };
    }
    case '/payment/refund': {
      // A refund v1 of one item: iyzico answers the payment's id beside the item's transaction.
      const transaction = String(body['paymentTransactionId']);
      const answer = {
        paymentId: transaction.slice(0, -1),
        paymentTransactionId: transaction,
        price: Number(body['price']),
        currency: String(body['currency']),
        conversationId: String(body['conversationId']),
      };
      return {
        body: {
          status: 'success',
          ...answer,
          signature: signed([
            answer.paymentId,
            answer.price,
            answer.currency,
            answer.conversationId,
          ]),
        },
      };
    }
    default:
      return errorOf('11');
  }
}

/** A webhook of a checkout form (the HPP format), signed as iyzico signs it. */
export function webhookOf(
  status = 'SUCCESS',
  key = KEYS.secretKey,
  type = 'CHECKOUT_FORM_AUTH',
): PaymentNotification {
  const hook = {
    paymentConversationId: 'R-1001',
    merchantId: '100000',
    token: 'tok-1',
    status,
    iyziReferenceCode: 'ref-1',
    iyziEventType: type,
    iyziEventTime: 1_763_700_000_000,
    iyziPaymentId: 42,
  };
  const signature = hmacOf(
    `${key}${hook.iyziEventType}${String(hook.iyziPaymentId)}${hook.token}${hook.paymentConversationId}${hook.status}`,
    key,
  );
  return {
    headers: { 'X-IYZ-SIGNATURE-V3': signature, 'content-type': 'application/json' },
    body: JSON.stringify(hook),
  };
}

/** A webhook of a payment made through the API (the direct format), signed. */
export function directWebhookOf(status = 'SUCCESS'): PaymentNotification {
  const hook = {
    paymentConversationId: 'R-1002',
    merchantId: '100000',
    paymentId: '43',
    status,
    iyziReferenceCode: 'ref-2',
    iyziEventType: 'API_AUTH',
    iyziEventTime: 1_763_700_000_000,
    iyziPaymentId: 43,
  };
  const signature = hmacOf(
    `${KEYS.secretKey}${hook.iyziEventType}${hook.paymentId}${hook.paymentConversationId}${hook.status}`,
  );
  return {
    headers: { 'x-iyz-signature-v3': signature },
    body: JSON.stringify(hook),
  };
}
