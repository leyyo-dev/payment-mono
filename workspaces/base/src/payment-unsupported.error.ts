import { ErrorDef, NotImplementedError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { PAYMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The driver of the connection cannot do the operation (501): its provider has no API for it
 * (`get` of Adyen's Checkout API, a partial capture of a provider that captures in full). Checked
 * with `features` before any call; `supports(feature)` tells it beforehand.
 */
@ErrorDef(FQN, {
  message: 'Payment connection {{connection}} cannot do {{op}}',
  internalParams: PAYMENT_INTERNAL_PARAMS,
})
export class PaymentUnsupportedError extends NotImplementedError {}
