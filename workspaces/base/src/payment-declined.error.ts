import { ErrorDef, PaymentRequiredError } from '@leyyo/core';

/**
 * The issuer or the provider declined the payment: insufficient funds, a blocked or expired card,
 * a failed 3-D Secure, a fraud rule (402). `reason` holds the provider's decline code when it gives
 * one. Asking the customer for another payment method may help; the same request fails again.
 */
@ErrorDef({
  message: 'Payment of {{connection}} was declined ({{op}})',
  fqn: 'leyyo.payment.PaymentDeclinedError',
})
export class PaymentDeclinedError extends PaymentRequiredError {}
