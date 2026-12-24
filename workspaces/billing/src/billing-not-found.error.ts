import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The provider knows no such subscription, customer, price or coupon (404): an id of another account
 * or mode (test or live), or one that never existed.
 */
@ErrorDef(FQN, {
  message: 'Billing connection {{connection}} has no such record ({{op}})',
})
export class BillingNotFoundError extends NotFoundError {}
