import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { PAYOUT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The provider did not answer in time (`callTimeoutMs`), 504. A payout may still have been
 * made: read it with `get` when its id is known, or call
 * `create` again with the key of its `idempotencyKey` param, never with a new one: a
 * new key pays the recipient twice. The connection stays up.
 */
@ErrorDef(FQN, {
  message: 'Payout connection {{connection}} did not answer in time ({{op}})',
  internalParams: PAYOUT_INTERNAL_PARAMS,
})
export class PayoutTimeoutError extends GatewayTimeoutError {}
