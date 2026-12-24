// leyyo-define:literal
const ITEMS = [
  'incomplete',
  'trialing',
  'active',
  'past-due',
  'unpaid',
  'paused',
  'canceled',
  'ended',
] as const;
/**
 * Where a subscription stands: `incomplete`, the first payment or the customer's consent is still
 * missing; `trialing`, in a trial; `active`, paid; `past-due`, a payment failed and the provider
 * tries again; `unpaid`, the provider stopped trying and the subscription is not paid; `paused`,
 * nothing is billed until it is resumed; `canceled`, it was canceled and is over; `ended`, it is
 * over without a cancel (the first payment never came, every payment was made). A subscription
 * that is canceled at the end of its period stays `active` until then, with its `endsAt`.
 * `providerStatus` of a subscription keeps the provider's own word.
 */
export type BillingStatus = (typeof ITEMS)[number];
/** Every `BillingStatus`. */
export const BillingStatusItems: readonly [BillingStatus, ...BillingStatus[]] = ITEMS;
