import { ErrorDef, BadRequestError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The request itself is wrong, found before anything is sent (400): an amount that is no positive
 * integer of minor units, an unknown currency, a recipient without what its kind needs, a payout
 * id that cannot be one. `field` names the part: `amount`, `currency`, `recipient`, `reference`,
 * `note`, `payout-id`, `idempotency-key`, `notification`. A driver also refuses so what its
 * provider cannot take (a kind of recipient, a currency, a note it cannot print).
 */
@ErrorDef(FQN, {
  message: 'Payout request for {{connection}} is invalid ({{field}})',
})
export class PayoutInvalidError extends BadRequestError {}
