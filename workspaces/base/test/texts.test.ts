import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import {
  PaymentActionKindItems,
  PaymentAuthenticationError,
  PaymentCaptureModeItems,
  PaymentConflictError,
  PaymentCurrencyMismatchError,
  PaymentDeclinedError,
  PaymentDisputeActionItems,
  PaymentDisputeStatusItems,
  PaymentFeatureItems,
  PaymentInvalidError,
  PaymentNotFoundError,
  PaymentOutcomeUnknownError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentRefundStatusItems,
  PaymentRejectedError,
  PaymentSignatureError,
  PaymentStatusItems,
  PaymentTimeoutError,
  PaymentUnavailableError,
  PaymentUnsupportedError,
} from '@leyyo/payment';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported error class has an en text (the leyyo `txt` rule).
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[payment-t104] every error class has a text', () => {
    const errors = texts['leyyo.payment.error'] ?? {};
    const classes = [
      PaymentAuthenticationError,
      PaymentConflictError,
      PaymentCurrencyMismatchError,
      PaymentDeclinedError,
      PaymentInvalidError,
      PaymentNotFoundError,
      PaymentOutcomeUnknownError,
      PaymentProviderError,
      PaymentQuotaError,
      PaymentRejectedError,
      PaymentSignatureError,
      PaymentTimeoutError,
      PaymentUnavailableError,
      PaymentUnsupportedError,
    ];
    for (const cls of classes) {
      assert.equal(typeof errors[cls.name], 'string', cls.name);
    }
    testMatch.same(Object.keys(errors).sort(), classes.map((c) => c.name).sort());
  });

  test('[payment-t105] each class answers its status', () => {
    const statuses: [number | undefined, { params: Record<string, unknown> }][] = [
      [503, new PaymentUnavailableError()],
      [undefined, new PaymentAuthenticationError()],
      [429, new PaymentQuotaError()],
      [504, new PaymentTimeoutError()],
      [400, new PaymentInvalidError()],
      [402, new PaymentDeclinedError()],
      [422, new PaymentRejectedError()],
      [409, new PaymentConflictError()],
      [422, new PaymentCurrencyMismatchError()],
      [502, new PaymentOutcomeUnknownError()],
      [404, new PaymentNotFoundError()],
      [401, new PaymentSignatureError()],
      [501, new PaymentUnsupportedError()],
      [502, new PaymentProviderError()],
    ];
    for (const [status, e] of statuses) {
      assert.equal(e.params['$status'], status);
    }
  });

  test('[payment-t106] every value of the literals has a text', () => {
    for (const [fqn, items] of [
      ['leyyo.payment.PaymentStatus', PaymentStatusItems],
      ['leyyo.payment.PaymentRefundStatus', PaymentRefundStatusItems],
      ['leyyo.payment.PaymentFeature', PaymentFeatureItems],
      ['leyyo.payment.PaymentCaptureMode', PaymentCaptureModeItems],
      ['leyyo.payment.PaymentActionKind', PaymentActionKindItems],
      ['leyyo.payment.PaymentDisputeStatus', PaymentDisputeStatusItems],
      ['leyyo.payment.PaymentDisputeAction', PaymentDisputeActionItems],
    ] as const) {
      assert.ok(texts[fqn] !== undefined, fqn);
      testMatch.same(Object.keys(texts[fqn]).sort(), [...items].sort());
    }
  });
});
