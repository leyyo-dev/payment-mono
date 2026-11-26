import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The provider's API cannot be reached: a refused or dropped connection, a DNS failure, a
 * connection that is closed. The only class that marks an optional connection down (503).
 */
@ErrorDef(FQN, {
  message: 'Payment connection {{connection}} is unavailable ({{op}})',
})
export class PaymentUnavailableError extends ServiceUnavailableError {}
