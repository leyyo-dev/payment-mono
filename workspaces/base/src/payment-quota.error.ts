import { ErrorDef, TooManyRequestsError } from '@leyyo/core';

/**
 * The provider refused the call for a rate limit or a lock held by another call on the same
 * object (429). The connection stays up; trying again later with the same idempotency key is
 * safe.
 */
@ErrorDef({
  message: 'Payment connection {{connection}} reached a limit of the provider ({{op}})',
  fqn: 'leyyo.payment.PaymentQuotaError',
})
export class PaymentQuotaError extends TooManyRequestsError {}
