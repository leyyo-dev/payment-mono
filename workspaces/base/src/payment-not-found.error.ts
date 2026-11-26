import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The provider knows no payment, refund or checkout of the id (404): an id of another account or
 * mode (test or live), or one that never existed.
 */
@ErrorDef(FQN, {
  message: 'Payment connection {{connection}} has no such payment ({{op}})',
})
export class PaymentNotFoundError extends NotFoundError {}
