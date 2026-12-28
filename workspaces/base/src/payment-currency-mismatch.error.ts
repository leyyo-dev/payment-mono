import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { PAYMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The amount of a capture or a refund is in another currency than the payment it belongs to
 * (422), found by the base before the capture or the refund is sent: `currency` is the one asked,
 * `paymentCurrency` the payment's. Never sent on: a provider that takes the amount without its
 * currency would take it in the payment's currency (10.00 EUR asked, 1000 yen given back).
 */
@ErrorDef(FQN, {
  message:
    'Payment connection {{connection}} has the payment in {{paymentCurrency}}, not in {{currency}} ({{op}})',
  internalParams: PAYMENT_INTERNAL_PARAMS,
})
export class PaymentCurrencyMismatchError extends UnprocessableContentError {}
