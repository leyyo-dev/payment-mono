import { ErrorDef, PaymentRequiredError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BILLING_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The payment the operation needed was declined: the first payment of a subscription, the difference
 * of a change, the payment of a resume (402). `reason` holds the provider's code when it gives one.
 * Ask the customer for another payment method; the same request fails again.
 */
@ErrorDef(FQN, {
  message: 'Billing connection {{connection}} had a payment declined ({{op}})',
  internalParams: BILLING_INTERNAL_PARAMS,
})
export class BillingDeclinedError extends PaymentRequiredError {}
