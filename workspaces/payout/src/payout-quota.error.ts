import { ErrorDef, TooManyRequestsError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The provider refused the call for a rate limit or a lock held by another call on the same
 * object (429). The connection stays up; trying again later is safe, with the same idempotency
 * key.
 */
@ErrorDef(FQN, {
  message: 'Payout connection {{connection}} reached a limit of the provider ({{op}})',
})
export class PayoutQuotaError extends TooManyRequestsError {}
