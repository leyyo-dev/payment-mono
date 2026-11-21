import { createHmac } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentCustomer, PaymentNotification } from '@leyyo/payment';

/** The store of the tests: made up. */
export const KEYS = {
  merchantId: '100001',
  merchantKey: 'velo-key',
  merchantSalt: 'velo-salt',
};

/**
 * The customer PayTR requires: a `.example` address, a fictional number (555-01xx) and an IP
 * address of the documentation range (RFC 5737).
 */
export const CUSTOMER: PaymentCustomer = {
  email: 'rider@velo.example',
  name: 'Deniz Rider',
  phone: '+12025550100',
  ip: '203.0.113.10',
  address: { line: '1 Example Street', city: 'Istanbul', country: 'TR' },
};

/** The form of a request of the fake. */
export function formOf(request: TestHttpRequest): Readonly<Record<string, string>> {
  return Object.fromEntries(new URLSearchParams(request.text));
}

/** The base64 HMAC-SHA256 of the parts and the salt, keyed with the key, as PayTR hashes. */
export function tokenOf(...parts: readonly string[]): string {
  return createHmac('sha256', KEYS.merchantKey)
    .update(`${parts.join('')}${KEYS.merchantSalt}`)
    .digest('base64');
}

/** The answer of the status query of a payment of 10.50 TL, with refunds. */
export function statusOf(returns: readonly string[] = []): TestHttpReply {
  return {
    body: {
      status: 'success',
      payment_amount: '10,5',
      payment_total: '10.50',
      currency: 'TL',
      returns: returns.map((r) => ({ return_amount: r, return_date: '2026-11-21 10:00:00' })),
    },
  };
}

/** PayTR's error answer of the status query or the refund API. */
export function errorOf(errNo: string): TestHttpReply {
  return { body: { status: 'error', err_no: errNo, err_msg: 'fake' } };
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const form = formOf(request);
  switch (request.path) {
    case '/odeme/api/get-token':
      return { body: { status: 'success', token: `token${String(count)}` } };
    case '/odeme/iade':
      return {
        body: {
          status: 'success',
          is_test: 1,
          merchant_oid: form['merchant_oid'],
          return_amount: form['return_amount'],
          reference_no: form['reference_no'],
        },
      };
    case '/odeme/durum-sorgu':
      return statusOf();
    default:
      return { status: 404, body: 'not found' };
  }
}

/** A callback form as PayTR posts it, hashed with the store's key and salt. */
export function notificationOf(
  oid = 'R1001',
  status = 'success',
  total = '1050',
  key = KEYS.merchantKey,
): PaymentNotification {
  const hash = createHmac('sha256', key)
    .update(`${oid}${KEYS.merchantSalt}${status}${total}`)
    .digest('base64');
  const body = new URLSearchParams({
    merchant_oid: oid,
    status,
    total_amount: total,
    hash,
    payment_type: 'card',
    currency: 'TL',
    payment_amount: '1050',
    test_mode: '1',
  }).toString();
  return { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body };
}
