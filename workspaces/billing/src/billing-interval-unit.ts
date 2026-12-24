// leyyo-define:literal
const ITEMS = ['day', 'week', 'month', 'year'] as const;
/**
 * The unit of the time between two payments of a plan.
 */
export type BillingIntervalUnit = (typeof ITEMS)[number];
/** Every `BillingIntervalUnit`. */
export const BillingIntervalUnitItems: readonly [BillingIntervalUnit, ...BillingIntervalUnit[]] =
  ITEMS;
