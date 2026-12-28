import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { PAYOUT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The provider refused the request for its own rules or the state of the account: a balance that
 * does not cover the payout, a recipient or a currency the account may not pay, a limit of the
 * account (422). `reason` is the provider's code. Sending it again as it is fails again.
 */
@ErrorDef(FQN, {
  message: 'Payout connection {{connection}} was refused the request by the provider ({{op}})',
  internalParams: PAYOUT_INTERNAL_PARAMS,
})
export class PayoutRejectedError extends UnprocessableContentError {}
