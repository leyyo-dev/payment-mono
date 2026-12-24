// leyyo-define:literal
const ITEMS = [
  'created',
  'changed',
  'trial-ending',
  'payment-failed',
  'invoice-paid',
  'canceled',
] as const;
/**
 * What a notification says: `created`, a subscription was made; `changed`, its items, its period or
 * its status changed (also paused, resumed and past due: `status` says where it stands);
 * `trial-ending`, its trial ends soon; `payment-failed`, a payment of it failed; `invoice-paid`, an
 * invoice of it was paid; `canceled`, it is over. An event of anything else has no kind.
 */
export type BillingEventKind = (typeof ITEMS)[number];
/** Every `BillingEventKind`. */
export const BillingEventKindItems: readonly [BillingEventKind, ...BillingEventKind[]] = ITEMS;
