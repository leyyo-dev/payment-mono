import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import { paymentCurrencyTool, paymentWebhookTool } from '@leyyo/payment';

describe('currencies', () => {
  test('[payment-t107] the exponents of ISO 4217', () => {
    for (const [code, exponent] of [
      ['EUR', 2],
      ['TRY', 2],
      ['JPY', 0],
      ['KRW', 0],
      ['KWD', 3],
      ['BHD', 3],
      ['CLF', 4],
      ['XCG', 2],
    ] as const) {
      assert.equal(paymentCurrencyTool.findExponent(code), exponent, code);
    }
    for (const code of ['XAU', 'XXX', 'eur', 'HRK', 'ABC']) {
      assert.equal(paymentCurrencyTool.isKnown(code), false, code);
    }
    assert.ok(paymentCurrencyTool.codes().length > 150);
  });

  test('[payment-t108] minor units to decimal text and back, without floating point', () => {
    for (const [value, currency, text] of [
      [1050, 'EUR', '10.50'],
      [5, 'EUR', '0.05'],
      [1000, 'JPY', '1000'],
      [1005, 'KWD', '1.005'],
      [9_007_199_254_740_991, 'USD', '90071992547409.91'],
    ] as const) {
      assert.equal(paymentCurrencyTool.toDecimal(value, currency), text);
      assert.equal(paymentCurrencyTool.toMinor(text, currency), value);
    }
    assert.equal(paymentCurrencyTool.toMinor('10.5', 'EUR'), 1050);
    assert.equal(paymentCurrencyTool.toMinor('10', 'EUR'), 1000);
    assert.equal(paymentCurrencyTool.toMinor('0.1', 'EUR'), 10);
    assert.equal(paymentCurrencyTool.toMinor('10.505', 'EUR'), undefined);
    assert.equal(paymentCurrencyTool.toMinor('-1', 'EUR'), undefined);
    assert.equal(paymentCurrencyTool.toMinor('1e3', 'EUR'), undefined);
    assert.equal(paymentCurrencyTool.toMinor('10', 'XQQ'), undefined);
    assert.equal(paymentCurrencyTool.toMinor('10.50', 'XQQ', 2), 1050);
    assert.equal(paymentCurrencyTool.toDecimal(1050, 'ISK', 2), '10.50');
    assert.equal(paymentCurrencyTool.rescale(5, 0, 2), 500);
    assert.equal(paymentCurrencyTool.rescale(500, 2, 0), 5);
    assert.equal(paymentCurrencyTool.rescale(505, 2, 0), undefined);
    assert.equal(paymentCurrencyTool.rescale(1230, 3, 2), 123);
    assert.equal(paymentCurrencyTool.rescale(2 ** 52, 0, 2), undefined);
    assert.equal(
      testTool.codeOf(() => paymentCurrencyTool.toDecimal(1.5, 'EUR')),
      'leyyo.payment.currency.not-minor',
    );
    assert.equal(
      testTool.codeOf(() => paymentCurrencyTool.toDecimal(1, 'XQQ')),
      'leyyo.payment.currency.unknown',
    );
  });
});

describe('webhook checks', () => {
  test('[payment-t109] HMAC of RFC 4231 test case 2 and a constant-time comparison', () => {
    const digest = paymentWebhookTool.hmac('sha256', 'Jefe', 'what do ya want for nothing?', 'hex');
    assert.equal(digest, '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
    assert.equal(paymentWebhookTool.isEqual(digest, digest), true);
    assert.equal(paymentWebhookTool.isEqual(digest, digest.slice(1)), false);
    assert.equal(paymentWebhookTool.isEqual(digest, undefined), false);
  });

  test('[payment-t110] a timestamp within the tolerance', () => {
    const now = 1_700_000_000_000;
    assert.equal(paymentWebhookTool.isFresh(1_700_000_000, 300_000, now), true);
    assert.equal(paymentWebhookTool.isFresh('1699999800', 300_000, now), true);
    assert.equal(paymentWebhookTool.isFresh(1_699_999_000, 300_000, now), false);
    assert.equal(paymentWebhookTool.isFresh('17e8', 300_000, now), false);
    assert.equal(paymentWebhookTool.isFresh(undefined, 300_000, now), false);
  });
});
