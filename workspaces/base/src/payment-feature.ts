// samet-define:literal
const ITEMS = [
  'create',
  'checkout',
  'get',
  'capture',
  'partial-capture',
  'cancel',
  'refund',
  'partial-refund',
  'verify',
] as const;
/**
 * What a driver can do: the operations of `PaymentBase` (`create`, `checkout`, `get`, `capture`,
 * `cancel`, `refund`, `verify`) and the partial forms of capture and refund (an `amount` below
 * the payment's). A connection answers `PaymentUnsupportedError` for the rest, before any call.
 */
export type PaymentFeature = (typeof ITEMS)[number];
/** The features of a payment driver. */
export const PaymentFeatureItems: readonly [PaymentFeature, ...PaymentFeature[]] = ITEMS;
