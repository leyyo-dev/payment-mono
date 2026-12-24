import { ErrorDef, BadGatewayError } from '@leyyo/core';
import { FQN } from './namespace.ts';
import { PAYOUT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A change was sent and its outcome is not known, 502: the connection broke after the request was
 * sent and before its answer came (a socket reset or closed, a broken pipe), or the provider
 * answered 500, 502 or 503 (it failed on its side, or a gateway in front of it did). The provider
 * may or may not have done the work, so never try again blindly with a new key: reconcile first.
 * Read the payout with `get` when its id is known; repeating `create` with the key of its
 * `idempotencyKey` param is safe, never with a new one: a new key pays the recipient twice. Only for operations that change something; a read that fails so is
 * `PayoutUnavailableError` (or `PayoutProviderError` for a 500). The connection stays up.
 */
@ErrorDef(FQN, {
  message: 'The outcome of {{op}} on payout connection {{connection}} is not known',
  internalParams: PAYOUT_INTERNAL_PARAMS,
})
export class PayoutOutcomeUnknownError extends BadGatewayError {}
