import type { PaymentCaptureMode } from './payment-capture-mode.ts';
import type { PaymentDisputeAction } from './payment-dispute-action.ts';

/**
 * An amount of money: `value` in the minor unit of `currency` (cents of `USD`, yen of `JPY`, fils
 * of `KWD`), a positive safe integer, never a fraction; `currency` an ISO 4217 code (`EUR`).
 * `{ value: 1050, currency: 'EUR' }` is 10.50 euros.
 * @see ISO 4217
 */
export interface PaymentAmount {
  /** The amount in the minor unit of the currency: a safe integer above 0. */
  readonly value: number;
  /** The ISO 4217 code of the currency, upper case: `EUR`, `TRY`, `JPY`. */
  readonly currency: string;
}

/**
 * The customer of a payment, as much as the provider needs: some take nothing, the Turkish
 * gateways want the name, the e-mail, the phone, the address and the IP address of the buyer.
 * Personal data: never logged, never in a metric, sent only to the provider of the connection.
 */
export interface PaymentCustomer {
  /** The application's own id of the customer. */
  readonly id?: string | undefined;
  /** The e-mail address. */
  readonly email?: string | undefined;
  /** The full name. */
  readonly name?: string | undefined;
  /** The phone number in E.164 (`+12025550142`). */
  readonly phone?: string | undefined;
  /** The IP address the customer pays from (IPv4 or IPv6). */
  readonly ip?: string | undefined;
  /**
   * The national id the provider asks for: the Turkish identity number (iyzico, Craftgate), the
   * Brazilian CPF (Mercado Pago).
   */
  readonly nationalId?: string | undefined;
  /** The billing address. */
  readonly address?: PaymentAddress | undefined;
}

/** A billing address. */
export interface PaymentAddress {
  /** The street, the number and the rest, as one line. */
  readonly line: string;
  /** The city. */
  readonly city: string;
  /** The ISO 3166-1 alpha-2 code of the country, upper case (`TR`, `DE`). */
  readonly country: string;
  /** The postal code. */
  readonly postalCode?: string | undefined;
}

/** A line of what is paid for, on a hosted page or in the provider's records. */
export interface PaymentItem {
  /** The application's own id of the product. */
  readonly id?: string | undefined;
  /** What it is, as the customer sees it. */
  readonly name: string;
  /** How many: a positive integer. */
  readonly quantity: number;
  /** The price of one, in the minor unit of the payment's currency: a safe integer, 0 or more. */
  readonly unitAmount: number;
}

/** What every request that changes something carries. */
export interface PaymentIdempotent {
  /**
   * The key that makes the call safe to repeat: the provider does the work once for a key and
   * answers the first result again (`Idempotency-Key` of Stripe, `PayPal-Request-Id`, ...). One is
   * generated when missing; give your own to repeat a call that timed out. 1 to 64 characters of
   * letters, digits, `-`, `_`, `.` and `:`.
   */
  readonly idempotencyKey?: string | undefined;
  /**
   * When the call was first tried with this key, for a repeat: a provider keeps a key for a time
   * only (`keyLifetimesMs`) and does the work again after it. A repeat later than that is not sent
   * and fails as an unknown outcome (`reason: 'key-expired'`). Needs `idempotencyKey`.
   */
  readonly firstTriedAt?: Date | undefined;
}

/**
 * The share of one seller in a payment the platform takes for others (a marketplace): what the
 * seller gets and what the platform keeps of the seller's sale. The splits of an order, a capture
 * or a refund add up to its amount, `amount` and `fee` of each.
 */
export interface PaymentSplit {
  /**
   * The provider's id of the seller: a connected account of Stripe (`acct_...`), a balance account
   * of Adyen (`BA...`), a merchant id of PayPal, a sub-merchant key of iyzico, the number of a
   * sub-merchant member of Craftgate; 1 to 255 characters. Each seller once.
   */
  readonly seller: string;
  /** What the seller gets; in a refund, what comes back from the seller. */
  readonly amount: PaymentAmount;
  /**
   * What the platform keeps of this seller's sale; in a refund, what the platform gives back of
   * it. Nothing when missing.
   */
  readonly fee?: PaymentAmount | undefined;
  /**
   * The application's own id of the share, for a provider that keeps one (Adyen, Craftgate): 1 to
   * 64 characters.
   */
  readonly reference?: string | undefined;
}

