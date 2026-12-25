import type { PaymentAmount, WireAmount, WireNotification } from '@leyyo/payment';
import type { BillingIntervalUnit } from './billing-interval-unit.ts';
import type { BillingMoment } from './billing-moment.ts';
import type { BillingProration } from './billing-proration.ts';

/** The time between two payments: every `count` units. */
export interface BillingInterval {
  readonly unit: BillingIntervalUnit;
  /** How many units; 1 when missing. */
  readonly count?: number | undefined;
}

/** A plan given with the request, for a provider without a catalog of prices (Mollie). */
export interface BillingPlan {
  /** What the customer reads for it (on a bank statement); up to 255 characters. */
  readonly name: string;
  /** What each payment takes, in minor units. */
  readonly amount: PaymentAmount;
  /** How often. */
  readonly interval: BillingInterval;
}

/** An item to subscribe to: a price of the provider's catalog, or a plan; exactly one of them. */
export interface BillingItemRequest {
  /** The provider's id of the price (`price_...` of Stripe, `pri_...` of Paddle). */
  readonly priceId?: string | undefined;
  /** The plan itself, for a driver with `inline-plans`. */
  readonly plan?: BillingPlan | undefined;
  /**
   * How many: 1 when missing, except in `change`, where a price that stays keeps the quantity it
   * has. A positive integer.
   */
  readonly quantity?: number | undefined;
  /**
   * Whether the price is billed by the usage `recordUsage` tells the provider, for a driver with
   * `metered-prices`; such an item has no quantity. Off when missing.
   */
  readonly isMetered?: boolean | undefined;
}

/** A request with a key that makes it safe to repeat. */
export interface BillingIdempotent {
  /**
   * The key that makes the call safe to repeat, for a provider that takes one
   * (`idempotentOperations`): the work is done once for a key. One is generated when missing; the
   * error of a failed call carries it (`idempotencyKey`), to repeat the call with. 1 to 64
   * characters of letters, digits, `.`, `_`, `:` and `-`.
   */
  readonly idempotencyKey?: string | undefined;
  /**
   * When the call was first tried with this key, for a repeat: a provider keeps a key for a time
   * only (`keyLifetimesMs`) and does the work again after it. A repeat later than that is not sent
   * and fails as an unknown outcome (`reason: 'key-expired'`). Needs `idempotencyKey`.
   */
  readonly firstTriedAt?: Date | undefined;
}

/** What `subscribe` and `checkout` share. */
export interface BillingOrder extends BillingIdempotent {
  /** What to subscribe to: 1 to 20 items, all billed on the same subscription. */
  readonly items: readonly BillingItemRequest[];
  /**
   * The application's own id of the subscription (an account, a contract), kept at the provider and
   * told in its answers and notifications; up to 64 characters.
   */
  readonly reference: string;
  /** Days before the first payment: 1 to 730. */
  readonly trialDays?: number | undefined;
  /** The provider's id of a coupon or a discount. */
  readonly coupon?: string | undefined;
}

/** A subscription to make on the server, for a customer whose payment method the provider has. */
export interface BillingSubscribeRequest extends BillingOrder {
  /** The provider's id of the customer (`saveCustomer` of `@leyyo/payment`, or its dashboard). */
  readonly customerId: string;
  /** A saved payment method of the customer; the customer's default when missing. */
  readonly paymentMethod?: string | undefined;
}

/** A hosted checkout for a subscription. */
export interface BillingCheckoutRequest extends BillingOrder {
  /** The provider's id of the customer; the page asks who it is when missing. */
  readonly customerId?: string | undefined;
  /** Where the customer comes back to after subscribing. */
  readonly returnUrl?: string | undefined;
  /** Where the customer comes back to without subscribing. */
  readonly cancelUrl?: string | undefined;
}

/** A change of what a subscription bills. */
export interface BillingChangeRequest extends BillingIdempotent {
  readonly subscriptionId: string;
  /** Every item the subscription has after the change; one that is left out is removed. */
  readonly items: readonly BillingItemRequest[];
  /** How the rest of the period is billed; `next-invoice` when missing, where the provider prorates. */
  readonly proration?: BillingProration | undefined;
}

/** A cancel of a subscription. */
export interface BillingCancelRequest {
  readonly subscriptionId: string;
  /** When it ends; always said, since `now` cannot be taken back. */
  readonly at: BillingMoment;
}

