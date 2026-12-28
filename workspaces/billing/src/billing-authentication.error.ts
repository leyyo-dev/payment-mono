import { ErrorDef, BaseError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BILLING_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The provider refused the credentials: a wrong or revoked key, a key of the other mode (live for
 * test), a key without the right to the operation. A problem of the setup (500), not of the
 * connection, so it never marks the connection down.
 */
@ErrorDef(FQN, {
  message: 'Billing connection {{connection}} was refused its credentials ({{op}})',
  internalParams: BILLING_INTERNAL_PARAMS,
})
export class BillingAuthenticationError extends BaseError {}
