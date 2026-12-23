import { createHash, generateKeyPairSync, verify, constants } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import { SNS_CERTIFICATE } from './sns.ts';

/** A key pair made for the tests (never a real one). */
const PAIR = generateKeyPairSync('rsa', { modulusLength: 2048 });

/** The keys of the tests: a made-up public key id of the sandbox and a fresh private key. */
export const KEYS = {
  publicKeyId: 'SANDBOX-AHEGSJCM3L2S637RBGABLAFW',
  privateKey: PAIR.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  region: 'na' as const,
};

/** The public key of the pair, to check the signatures. */
export const PUBLIC_KEY = PAIR.publicKey;

/** A Checkout Session id the button made (made up). */
export const SESSION = 'bd504926-f659-4ad7-a1a9-9a747aaf5275';

/** The charge of the complete session (made up, in Amazon Pay's shape). */
export const CHARGE = 'S01-5105180-3221187-C056351';

/**
 * Whether the request's `Authorization` is a valid `AMZN-PAY-RSASSA-PSS-V2` signature, checked
 * here from the documented algorithm: the canonical request rebuilt from what was sent and the
 * RSASSA-PSS signature (SHA-256, salt 32) verified with the public key.
 */
export function isSigned(request: TestHttpRequest): boolean {
  const authorization = String(request.headers.authorization);
  const match =
    /^AMZN-PAY-RSASSA-PSS-V2 PublicKeyId=([^,]+), SignedHeaders=([^,]+), Signature=(.+)$/.exec(
      authorization,
    );
  if (match?.[1] !== KEYS.publicKeyId) {
    return false;
  }
  const names = String(match[2]).split(';');
  const canonical = [
    request.method,
    request.path,
    '',
    ...names.map((n) => `${n}:${String(request.headers[n])}`),
    '',
    names.join(';'),
    createHash('sha256').update(request.text).digest('hex'),
  ].join('\n');
  const toSign = `AMZN-PAY-RSASSA-PSS-V2\n${createHash('sha256').update(canonical).digest('hex')}`;
  return verify(
    'sha256',
    Buffer.from(toSign),
    { key: PUBLIC_KEY, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
    Buffer.from(String(match[3]), 'base64'),
  );
}

/** A Checkout Session as Amazon Pay answers it. */
export function sessionOf(
  state = 'Open',
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    body: {
      checkoutSessionId: SESSION,
      webCheckoutDetails: {
        checkoutResultReturnUrl: 'https://velo.example/return',
        amazonPayRedirectUrl:
          state === 'Open' ? `https://pay.amazon.com/redirect/checkoutId-${SESSION}` : null,
      },
      paymentDetails: {
        paymentIntent: 'AuthorizeWithCapture',
        chargeAmount: { amount: '10.50', currencyCode: 'USD' },
      },
      merchantMetadata: { merchantReferenceId: 'R-1001' },
      statusDetails: { state, reasonCode: null },
      chargeId: state === 'Completed' ? CHARGE : null,
      ...extra,
    },
  };
}

/** A Charge as Amazon Pay answers it. */
export function chargeOf(
  state = 'Captured',
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    body: {
      chargeId: CHARGE,
      chargeAmount: { amount: '10.50', currencyCode: 'USD' },
      captureAmount: { amount: state === 'Captured' ? '10.50' : '0.00', currencyCode: 'USD' },
      refundedAmount: { amount: '0.00', currencyCode: 'USD' },
      statusDetails: { state, reasonCode: null },
      ...extra,
    },
  };
}

/** A dispute the fake knows (made up). */
export const DISPUTE = 'P01-1111111-1111111-B123456';

