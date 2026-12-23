import type { PaymentAmount } from '@leyyo/payment';
import type { PayoutStatus } from './payout-status.ts';

/**
 * A payout as the provider keeps it: money of the account sent to a third party (a vendor, a
 * seller, a customer owed a prize or a cashback). Only what the provider answered is set.
 */
export interface Payout {
  /** The provider's id of the payout; `get` takes it, a notification names it (`payoutId`). */
  readonly id: string;
  /** Where it stands. */
  readonly status: PayoutStatus;
  /** The provider's own word for where it stands (`UNCLAIMED`, `processing`). */
  readonly providerStatus: string;
  /** The amount sent, in minor units; missing while the provider has not told it. */
  readonly amount?: PaymentAmount | undefined;
  /** What the provider charges for the payout, once it tells. */
  readonly fee?: PaymentAmount | undefined;
  /** The application's own reference of the payout, when the provider keeps it. */
  readonly reference?: string | undefined;
  /** The provider's code of why it failed or came back; never a message or a value of a person. */
  readonly failure?: string | undefined;
}

/**
 * A notification of the provider, verified and mapped: what happened to which payout. Only the
 * fields the notification carries are set; read the payout with `get` for the rest.
 */
export interface PayoutEvent {
  /** The provider's id of the event, to drop one that comes twice. */
  readonly id?: string | undefined;
  /** The provider's own type of the event (`PAYMENT.PAYOUTS-ITEM.SUCCEEDED`, `payout.processed`). */
  readonly type: string;
  /** The provider's id of the payout, as `create` answered it. */
  readonly payoutId?: string | undefined;
  /** Where the payout stands after the event, when it can be told from it. */
  readonly status?: PayoutStatus | undefined;
  /** The amount of the payout. */
  readonly amount?: PaymentAmount | undefined;
  /** The application's own reference of the payout, when the notification carries it. */
  readonly reference?: string | undefined;
  /** The provider's code of why it failed or came back. */
  readonly failure?: string | undefined;
  /** When it happened, when the notification tells. */
  readonly occurredAt?: Date | undefined;
}
