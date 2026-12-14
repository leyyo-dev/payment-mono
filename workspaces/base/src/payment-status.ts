// leyyo-define:literal
const ITEMS = [
  'requires-action',
  'pending',
  'authorized',
  'succeeded',
  'canceled',
  'expired',
  'failed',
  'refunded',
  'partially-refunded',
] as const;
/**
 * Where a payment stands, the same for every provider: `requires-action` (the customer has to do
 * something: pay on a hosted page, pass 3-D Secure, pick a payment method), `pending` (the provider
 * or the bank is still working on it), `authorized` (the money is held and waits for `capture`),
 * `succeeded` (the money was taken), `canceled` (voided or abandoned before the money was taken),
 * `expired` (the customer did not finish in time), `failed` (declined or refused), `refunded`
 * (everything taken was given back) and `partially-refunded` (a part of it was).
 * @see EMV 3-D Secure
 * @see PSD2 SCA
 */
export type PaymentStatus = (typeof ITEMS)[number];
/** The statuses of a payment. */
export const PaymentStatusItems: readonly [PaymentStatus, ...PaymentStatus[]] = ITEMS;
