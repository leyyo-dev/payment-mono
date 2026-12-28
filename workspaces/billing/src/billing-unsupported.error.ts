import { ErrorDef, NotImplementedError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BILLING_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The driver of the connection cannot do the operation, or a part of its request (501): its provider
 * has no API for it (`subscribe` of Paddle, a coupon of Mollie). `op` is the feature it lacks,
 * `operation` the operation that asked for it. Checked with `features` before any call;
 * `supports(feature)` tells it beforehand.
 */
@ErrorDef(FQN, {
  message: 'Billing connection {{connection}} cannot do {{op}}',
  internalParams: BILLING_INTERNAL_PARAMS,
})
export class BillingUnsupportedError extends NotImplementedError {}