/** What `create` and `checkout` share: the money, the order and the customer. */
export interface PaymentOrder extends PaymentIdempotent {
  /** How much, in minor units, and in which currency. */
  readonly amount: PaymentAmount;
  /**
   * The application's own id of the order (an order number), kept by the provider and answered in
   * its notifications: 1 to 64 characters, no control characters.
   */
  readonly reference: string;
  /** What is paid for, as the customer sees it: at most 500 characters. */
  readonly description?: string | undefined;
  /** The customer. */
  readonly customer?: PaymentCustomer | undefined;
  /**
   * The lines of what is paid for; their `quantity` times `unitAmount` adds up to the amount. A
   * provider that needs lines (iyzico, PayTR, Mercado Pago, Craftgate) gets one line of the
   * `description` (else the `reference`) when they are missing.
   */
  readonly items?: readonly PaymentItem[] | undefined;
  /**
   * Where the customer goes after paying (or after 3-D Secure): an absolute `https` URL (`http`
   * only for a local host).
   */
  readonly returnUrl?: string | undefined;
  /** Where the customer goes after giving up on a hosted page. */
  readonly cancelUrl?: string | undefined;
  /**
   * Keys and values kept with the payment at the provider: at most 50 keys of 1 to 40 letters,
   * digits, `_`, `-` and `.`, values of at most 500 characters. Never personal data or secrets.
   */
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  /** When the money is taken: `automatic` (the default) or `manual` (held until `capture`). */
  readonly capture?: PaymentCaptureMode | undefined;
  /** The language of the provider's pages, BCP 47 (`en`, `tr-TR`). */
  readonly locale?: string | undefined;
  /**
   * How the money is shared among sellers and the platform: 1 to 100 shares that add up to the
   * amount; only for a driver with `splits`, and at most as many sellers as its provider takes.
   */
  readonly splits?: readonly PaymentSplit[] | undefined;
}

/**
 * A payment made on the server (`create`): a provider's token of the payment method (a Stripe
 * `pm_...`, a Braintree nonce, a Square source id) that a component of the provider made in the
 * browser, never a card number. Without one, the payment waits for the customer
 * (`requires-action`).
 */
export interface PaymentCreateRequest extends PaymentOrder {
  /**
   * The provider's token or id of the payment method; never a card number or a CVC.
   * @see PCI DSS 4.0.1
   */
  readonly paymentMethod?: string | undefined;
  /**
   * The kind of the payment method, for a provider that wants it beside the token (Mercado Pago's
   * `payment_method_id`: `visa`, `master`, `pix`); 1 to 64 characters.
   */
  readonly paymentMethodType?: string | undefined;
  /**
   * The provider's id of a customer kept there (`saveCustomer`), whose saved payment method
   * `paymentMethod` is; only for a driver with `saved-customers`. `customer.id` is the
   * application's own id, never this one.
   */
  readonly customerId?: string | undefined;
}

/** A hosted page of the provider that takes the payment (`checkout`). */
export interface PaymentCheckoutRequest extends PaymentOrder {
  /** Where the customer goes after paying; required. */
  readonly returnUrl: string;
  /** When the page stops taking the payment; the provider's default when missing. */
  readonly expiresAt?: Date | undefined;
}

/** A capture of an authorized payment. */
export interface PaymentCaptureRequest extends PaymentIdempotent {
  /** The provider's id of the payment. */
  readonly paymentId: string;
  /**
   * How much to take, at most what was authorized; all of it when missing. A driver without
   * `partial-capture` takes no amount.
   */
  readonly amount?: PaymentAmount | undefined;
  /**
   * How a captured part is shared, instead of the splits of the order: they add up to `amount`,
   * which they need. Name them for a part of a split payment: what happens without them is the
   * provider's rule (the README of the driver tells it).
   */
  readonly splits?: readonly PaymentSplit[] | undefined;
}

/** A cancel (void) of a payment whose money was not taken. */
export interface PaymentCancelRequest extends PaymentIdempotent {
  /** The provider's id of the payment. */
  readonly paymentId: string;
}

