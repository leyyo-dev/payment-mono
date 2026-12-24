import { ErrorDef, BadRequestError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The request itself is wrong, found before anything is sent (400). `field` names the part:
 * `customer-id`, `subscription-id`, `items`, `price-id`, `plan`, `quantity`, `reference`,
 * `trial-days`, `coupon`, `payment-method`, `return-url`, `cancel-url`, `proration`, `at`, `limit`,
 * `idempotency-key`, `notification`. A driver also refuses so what its provider cannot take (a page
 * to come back to, an interval above its longest).
 */
@ErrorDef(FQN, {
  message: 'Billing request for {{connection}} is invalid ({{field}})',
})
export class BillingInvalidError extends BadRequestError {}
