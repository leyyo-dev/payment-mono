import { ErrorDef, PaymentRequiredError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The payment the operation needed was declined: the first payment of a subscription, the difference
 * of a change, the payment of a resume (402). `reason` holds the provider's code when it gives one.
 * Ask the customer for another payment method; the same request fails again.
 */
@ErrorDef(FQN, {
  message: 'A payment of {{connection}} was declined ({{op}})',
})
export class BillingDeclinedError extends PaymentRequiredError {}
