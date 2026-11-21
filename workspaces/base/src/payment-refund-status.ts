// leyyo-define:literal
const ITEMS = ['pending', 'succeeded', 'failed', 'canceled'] as const;
/**
 * Where a refund stands: `pending` (the provider took it and the money is on its way back),
 * `succeeded` (it was given back), `failed` (the provider or the bank could not give it back) and
 * `canceled` (it was stopped before it was given back).
 */
export type PaymentRefundStatus = (typeof ITEMS)[number];
/** The statuses of a refund. */
export const PaymentRefundStatusItems: readonly [PaymentRefundStatus, ...PaymentRefundStatus[]] =
  ITEMS;
