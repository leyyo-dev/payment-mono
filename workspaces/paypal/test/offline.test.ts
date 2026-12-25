import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { MemoryHttpClientProvider } from '@leyyo/http/testing';
import { PaymentProviderError, PaymentSignatureError, payments } from '@leyyo/payment';
import { PaymentPaypal } from '@leyyo/payment-paypal';
import { CAPTURED, KEYS } from './paypal-api.ts';

// A chain made for these tests: a root of their own and a leaf named like PayPal's certificates.
const read = (name: string): string =>
  readFileSync(new URL(`./certs/${name}`, import.meta.url), 'utf8');
const ROOT = read('root.pem');
const LEAF = read('leaf.pem');
const LEAF_KEY = read('leaf.key');
const OTHER = read('other.pem');
const OTHER_KEY = read('other.key');
const CERT_URL = 'https://api-m.sandbox.paypal.com/v1/notifications/certs/CERT-velo';

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
});

/** A PayPal connection that checks offline, its API and certificates answered in memory. */
async function offline(certificate: string): Promise<PaymentPaypal> {
  MemoryHttpClientProvider.create()
    .client({ timeoutMs: 1000 })
    .handle((request) => {
      const body = request.url.endsWith('/v1/oauth2/token')
        ? JSON.stringify({ access_token: 'A21-velo', token_type: 'Bearer', expires_in: 32400 })
        : certificate;
      const isToken = request.url.endsWith('/v1/oauth2/token');
      return {
        status: 200,
        headers: { 'content-type': isToken ? 'application/json' : 'text/plain' },
        body: new TextEncoder().encode(body),
      };
    })
    .attach();
  const payment = PaymentPaypal.configure({
    ...KEYS,
    baseUrl: 'https://api-m.sandbox.paypal.com',
    shouldVerifyOffline: true,
  }).attach();
  payment.$testTrust(ROOT);
  await payment.connect();
  return payment;
}

/** A notification signed with a key, at a time. */
function signed(key: string, at = new Date(), url = CERT_URL) {
  const body = JSON.stringify(CAPTURED);
  const id = '69cd13f0-d67a-11e5-baa3-778b53f4ae55';
  const time = at.toISOString();
  const message = `${id}|${time}|${KEYS.webhookId}|${String(crc32(Buffer.from(body)))}`;
  const signature = createSign('sha256').update(message).sign(key, 'base64');
  return {
    headers: {
      'PAYPAL-AUTH-ALGO': 'SHA256withRSA',
      'PAYPAL-CERT-URL': url,
      'PAYPAL-TRANSMISSION-ID': id,
      'PAYPAL-TRANSMISSION-SIG': signature,
      'PAYPAL-TRANSMISSION-TIME': time,
    },
    body,
  };
}

describe('offline verification', () => {
  test('[payment-t302] a notification signed under a chained PayPal certificate passes without the API', async () => {
    const payment = await offline(`${LEAF}${ROOT}`);
    const [event] = await payment.verify(signed(LEAF_KEY));
    assert.equal(event?.type, 'PAYMENT.CAPTURE.COMPLETED');
  });

  test('[payment-t303] a changed body, an old time, another host or an unchained certificate is refused', async () => {
    const payment = await offline(`${LEAF}${ROOT}`);
    const good = signed(LEAF_KEY);
    const refused = [
      { ...good, body: good.body.replace('COMPLETED', 'DENIED') },
      signed(LEAF_KEY, new Date(Date.now() - 3_600_000)),
      signed(LEAF_KEY, new Date(), 'https://evil.example/v1/notifications/certs/CERT-velo'),
    ];
    for (const notification of refused) {
      assert.ok(
        (await testTool.rejectionOf(payment.verify(notification))) instanceof PaymentSignatureError,
      );
    }
    payments.$testReset();
    provider.$testClear('http-client');
    const unchained = await offline(OTHER);
    assert.ok(
      (await testTool.rejectionOf(unchained.verify(signed(OTHER_KEY)))) instanceof
        PaymentSignatureError,
    );
  });
});

/** A connection whose certificates are answered by `answer`, and the certificate requests it made. */
async function counted(
  answer: () => { status: number; body: string },
): Promise<{ payment: PaymentPaypal; asked: string[] }> {
  const asked: string[] = [];
  MemoryHttpClientProvider.create()
    .client({ timeoutMs: 1000 })
    .handle((request) => {
      asked.push(request.url);
      const { status, body } = answer();
      return {
        status,
        headers: { 'content-type': 'text/plain' },
        body: new TextEncoder().encode(body),
      };
    })
    .attach();
  const payment = PaymentPaypal.create()
    .configure({
      ...KEYS,
      baseUrl: 'https://api-m.sandbox.paypal.com',
      shouldVerifyOffline: true,
    })
    .optional()
    .attach();
  payment.$testTrust(ROOT);
  await payment.connect();
  return { payment, asked };
}

describe('certificates of forged notifications', () => {
  test('[payment-t552] a certificate is asked for once: concurrent, failed, with a query, and 20 a minute of ever-new names', async () => {
    let reply = { status: 200, body: `${LEAF}${ROOT}` };
    const { payment, asked } = await counted(() => reply);
    await Promise.all(Array.from({ length: 5 }, () => payment.verify(signed(LEAF_KEY))));
    assert.equal(asked.length, 1);
    await testTool.rejectionOf(payment.verify(signed(OTHER_KEY, new Date(), `${CERT_URL}?n=1`)));
    assert.equal(asked.length, 1);

    // PayPal not reached: a 5xx that says nothing of the connection, and is not asked again at once.
    reply = { status: 503, body: '' };
    for (let round = 0; round < 3; round++) {
      const e = await testTool.rejectionOf(
        payment.verify(signed(OTHER_KEY, new Date(), `${CERT_URL}-down`)),
      );
      assert.ok(e instanceof PaymentProviderError, String(e));
      assert.equal(e.params['reason'], 'certificate-fetch');
    }
    assert.equal(asked.length, 2);
    // No such certificate.
    reply = { status: 404, body: '' };
    for (let round = 0; round < 3; round++) {
      const e = await testTool.rejectionOf(
        payment.verify(signed(OTHER_KEY, new Date(), `${CERT_URL}-none`)),
      );
      assert.ok(e instanceof PaymentSignatureError, String(e));
      assert.equal(e.params['reason'], 'certificate');
    }
    assert.equal(asked.length, 3);

    for (let index = 0; index < 60; index++) {
      await testTool.rejectionOf(
        payment.verify(signed(OTHER_KEY, new Date(), `${CERT_URL}-${String(index)}`)),
      );
    }
    assert.equal(asked.length, 20);
    // The kept certificate still serves.
    assert.equal((await payment.verify(signed(LEAF_KEY))).length, 1);
  });
});
