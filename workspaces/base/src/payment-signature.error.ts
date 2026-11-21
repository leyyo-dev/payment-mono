import { ErrorDef, UnauthorizedError } from '@leyyo/core';

/**
 * A notification (a webhook) could not be verified: no signature, a signature that does not match
 * the body, a timestamp outside the tolerance, a notification the provider does not confirm (401).
 * Never act on it; answer the sender with an error status.
 */
@ErrorDef({
  message: 'Notification for {{connection}} could not be verified ({{op}})',
  fqn: 'leyyo.payment.PaymentSignatureError',
})
export class PaymentSignatureError extends UnauthorizedError {}
