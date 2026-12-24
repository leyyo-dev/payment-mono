// leyyo-define:literal
const ITEMS = ['now', 'period-end'] as const;
/**
 * When a cancel or a pause takes effect: `now`, at once; `period-end`, at the end of the period the
 * customer has paid.
 */
export type BillingMoment = (typeof ITEMS)[number];
/** Every `BillingMoment`. */
export const BillingMomentItems: readonly [BillingMoment, ...BillingMoment[]] = ITEMS;
