import type { PaymentActionKind } from './payment-action-kind.ts';
import type { PaymentDisputeStatus } from './payment-dispute-status.ts';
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
  /**
   * The amount of the payment. Missing only in the answer of a change the provider takes without
   * telling the payment (an asynchronous modification: Adyen's `cancel` answers `received` and
   * nothing of the payment); every read and every `create` has it.
   */
  readonly amount?: PaymentAmount | undefined;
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
  /**
   * How much is given back. Missing only for a full refund the provider takes without an amount
   * and answers without one (Adyen's reversal); the notification of the refund tells it.
   */
  readonly amount?: PaymentAmount | undefined;
}

/**
 * A dispute of a payment (a chargeback, a claim, an inquiry of the bank), as the provider answers
 * it, mapped. Only what the provider tells is set.
 */
export interface PaymentDispute {
  /** The provider's id of the dispute; `getDispute` and `answerDispute` take it. */
  readonly id: string;
  /** The provider's id of the disputed payment, when the provider tells. */
  readonly paymentId?: string | undefined;
  /** Where it stands. */
  readonly status: PaymentDisputeStatus;
  /** The provider's own status, as it answered it, for logs and support. */
  readonly providerStatus: string;
  /** How much is disputed. */
  readonly amount?: PaymentAmount | undefined;
  /** The provider's or the card scheme's reason code (`fraudulent`, `10.4`), never a text. */
  readonly reason?: string | undefined;
  /** Until when the merchant may answer, for `needs-response` and `inquiry`. */
  readonly respondBy?: Date | undefined;
}

/** A customer kept at the provider (`saveCustomer`), the owner of saved payment methods. */
export interface PaymentSavedCustomer {
  /** The provider's id of the customer; `create`, `saveMethod` and `listMethods` take it. */
  readonly id: string;
  /** The application's own id of the customer, when the provider keeps it. */
  readonly reference?: string | undefined;
}

/**
 * A payment method saved at the provider (a card in its vault, a mandate), to pay again without
 * the customer typing it: `create` takes its `id` as `paymentMethod`. Never a card number: only
 * what a receipt may show (the brand, the last four digits, the expiry).
 * @see PCI DSS 4.0.1
 */
export interface PaymentSavedMethod {
  /** The provider's id of the saved method; `create` takes it as `paymentMethod`. */
  readonly id: string;
  /** The provider's id of the customer it belongs to, when the provider tells. */
  readonly customerId?: string | undefined;
  /** The provider's own kind of the method (`card`, `paypal`, `sepa_debit`, `directdebit`). */
  readonly kind: string;
  /** The brand of a card, as the provider names it (`visa`). */
  readonly brand?: string | undefined;
  /** The last four digits of a card or an account. */
  readonly last4?: string | undefined;
  /** The month a card expires in, 1 to 12. */
  readonly expiryMonth?: number | undefined;
  /** The year a card expires in, four digits. */
  readonly expiryYear?: number | undefined;
}

/**
 * A notification of the provider, verified and mapped: what happened to which payment. Only the
 * fields the notification carries are set; read the payment with `get` for the rest.
 */
export interface PaymentEvent {
  /**
   * The provider's id of the event, to drop one that comes twice. When one notification gives
   * several events, each has its own.
   */
  readonly id?: string | undefined;
  /** The provider's own type of the event (`payment_intent.succeeded`, `AUTHORISATION`). */
  readonly type: string;
  /** The provider's id of the payment. */
  readonly paymentId?: string | undefined;
  /** The provider's id of the refund, for an event of one. */
  readonly refundId?: string | undefined;
  /** The provider's id of the hosted page, for an event of one. */
  readonly checkoutId?: string | undefined;
  /** The provider's id of the dispute, for an event of one (a chargeback, a claim, an inquiry). */
  readonly disputeId?: string | undefined;
  /** Where the dispute stands after the event, when it can be told from it. */
  readonly disputeStatus?: PaymentDisputeStatus | undefined;
  /** Where the payment stands after the event, when it can be told from it. */
  readonly status?: PaymentStatus | undefined;
  /** The amount the event is about. */
  readonly amount?: PaymentAmount | undefined;
  /** The application's id of the order, when the notification carries it. */
  readonly reference?: string | undefined;
  /** When it happened, when the notification tells. */
  readonly occurredAt?: Date | undefined;
}
