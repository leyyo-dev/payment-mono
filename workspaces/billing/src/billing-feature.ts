// leyyo-define:literal
const ITEMS = [
  'subscribe',
  'checkout',
  'get',
  'list',
  'change',
  'cancel',
  'resume',
  'pause',
  'invoices',
  'portal',
  'record-usage',
  'verify',
  'cancel-at-period-end',
  'pause-now',
  'pause-at-period-end',
  'price-ids',
  'inline-plans',
  'several-items',
  'quantities',
  'metered-prices',
  'trial',
  'coupon',
  'proration',
] as const;
/**
 * What a driver can do: the operations of `BillingBase` (`subscribe` to `verify`), and the parts of
 * a request a provider may lack: `cancel-at-period-end`; `pause-now` and `pause-at-period-end`, when
 * a pause may take effect; `price-ids`, items that name a price of the provider's catalog;
 * `inline-plans`, items that carry their amount and interval; `several-items`, more than one item;
 * `quantities`, a quantity other than 1; `metered-prices`, a price billed by its recorded usage
 * (`isMetered`), which `record-usage` tells the provider; `trial`, `trialDays`; `coupon`; `proration`, the choice of
 * how a change is billed. A connection answers `BillingUnsupportedError` for the rest, before any
 * call.
 */
export type BillingFeature = (typeof ITEMS)[number];
/** Every `BillingFeature`. */
export const BillingFeatureItems: readonly [BillingFeature, ...BillingFeature[]] = ITEMS;
