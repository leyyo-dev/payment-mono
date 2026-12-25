import type { PaymentAmount, WireAmount, WireNotification } from '@leyyo/payment';
import type { PayoutRecipientKind } from './payout-recipient-kind.ts';

/**
 * Who gets a payout. Personal data: never logged, never in a metric, never in an error, sent only
 * to the provider of the connection.
 */
export interface PayoutRecipient {
  /** How the recipient is named. */
  readonly kind: PayoutRecipientKind;
  /**
   * The e-mail address (`email`), the phone number in E.164 (`phone`), the provider's id of the
   * account (`account-id`) or of the saved recipient (`saved`); not for `bank-account`.
   */
  readonly value?: string | undefined;
  /** The holder of the account, as the bank knows it; required for `bank-account`. */
  readonly name?: string | undefined;
  /** The number of the bank account; required for `bank-account`. */
  readonly accountNumber?: string | undefined;
  /** The code of the bank or its branch (an IFSC in India); required for `bank-account`. */
  readonly bankCode?: string | undefined;
}

/** A payout to make. */
export interface PayoutCreateRequest {
  /** How much, in minor units, and in which currency. */
  readonly amount: PaymentAmount;
  /** Who gets it. */
  readonly recipient: PayoutRecipient;
  /**
   * The application's own id of the payout (an invoice, a withdrawal), kept at the provider: 1 to
   * 40 characters of letters, digits, `-`, `_`, `.` and `:`.
   */
  readonly reference: string;
  /** A short text the recipient sees with the money (a statement line, a message); up to 255 characters. */
  readonly note?: string | undefined;
  /**
   * The key that makes the call safe to repeat: the provider pays once for a key. One is generated
   * when missing; give your own (the id of the withdrawal) to repeat a call that timed out, never
   * a new one. 4 to 36 characters of letters, digits, `-` and `_`.
   */
  readonly idempotencyKey?: string | undefined;
  /**
   * When the call was first tried with this key, for a repeat: a provider keeps a key for a time
   * only (`keyLifetimesMs`) and does the work again after it. A repeat later than that is not sent
   * and fails as an unknown outcome (`reason: 'key-expired'`). Needs `idempotencyKey`.
   */
  readonly firstTriedAt?: Date | undefined;
}

/** A recipient as drivers get it, checked: only the fields of its kind. */
export interface WireRecipient {
  readonly kind: PayoutRecipientKind;
  /** The address, the number or the id; empty for `bank-account`. */
  readonly value: string;
  /** The holder's name, when given (always for `bank-account`). */
  readonly name?: string | undefined;
  /** The account number of a `bank-account`. */
  readonly accountNumber?: string | undefined;
  /** The bank's code of a `bank-account`. */
  readonly bankCode?: string | undefined;
}

/** A payout as drivers get it, checked. */
export interface WirePayoutCreate {
  /** Whether the caller gave the key, so the call may repeat one whose answer was lost. */
  readonly isKeyGiven?: boolean | undefined;
  /** The key of the call, given or generated. */
  readonly idempotencyKey: string;
  readonly amount: WireAmount;
  readonly recipient: WireRecipient;
  readonly reference: string;
  readonly note?: string | undefined;
}

/** A notification as drivers get it: the form of `@leyyo/payment`. */
export type WirePayoutNotification = WireNotification;
