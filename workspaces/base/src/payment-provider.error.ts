import { ErrorDef, BadGatewayError } from '@leyyo/core';

/**
 * Any other failure of the provider or of the driver's library (502): a 5xx, an answer the driver
 * cannot read.
 */
@ErrorDef({
  message: 'Payment connection {{connection}} failed ({{op}})',
  fqn: 'leyyo.payment.PaymentProviderError',
})
export class PaymentProviderError extends BadGatewayError {}
