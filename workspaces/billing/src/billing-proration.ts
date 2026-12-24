// leyyo-define:literal
const ITEMS = ['now', 'next-invoice', 'none'] as const;
/**
 * How a change in the middle of a period is billed: `now`, the difference for the rest of the
 * period is charged (or credited) at once; `next-invoice`, it goes onto the next invoice; `none`,
 * nothing is billed for the rest of the period, the new prices count from the next one.
 */
export type BillingProration = (typeof ITEMS)[number];
/** Every `BillingProration`. */
export const BillingProrationItems: readonly [BillingProration, ...BillingProration[]] = ITEMS;
