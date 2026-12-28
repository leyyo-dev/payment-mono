import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { PAYOUT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The provider's API cannot be reached: a refused or dropped connection, a DNS failure, a
 * connection that is closed. The only class that marks an optional connection down (503).
 */
@ErrorDef(FQN, {
  message: 'Payout connection {{connection}} is unavailable ({{op}})',
  internalParams: PAYOUT_INTERNAL_PARAMS,
})
export class PayoutUnavailableError extends ServiceUnavailableError {}
