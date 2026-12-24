import { ErrorDef, UnauthorizedError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * A notification (a webhook) could not be verified: no signature, a signature that does not match the
 * body, a timestamp outside the tolerance, a notification the provider does not confirm (401). Never
 * act on it; answer the sender with an error status.
 */
@ErrorDef(FQN, {
  message: 'Notification for {{connection}} could not be verified ({{op}})',
})
export class BillingSignatureError extends UnauthorizedError {}
