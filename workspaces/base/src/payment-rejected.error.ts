import { ErrorDef, UnprocessableContentError } from '@leyyo/core';

/**
 * The provider refused the request for the state of the payment or its own rules: a capture of a
 * payment that is not authorized, a refund above what is left, a currency or a method the account
 * does not take (422). Sending it again as it is fails again.
 */
@ErrorDef({
  message: 'Payment connection {{connection}} was refused the request by the provider ({{op}})',
  fqn: 'leyyo.payment.PaymentRejectedError',
})
export class PaymentRejectedError extends UnprocessableContentError {}
