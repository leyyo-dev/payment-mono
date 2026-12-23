import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import {
  PayoutAuthenticationError,
  PayoutConflictError,
  PayoutInvalidError,
  PayoutNotFoundError,
  PayoutOutcomeUnknownError,
  PayoutProviderError,
  PayoutQuotaError,
  PayoutRecipientKindItems,
  PayoutRejectedError,
  PayoutSignatureError,
  PayoutStatusItems,
  PayoutTimeoutError,
  PayoutUnavailableError,
} from '@leyyo/payment-payout';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported error class has an en text (the leyyo `txt` rule).
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[payment-t461] every error class has a text and answers its status', () => {
    const errors = texts['leyyo.payout.error'] ?? {};
    const classes = [
      [PayoutAuthenticationError, undefined],
      [PayoutConflictError, 409],
      [PayoutInvalidError, 400],
      [PayoutNotFoundError, 404],
      [PayoutOutcomeUnknownError, 502],
      [PayoutProviderError, 502],
      [PayoutQuotaError, 429],
      [PayoutRejectedError, 422],
      [PayoutSignatureError, 401],
      [PayoutTimeoutError, 504],
      [PayoutUnavailableError, 503],
    ] as const;
    for (const [cls, status] of classes) {
      assert.equal(typeof errors[cls.name], 'string', cls.name);
      assert.equal(new cls().params['$status'], status, cls.name);
    }
    testMatch.same(Object.keys(errors).sort(), classes.map(([c]) => c.name).sort());
  });

  test('[payment-t462] every value of the literals has a text', () => {
    for (const [fqn, items] of [
      ['leyyo.payout.PayoutStatus', PayoutStatusItems],
      ['leyyo.payout.PayoutRecipientKind', PayoutRecipientKindItems],
    ] as const) {
      assert.ok(texts[fqn] !== undefined, fqn);
      testMatch.same(Object.keys(texts[fqn]).sort(), [...items].sort());
    }
  });
});
