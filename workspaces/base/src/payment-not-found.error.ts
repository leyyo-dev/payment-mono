import { ErrorDef, NotFoundError } from '@leyyo/core';

/**
 * The provider knows no payment, refund or checkout of the id (404): an id of another account or
 * mode (test or live), or one that never existed.
 */
@ErrorDef({
  message: 'Payment connection {{connection}} has no such payment ({{op}})',
  fqn: 'leyyo.payment.PaymentNotFoundError',
})
export class PaymentNotFoundError extends NotFoundError {}
