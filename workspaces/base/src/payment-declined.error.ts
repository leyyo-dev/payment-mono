import { ErrorDef, PaymentRequiredError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { PAYMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The issuer or the provider declined the payment: insufficient funds, a blocked or expired card,
 * a failed 3-D Secure, a fraud rule (402). `reason` holds the provider's decline code when it gives
 * one. Asking the customer for another payment method may help; the same request fails again.
 */
@ErrorDef(FQN, {
  message: 'Payment connection {{connection}} had the payment declined ({{op}})',
  internalParams: PAYMENT_INTERNAL_PARAMS,
})
export class PaymentDeclinedError extends PaymentRequiredError {}
