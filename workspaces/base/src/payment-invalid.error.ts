import { ErrorDef, BadRequestError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The request itself is wrong, found before anything is sent (400): an amount that is no positive
 * integer of minor units, an unknown currency, items that do not add up to the amount, an address
 * that is no http(s) URL, a payment id that cannot be one. `field` names the part: `amount`,
 * `currency`, `reference`, `description`, `customer`, `items`, `return-url`, `cancel-url`,
 * `metadata`, `capture`, `payment-method`, `payment-id`, `idempotency-key`, `locale`, `expires-at`,
 * `reason`, `notification`. A driver also refuses so what its provider cannot take.
 */
@ErrorDef(FQN, {
  message: 'Payment request for {{connection}} is invalid ({{field}})',
})
export class PaymentInvalidError extends BadRequestError {}
