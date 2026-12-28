import { ErrorDef, BadGatewayError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BILLING_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * Any other failure of the provider or of the driver's library (502): a 5xx or an answer the
 * driver cannot read, of a call that changes nothing.
 */
@ErrorDef(FQN, {
  message: 'Billing connection {{connection}} failed ({{op}})',
  internalParams: BILLING_INTERNAL_PARAMS,
})
export class BillingProviderError extends BadGatewayError {}
