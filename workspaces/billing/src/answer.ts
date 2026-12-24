import type { PaymentAmount } from '@leyyo/payment';
import type { BillingEventKind } from './billing-event-kind.ts';
import type { BillingInvoiceStatus } from './billing-invoice-status.ts';
import type { BillingStatus } from './billing-status.ts';
import type { BillingInterval } from './request.ts';

/** An item of a subscription, as the provider keeps it: a price and how many of it. */
export interface BillingItem {
  /** The provider's id of the price; missing for a plan given with the request. */
  readonly priceId?: string | undefined;
  /** The name of the plan, for one given with the request. */
  readonly name?: string | undefined;
  /** How many; missing for a price billed by its usage. */
  readonly quantity?: number | undefined;
  /** The price of one, in minor units; missing when the provider bills it in tiers. */
  readonly unitAmount?: PaymentAmount | undefined;
  /** The time between two payments. */
  readonly interval?: BillingInterval | undefined;
}

/**
 * A subscription as the provider keeps it. Only what the provider answered is set; Leyyo keeps
 * nothing of it.
 */
export interface BillingSubscription {
  /** The id of the subscription; every operation takes it, a notification names it. */
  readonly id: string;
  /** The provider's id of the customer. */
  readonly customerId?: string | undefined;
  /** Where it stands. */
  readonly status: BillingStatus;
  /** The provider's own word for where it stands (`incomplete_expired`, `suspended`). */
  readonly providerStatus: string;
  /** What is billed. */
  readonly items: readonly BillingItem[];
  /** When the period that is paid (or in trial) began. */
  readonly currentPeriodStart?: Date | undefined;
  /** When that period ends and the next payment is due. */
  readonly currentPeriodEnd?: Date | undefined;
  /** When its trial ends or ended. */
  readonly trialEndsAt?: Date | undefined;
  /** When it ends, for one that is canceled at the end of its period. */
  readonly endsAt?: Date | undefined;
  /** When it was canceled. */
  readonly canceledAt?: Date | undefined;
  /** When it was made. */
  readonly createdAt?: Date | undefined;
  /** The application's own reference of it, when the provider keeps it. */
  readonly reference?: string | undefined;
  /**
   * The provider's page where the customer pays what is open or changes the payment method, for a
   * subscription that waits for it (`incomplete`, `past-due`, `unpaid`), when the provider has
   * one. Send the customer there; never store it.
   */
  readonly paymentUrl?: string | undefined;
}

/** A hosted checkout of a subscription: send the customer to its `url`. */
export interface BillingCheckout {
  /** The provider's id of the checkout. */
  readonly id: string;
  /** The page where the customer subscribes. */
  readonly url: string;
  /** When the page closes, when the provider tells. */
  readonly expiresAt?: Date | undefined;
}

/** A link to the provider's page where a customer manages its subscriptions. */
export interface BillingPortal {
  /** The page; it is the customer's alone and short-lived: make one per visit, never store it. */
  readonly url: string;
}

/** An invoice of a subscription, or its payment for a provider without invoices (Mollie). */
export interface BillingInvoice {
  /** The provider's id of the invoice. */
  readonly id: string;
  /** The number printed on it, once it has one. */
  readonly number?: string | undefined;
  /** The subscription it bills. */
  readonly subscriptionId?: string | undefined;
  /** Where it stands. */
  readonly status: BillingInvoiceStatus;
  /** The provider's own word for where it stands. */
  readonly providerStatus: string;
  /** What it bills in all, in minor units. */
  readonly amount?: PaymentAmount | undefined;
  /** When it was made. */
  readonly createdAt?: Date | undefined;
  /** When it was paid. */
  readonly paidAt?: Date | undefined;
  /** The provider's page of the invoice, where it can be paid. */
  readonly url?: string | undefined;
  /** The invoice as a PDF file. */
  readonly pdfUrl?: string | undefined;
}

/**
 * A notification of the provider, verified and mapped: what happened to which subscription. Only
 * the fields the notification carries are set; read the subscription with `get` for the rest.
 */
export interface BillingEvent {
  /** The provider's id of the event, to drop one that comes twice. */
  readonly id?: string | undefined;
  /** The provider's own type of the event (`customer.subscription.updated`). */
  readonly type: string;
  /** What it says; missing for an event that is not about a subscription, or that asks for nothing. */
  readonly kind?: BillingEventKind | undefined;
  /** The subscription, as the operations take it. */
  readonly subscriptionId?: string | undefined;
  /** The provider's id of the customer. */
  readonly customerId?: string | undefined;
  /** Where the subscription stands after the event, when the notification tells. */
  readonly status?: BillingStatus | undefined;
  /** The subscription as the notification carries it, for an event of the subscription itself. */
  readonly subscription?: BillingSubscription | undefined;
  /** The invoice of `payment-failed` and `invoice-paid`. */
  readonly invoiceId?: string | undefined;
  /** What the invoice bills in all, in minor units. */
  readonly amount?: PaymentAmount | undefined;
  /** The application's own reference of the subscription, when the notification carries it. */
  readonly reference?: string | undefined;
  /** When it happened, when the notification tells. */
  readonly occurredAt?: Date | undefined;
}
