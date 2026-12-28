import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BILLING_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The provider did not answer in time (`callTimeoutMs`), 504. A change may still have been made:
 * repeat the call with the key of its `idempotencyKey` param, or read first (`list`, `get`) when it
 * has none. The connection stays up.
 */
@ErrorDef(FQN, {
  message: 'Billing connection {{connection}} did not answer in time ({{op}})',
  internalParams: BILLING_INTERNAL_PARAMS,
})
export class BillingTimeoutError extends GatewayTimeoutError {}
