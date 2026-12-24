// leyyo-define:literal
const ITEMS = ['draft', 'open', 'paid', 'failed', 'void', 'uncollectible'] as const;
/**
 * Where an invoice of a subscription stands: `draft`, not final yet; `open`, waiting for its
 * payment; `paid`; `failed`, its payment failed; `void`, canceled, nothing is owed; `uncollectible`,
 * given up. `providerStatus` of an invoice keeps the provider's own word.
 */
export type BillingInvoiceStatus = (typeof ITEMS)[number];
/** Every `BillingInvoiceStatus`. */
export const BillingInvoiceStatusItems: readonly [BillingInvoiceStatus, ...BillingInvoiceStatus[]] =
  ITEMS;
