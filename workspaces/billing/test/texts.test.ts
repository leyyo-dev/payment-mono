import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import {
  BillingAuthenticationError,
  BillingConflictError,
  BillingDeclinedError,
  BillingEventKindItems,
  BillingFeatureItems,
  BillingIntervalUnitItems,
  BillingInvalidError,
  BillingInvoiceStatusItems,
  BillingMomentItems,
  BillingNotFoundError,
  BillingOutcomeUnknownError,
  BillingProrationItems,
  BillingProviderError,
  BillingQuotaError,
  BillingRejectedError,
  BillingSignatureError,
  BillingStatusItems,
  BillingTimeoutError,
  BillingUnavailableError,
  BillingUnsupportedError,
} from '@leyyo/billing';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported error class has an en text (the leyyo `txt` rule).
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[payment-t514] every error class has a text and answers its status; every value of the literals has a text', () => {
    const errors = texts['leyyo.billing.error'] ?? {};
    const classes = [
      [BillingAuthenticationError, undefined],
      [BillingConflictError, 409],
      [BillingDeclinedError, 402],
      [BillingInvalidError, 400],
      [BillingNotFoundError, 404],
      [BillingOutcomeUnknownError, 502],
      [BillingProviderError, 502],
      [BillingQuotaError, 429],
      [BillingRejectedError, 422],
      [BillingSignatureError, 401],
      [BillingTimeoutError, 504],
      [BillingUnavailableError, 503],
      [BillingUnsupportedError, 501],
    ] as const;
    for (const [cls, status] of classes) {
      assert.equal(typeof errors[cls.name], 'string', cls.name);
      assert.equal(new cls().params['$status'], status, cls.name);
    }
    testMatch.same(Object.keys(errors).sort(), classes.map(([c]) => c.name).sort());
    for (const [fqn, items] of [
      ['leyyo.billing.BillingStatus', BillingStatusItems],
      ['leyyo.billing.BillingInvoiceStatus', BillingInvoiceStatusItems],
      ['leyyo.billing.BillingEventKind', BillingEventKindItems],
      ['leyyo.billing.BillingFeature', BillingFeatureItems],
      ['leyyo.billing.BillingProration', BillingProrationItems],
      ['leyyo.billing.BillingMoment', BillingMomentItems],
      ['leyyo.billing.BillingIntervalUnit', BillingIntervalUnitItems],
    ] as const) {
      assert.ok(texts[fqn] !== undefined, fqn);
      testMatch.same(Object.keys(texts[fqn]).sort(), [...items].sort());
    }
  });
});
