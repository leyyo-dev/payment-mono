import { ErrorDef, BadGatewayError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * Any other failure of the provider or of the driver's library (502): a 5xx, an answer the driver
 * cannot read.
 */
@ErrorDef(FQN, {
  message: 'Payout connection {{connection}} failed ({{op}})',
})
export class PayoutProviderError extends BadGatewayError {}
