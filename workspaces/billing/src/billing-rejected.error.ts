import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BILLING_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The provider refused the request for its own rules or the state of the subscription: a change of a
 * canceled one, a pause in a trial, a price of another currency, a customer without a payment method
 * (422). `reason` is the provider's code. Sending it again as it is fails again.
 */
@ErrorDef(FQN, {
  message: 'Billing connection {{connection}} was refused the request by the provider ({{op}})',
  internalParams: BILLING_INTERNAL_PARAMS,
})
export class BillingRejectedError extends UnprocessableContentError {}
