// leyyo-define:literal
const ITEMS = ['pending', 'succeeded', 'failed', 'canceled', 'returned'] as const;
/**
 * Where a payout stands: `pending`, the provider took it and the money is on its way (queued,
 * waiting for an approval or for balance, processing, not claimed by the recipient yet);
 * `succeeded`, the recipient has the money; `failed`, the provider or the bank refused it and no
 * money left the account; `canceled`, it was canceled before the money left; `returned`, the money
 * left and came back (not claimed in time, reversed by the bank, refunded by the recipient).
 * `providerStatus` of a payout keeps the provider's own word.
 */
export type PayoutStatus = (typeof ITEMS)[number];
/** Every `PayoutStatus`. */
export const PayoutStatusItems: readonly [PayoutStatus, ...PayoutStatus[]] = ITEMS;
