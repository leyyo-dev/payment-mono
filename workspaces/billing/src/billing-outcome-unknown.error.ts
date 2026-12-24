import { ErrorDef, BadGatewayError } from '@leyyo/core';
import { FQN } from './namespace.ts';
import { BILLING_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A change was sent and its outcome is not known, 502: the connection broke after the request was
 * sent and before its answer came (a socket reset or closed, a broken pipe), or the provider
 * answered 500, 502 or 503. The provider may or may not have done the work, so never try again
 * blindly: a second `subscribe` with a new key makes a second subscription. With an
 * `idempotencyKey` param, repeat the call with that key; without one read first (`list`, `get`). Only
 * for operations that change something; a read that fails so is `BillingUnavailableError` (or
 * `BillingProviderError` for a 500). The connection stays up.
 */
@ErrorDef(FQN, {
  message: 'The outcome of {{op}} on billing connection {{connection}} is not known',
  internalParams: BILLING_INTERNAL_PARAMS,
})
export class BillingOutcomeUnknownError extends BadGatewayError {}
