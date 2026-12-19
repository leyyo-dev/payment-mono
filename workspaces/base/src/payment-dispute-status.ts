// leyyo-define:literal
const ITEMS = ['inquiry', 'needs-response', 'under-review', 'won', 'lost'] as const;
/**
 * Where a dispute (a chargeback, a claim of the customer at the bank or the provider) stands, the
 * same for every provider: `inquiry` (the bank or the customer only asks; no money was taken
 * back yet), `needs-response` (the dispute is open and waits for the merchant's answer until
 * `respondBy`), `under-review` (the answer was given, or the provider answers itself, and the
 * bank decides), `won` (the money stays with the merchant, or came back) and `lost` (the money
 * went back to the customer: decided so, accepted by the merchant, or not answered in time).
 */
export type PaymentDisputeStatus = (typeof ITEMS)[number];
/** The statuses of a dispute. */
export const PaymentDisputeStatusItems: readonly [PaymentDisputeStatus, ...PaymentDisputeStatus[]] =
  ITEMS;
