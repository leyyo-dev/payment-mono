import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import { paymentCurrencyTool } from '@leyyo/payment';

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
