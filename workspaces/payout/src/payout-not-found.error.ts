import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { PAYOUT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The provider knows no payout of the id (404): an id of another account or
 * mode (test or live), or one that never existed.
 */
@ErrorDef(FQN, {
  message: 'Payout connection {{connection}} has no such payout ({{op}})',
  internalParams: PAYOUT_INTERNAL_PARAMS,
})
export class PayoutNotFoundError extends NotFoundError {}
