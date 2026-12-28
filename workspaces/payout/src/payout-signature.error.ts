import { ErrorDef, UnauthorizedError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { PAYOUT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A notification (a webhook) could not be verified: no signature, a signature that does not match
 * the body, a timestamp outside the tolerance, a notification the provider does not confirm (401).
 * Never act on it; answer the sender with an error status.
 */
@ErrorDef(FQN, {
  message: 'Payout connection {{connection}} could not verify the notification ({{op}})',
  internalParams: PAYOUT_INTERNAL_PARAMS,
})
export class PayoutSignatureError extends UnauthorizedError {}
