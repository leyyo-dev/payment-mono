import type { PaymentActionKind } from './payment-action-kind.ts';
import type { PaymentRefundStatus } from './payment-refund-status.ts';
import type { PaymentStatus } from './payment-status.ts';
import type { PaymentAmount } from './request.ts';

/** What the customer has to do for a payment in `requires-action`. */
export interface PaymentAction {
  /** `redirect` to `url`, or `client` with the provider's component and `token`. */
  readonly kind: PaymentActionKind;
  /** The page of the provider to send the customer to. */
  readonly url?: string | undefined;
  /**
   * What the provider's component in the browser needs (a client secret, session data); give it
   * only to the customer of the payment, never log it.
   */
  readonly token?: string | undefined;
}

/** A payment as the provider answers it, mapped. */
export interface Payment {
  /** The provider's id of the payment; `get`, `capture`, `cancel` and `refund` take it. */
  readonly id: string;
  /** Where it stands. */
  readonly status: PaymentStatus;
  /** The provider's own status, as it answered it, for logs and support. */
  readonly providerStatus: string;
  /** The amount of the payment. */
  readonly amount: PaymentAmount;
  /** How much of it was taken, when the provider tells. */
  readonly capturedAmount?: PaymentAmount | undefined;
  /** How much of it was given back, when the provider tells. */
  readonly refundedAmount?: PaymentAmount | undefined;
  /** The application's id of the order, when the provider answers it. */
  readonly reference?: string | undefined;
  /** What the customer has to do, for `requires-action`. */
  readonly action?: PaymentAction | undefined;
  /** The provider's decline or failure code, for `failed`. */
  readonly failure?: string | undefined;
}

/** A hosted page of the provider that takes a payment. */
export interface PaymentCheckout {
  /** The provider's id of the page (a session, a preference, a token). */
  readonly id: string;
  /** Where to send the customer. */
  readonly url: string;
  /**
   * The provider's id of the payment, when the provider makes it with the page (else it comes with
   * the notification of the payment).
   */
  readonly paymentId?: string | undefined;
  /** When the page stops taking the payment, when the provider tells. */
  readonly expiresAt?: Date | undefined;
}

/** A refund as the provider answers it, mapped. */
export interface PaymentRefund {
  /** The provider's id of the refund. */
  readonly id: string;
  /** The provider's id of the payment. */
  readonly paymentId: string;
  /** Where it stands. */
  readonly status: PaymentRefundStatus;
  /** The provider's own status, as it answered it. */
  readonly providerStatus: string;
  /** How much is given back. */
  readonly amount: PaymentAmount;
}

/**
 * A notification of the provider, verified and mapped: what happened to which payment. Only the
 * fields the notification carries are set; read the payment with `get` for the rest.
 */
export interface PaymentEvent {
  /** The provider's id of the event, to drop one that comes twice. */
  readonly id?: string | undefined;
  /** The provider's own type of the event (`payment_intent.succeeded`, `AUTHORISATION`). */
  readonly type: string;
  /** The provider's id of the payment. */
  readonly paymentId?: string | undefined;
  /** The provider's id of the refund, for an event of one. */
  readonly refundId?: string | undefined;
  /** The provider's id of the hosted page, for an event of one. */
  readonly checkoutId?: string | undefined;
  /** Where the payment stands after the event, when it can be told from it. */
  readonly status?: PaymentStatus | undefined;
  /** The amount the event is about. */
  readonly amount?: PaymentAmount | undefined;
  /** The application's id of the order, when the notification carries it. */
  readonly reference?: string | undefined;
  /** When it happened, when the notification tells. */
  readonly occurredAt?: Date | undefined;
}