/** A refund of a payment, in full or in part; a payment may have several. */
export interface PaymentRefundRequest extends PaymentIdempotent {
  /** The provider's id of the payment. */
  readonly paymentId: string;
  /**
   * How much to give back, at most what is left; all of it when missing. A driver without
   * `partial-refund` takes no amount.
   */
  readonly amount?: PaymentAmount | undefined;
  /** Why, as text for the provider's records: at most 500 characters. */
  readonly reason?: string | undefined;
  /** The application's own id of the refund: 1 to 64 characters. */
  readonly reference?: string | undefined;
  /**
   * Who gives the money of a split payment back: from each seller (`amount`) and from the
   * platform's fee (`fee`); they add up to `amount` of the refund, which they need. Without them
   * the provider's rule decides who bears the refund (the README of the driver tells it).
   */
  readonly splits?: readonly PaymentSplit[] | undefined;
}

/** A seller's share of a payment to pay out (`releaseSplit`) or to hold again (`holdSplit`). */
export interface PaymentSplitReleaseRequest extends PaymentIdempotent {
  /** The provider's id of the payment. */
  readonly paymentId: string;
  /** The provider's id of the seller, as the `splits` of the order named it. */
  readonly seller: string;
}

/** An answer to a dispute (`answerDispute`). */
export interface PaymentDisputeAnswerRequest extends PaymentIdempotent {
  /** The provider's id of the dispute. */
  readonly disputeId: string;
  /** `accept` to give the money back, `contest` to send the evidence and let the bank decide. */
  readonly action: PaymentDisputeAction;
  /**
   * The evidence of a `contest`, as text: what was sold, how it was delivered, why the claim is
   * wrong; 1 to 5000 characters, required for `contest`, refused for `accept`. Never a card number.
   * Files (a receipt, a signature) go through the provider's own API with `native`.
   */
  readonly evidence?: string | undefined;
}

/** A customer to keep at the provider (`saveCustomer`). */
export interface PaymentCustomerSaveRequest extends PaymentIdempotent {
  /**
   * The customer: its `id` is the application's own id, kept by the provider as its reference;
   * the name, the e-mail and the phone as far as the provider takes them. Personal data: it stays
   * at the provider until `deleteCustomer`.
   */
  readonly customer: PaymentCustomer;
}

/** A payment method to save for a customer (`saveMethod`). */
export interface PaymentMethodSaveRequest extends PaymentIdempotent {
  /** The provider's id of the customer; required by a driver with `saved-customers`. */
  readonly customerId?: string | undefined;
  /**
   * The provider's token of the payment method, made by its component in the browser (a Stripe
   * `pm_...`, a Braintree nonce, a Square `cnon:...`, a PayPal setup token); never a card number.
   * @see PCI DSS 4.0.1
   */
  readonly paymentMethod: string;
}

/** A saved payment method to forget (`deleteMethod`). */
export interface PaymentMethodDeleteRequest {
  /** The provider's id of the saved method. */
  readonly methodId: string;
  /** The provider's id of its customer, for a provider that keeps methods below a customer. */
  readonly customerId?: string | undefined;
}

/**
 * The answer a provider requires to a notification it sent, when it takes no other: PayTR's plain
 * text `OK`. A route of `@PaymentWebhook` (`@leyyo/payment-http`) sends it after the handler ran.
 */
export interface PaymentNotificationAnswer {
  /** The media type of the answer: `text/plain; charset=utf-8`. */
  readonly contentType: string;
  /** The answer itself. */
  readonly body: string;
}

/**
 * A notification (webhook) as it came: its headers and its body exactly as received, before any
 * JSON parsing; a parsed and printed body no longer matches the signature.
 */
export interface PaymentNotification {
  /** The headers of the request; names in any case, a value or a list. */
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** The raw body. */
  readonly body: string | Uint8Array;
  /**
   * The query of the notification's URL, as the server parsed it (`HttpRequest.query`): a
   * provider that signs a value of the query (Mercado Pago's `data.id`) is checked against it.
   */
  readonly query?: Readonly<Record<string, string | readonly string[] | undefined>>;
}

/** An amount as drivers get it, checked: the minor units and the decimal text of the currency. */
export interface WireAmount extends PaymentAmount {
  /** The digits after the point in the currency (ISO 4217): 2 for `EUR`, 0 for `JPY`. */
  readonly exponent: number;
  /** The amount as decimal text with `exponent` digits after a `.`: `10.50`, `1000`, `1.005`. */
  readonly decimal: string;
}

/** An item as drivers get it: its unit price and its total as amounts. */
export interface WireItem {
  /** The application's own id of the product. */
  readonly id?: string | undefined;
  /** What it is. */
  readonly name: string;
  /** How many. */
  readonly quantity: number;
  /** The price of one. */
  readonly unitAmount: WireAmount;
  /** `quantity` times `unitAmount`. */
  readonly total: WireAmount;
}

