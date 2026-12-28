import { ErrorDef, BadRequestError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { PAYOUT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The request itself is wrong, found before anything is sent (400): an amount that is no positive
 * integer of minor units, an unknown currency, a recipient without what its kind needs, a payout
 * id that cannot be one. `field` names the part: `amount`, `currency`, `recipient`, `reference`,
 * `note`, `payout-id`, `idempotency-key`, `notification`. A driver also refuses so what its
 * provider cannot take (a kind of recipient, a currency, a note it cannot print).
 */
@ErrorDef(FQN, {
  message: 'Payout connection {{connection}} was given an invalid request ({{field}})',
  internalParams: PAYOUT_INTERNAL_PARAMS,
})
export class PayoutInvalidError extends BadRequestError {}