/** A pause of a subscription. */
export interface BillingPauseRequest {
  readonly subscriptionId: string;
  /** When it begins. */
  readonly at: BillingMoment;
}

/** A resume of a subscription: of a paused one, or of one that a cancel is scheduled for. */
export interface BillingResumeRequest extends BillingIdempotent {
  readonly subscriptionId: string;
}

/** Which invoices of a subscription to read. */
export interface BillingInvoicesRequest {
  readonly subscriptionId: string;
  /** How many of the newest: 1 to 100; 20 when missing. */
  readonly limit?: number | undefined;
}

/** What a customer used, for a price that is billed by it. */
export interface BillingUsageRequest extends BillingIdempotent {
  /** The provider's id of the customer that used it. */
  readonly customerId: string;
  /** The provider's name of what is counted (the event name of a Stripe meter); up to 100 characters. */
  readonly meter: string;
  /** How much was used: above 0, up to 1,000,000,000,000, with at most 6 decimals. */
  readonly value: number;
  /** When it was used; now when missing. How old it may be is the provider's rule. */
  readonly usedAt?: Date | undefined;
}

/** A link to the provider's page for a customer. */
export interface BillingPortalRequest {
  readonly customerId: string;
  /** Where the page leads back to. */
  readonly returnUrl?: string | undefined;
}

/** A time between two payments as drivers get it. */
export interface WireBillingInterval {
  readonly unit: BillingIntervalUnit;
  readonly count: number;
}

/** A plan as drivers get it, checked. */
export interface WireBillingPlan {
  readonly name: string;
  readonly amount: WireAmount;
  readonly interval: WireBillingInterval;
}

/** An item as drivers get it, checked: `priceId` or `plan`. */
export interface WireBillingItem {
  readonly priceId?: string | undefined;
  readonly plan?: WireBillingPlan | undefined;
  /** The quantity asked for; `undefined` when the request gave none. */
  readonly quantity?: number | undefined;
  /** Whether the price is billed by its recorded usage: it has no quantity then. */
  readonly isMetered?: true | undefined;
}

/** What `subscribe` and `checkout` share, checked. */
export interface WireBillingOrder {
  /** The key of the call, given or generated. */
  readonly idempotencyKey: string;
  readonly items: readonly WireBillingItem[];
  readonly reference: string;
  readonly trialDays?: number | undefined;
  readonly coupon?: string | undefined;
}

/** A subscription as drivers get it, checked. */
export interface WireSubscribe extends WireBillingOrder {
  /** Whether the caller gave the key, so the call may repeat one whose answer was lost. */
  readonly isKeyGiven?: boolean | undefined;
  readonly customerId: string;
  readonly paymentMethod?: string | undefined;
}

/** A checkout as drivers get it, checked. */
export interface WireBillingCheckout extends WireBillingOrder {
  readonly customerId?: string | undefined;
  readonly returnUrl?: string | undefined;
  readonly cancelUrl?: string | undefined;
}

/** A recorded usage as drivers get it, checked. */
export interface WireUsage {
  readonly idempotencyKey: string;
  readonly customerId: string;
  readonly meter: string;
  /** The value as decimal text, never in exponent form. */
  readonly value: string;
  readonly usedAt?: Date | undefined;
}

/** A change as drivers get it, checked. */
export interface WireChange {
  readonly idempotencyKey: string;
  readonly subscriptionId: string;
  readonly items: readonly WireBillingItem[];
  readonly proration?: BillingProration | undefined;
}

/** A cancel or a pause as drivers get it, checked. */
export interface WireStop {
  readonly subscriptionId: string;
  readonly at: BillingMoment;
}

/** A resume as drivers get it, checked. */
export interface WireResume {
  readonly idempotencyKey: string;
  readonly subscriptionId: string;
}

/** The invoices to read as drivers get them, checked. */
export interface WireInvoices {
  readonly subscriptionId: string;
  readonly limit: number;
}

/** A portal as drivers get it, checked. */
export interface WirePortal {
  readonly customerId: string;
  readonly returnUrl?: string | undefined;
}

/** A notification as drivers get it: the form of `@leyyo/payment`. */
export type WireBillingNotification = WireNotification;