/** A seller's share as drivers get it, checked. */
export interface WireSplit {
  /** The provider's id of the seller. */
  readonly seller: string;
  /** What the seller gets, or gives back. */
  readonly amount: WireAmount;
  /** What the platform keeps, or gives back; missing for nothing. */
  readonly fee?: WireAmount | undefined;
  /** `amount` and `fee` together. */
  readonly total: WireAmount;
  /** The application's own id of the share. */
  readonly reference?: string | undefined;
}

/** An order as drivers get it, checked: every field normalized, the items always there. */
export interface WireOrder {
  /** The idempotency key, given or generated. */
  readonly idempotencyKey: string;
  readonly amount: WireAmount;
  readonly reference: string;
  readonly description?: string | undefined;
  readonly customer?: PaymentCustomer | undefined;
  /** The given items, or one item of the description (else the reference) and the amount. */
  readonly items: readonly WireItem[];
  /** Whether the request gave the items itself. */
  readonly hasItems: boolean;
  readonly returnUrl?: string | undefined;
  readonly cancelUrl?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  /** `automatic` when the request gave none. */
  readonly capture: PaymentCaptureMode;
  readonly locale?: string | undefined;
  /** The shares of the sellers, adding up to the amount; only for a driver with `splits`. */
  readonly splits?: readonly WireSplit[] | undefined;
}

/** A `create` as drivers get it. */
export interface WireCreate extends WireOrder {
  readonly paymentMethod?: string | undefined;
  readonly paymentMethodType?: string | undefined;
  readonly customerId?: string | undefined;
}

/** A `checkout` as drivers get it. */
export interface WireCheckout extends WireOrder {
  readonly returnUrl: string;
  readonly expiresAt?: Date | undefined;
}

/** A `capture` as drivers get it: `splits` only with an `amount`. */
export interface WireCapture {
  readonly idempotencyKey: string;
  /** Whether the caller gave the key, so the call may repeat one whose answer was lost. */
  readonly isKeyGiven?: boolean | undefined;
  readonly paymentId: string;
  readonly amount?: WireAmount | undefined;
  readonly splits?: readonly WireSplit[] | undefined;
}

/** A `cancel` as drivers get it. */
export interface WireCancel {
  readonly idempotencyKey: string;
  readonly paymentId: string;
}

/** A `refund` as drivers get it: `splits` only with an `amount`. */
export interface WireRefund {
  readonly idempotencyKey: string;
  /** Whether the caller gave the key, so the call may repeat one whose answer was lost. */
  readonly isKeyGiven?: boolean | undefined;
  readonly paymentId: string;
  readonly amount?: WireAmount | undefined;
  readonly reason?: string | undefined;
  readonly reference?: string | undefined;
  readonly splits?: readonly WireSplit[] | undefined;
}

/** A `releaseSplit` or a `holdSplit` as drivers get it. */
export interface WireSplitRelease {
  readonly idempotencyKey: string;
  readonly paymentId: string;
  readonly seller: string;
}

/** An `answerDispute` as drivers get it: the evidence always there for `contest`. */
export interface WireDisputeAnswer {
  readonly idempotencyKey: string;
  readonly disputeId: string;
  readonly action: PaymentDisputeAction;
  readonly evidence?: string | undefined;
}

/** A `saveCustomer` as drivers get it. */
export interface WireCustomerSave {
  readonly idempotencyKey: string;
  readonly customer: PaymentCustomer;
}

/** A `saveMethod` as drivers get it. */
export interface WireMethodSave {
  readonly idempotencyKey: string;
  readonly customerId?: string | undefined;
  readonly paymentMethod: string;
}

/** A `deleteMethod` as drivers get it. */
export interface WireMethodDelete {
  readonly methodId: string;
  readonly customerId?: string | undefined;
}

/** A notification as drivers get it: the header names in lower case, the body as text and bytes. */
export interface WireNotification {
  /** The headers, names in lower case, the first value of a list. */
  readonly headers: Readonly<Record<string, string>>;
  /** The body as UTF-8 text. */
  readonly text: string;
  /** The body as bytes, as it came. */
  readonly bytes: Uint8Array;
  /** The query of the URL, the first value of a list; empty without one. */
  readonly query: Readonly<Record<string, string>>;
}