/** A Dispute as Amazon Pay answers it (`GET /v2/disputes/{id}`). */
export function disputeOf(
  state = 'ActionRequired',
  details: Readonly<Record<string, unknown>> = { reasonCode: 'MerchantResponseRequired' },
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    body: {
      disputeId: DISPUTE,
      chargeId: CHARGE,
      disputeType: 'Chargeback',
      disputeAmount: { amount: '10.50', currencyCode: 'USD' },
      filingReason: 'ProductNotReceived',
      statusDetails: { state, resolution: null, ...details },
      merchantResponseDeadline: '20261231T180000Z',
      resolutionAuthority: 'AmazonPay',
      creationTimestamp: '20261215T152031Z',
      releaseEnvironment: 'Sandbox',
      ...extra,
    },
  };
}

/** Where the dispute of the fake stands after an answer; as filed before. */
let answered: TestHttpReply | undefined;

/** The Dispute API of the fake: a read, an accept (`PATCH`) and a contest. */
function disputeAnswerOf(method: string, path: string): TestHttpReply {
  if (method === 'PATCH') {
    answered = disputeOf('Resolved', {
      reasonCode: 'MerchantAcceptedDispute',
      resolution: 'BuyerWon',
    });
  } else if (path.endsWith('/contest')) {
    answered = disputeOf('UnderReview', { reasonCode: null });
  }
  return answered ?? disputeOf();
}

/** Amazon Pay's error answer: `{ reasonCode, message }`. */
export function errorOf(status: number, reasonCode: string): TestHttpReply {
  return { status, body: { reasonCode, message: 'fake' } };
}

/** How the fake answers every request: by the method and the path (`/v2/...`). */
export function answerOf(request: TestHttpRequest): TestHttpReply {
  // Amazon SNS: its certificate and a subscription's confirmation, without a signature.
  if (request.path === '/SimpleNotificationService-velo.pem') {
    return { headers: { 'content-type': 'text/plain' }, body: SNS_CERTIFICATE };
  }
  if (request.path === '/' && request.method === 'GET') {
    return {
      headers: { 'content-type': 'text/xml' },
      body: '<ConfirmSubscriptionResponse><ConfirmSubscriptionResult><SubscriptionArn>arn:aws:sns:us-east-1:123456789012:velo-ipn:1</SubscriptionArn></ConfirmSubscriptionResult></ConfirmSubscriptionResponse>',
    };
  }
  if (!isSigned(request)) {
    return errorOf(403, 'InvalidRequestSignature');
  }
  const { method } = request;
  const path = request.path.replace(/^\/v2\//, '');
  const body = (request.body ?? {}) as Readonly<Record<string, unknown>>;
  if (path.startsWith('checkoutSessions/')) {
    if (method === 'PATCH') {
      const details = body['paymentDetails'] as Readonly<Record<string, unknown>> | undefined;
      return sessionOf('Open', {
        paymentDetails: details,
        merchantMetadata: body['merchantMetadata'],
      });
    }
    if (path.endsWith('/complete')) {
      return sessionOf('Completed');
    }
    return sessionOf('Completed');
  }
  if (path.startsWith('disputes/')) {
    return disputeAnswerOf(method, path);
  }
  if (path.startsWith('charges/')) {
    if (path.endsWith('/capture')) {
      return chargeOf('Captured', { captureAmount: body['captureAmount'] });
    }
    if (path.endsWith('/cancel')) {
      return chargeOf('Canceled', {
        statusDetails: { state: 'Canceled', reasonCode: 'MerchantCanceled' },
      });
    }
    return chargeOf('Captured');
  }
  if (path.startsWith('refunds/')) {
    return {
      body: {
        refundId: path.slice('refunds/'.length),
        chargeId: CHARGE,
        refundAmount: { amount: '3.00', currencyCode: 'USD' },
        statusDetails: { state: 'Refunded', reasonCode: null },
      },
    };
  }
  if (path === 'refunds') {
    return {
      status: 201,
      body: {
        refundId: 'S01-5105180-3221187-R022311',
        chargeId: body['chargeId'],
        refundAmount: body['refundAmount'],
        statusDetails: { state: 'RefundInitiated', reasonCode: null },
      },
    };
  }
  return errorOf(404, 'ResourceNotFound');
}
