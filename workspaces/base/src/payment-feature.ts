// leyyo-define:literal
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
  'get-dispute',
  'answer-dispute',
  'saved-customers',
  'saved-methods',
  'splits',
  'release-split',
  'hold-split',
] as const;
/**
 * What a driver can do: the operations of `PaymentBase` (`create`, `checkout`, `get`, `capture`,
 * `cancel`, `refund`, `verify`) and the partial forms of capture and refund (an `amount` below
 * the payment's), reading and answering a dispute (`get-dispute`, `answer-dispute`), the
 * provider's own customers (`saved-customers`: `saveCustomer`, `deleteCustomer`) and their saved
 * payment methods (`saved-methods`: `saveMethod`, `listMethods`, `deleteMethod`), sharing a
 * payment among sellers (`splits`: the `splits` of an order, a capture and a refund), paying out
 * a seller's share the provider holds (`release-split`: `releaseSplit`) and taking that back before
 * its payout (`hold-split`: `holdSplit`). A connection answers `PaymentUnsupportedError` for the
 * rest, before any call.
 */
export type PaymentFeature = (typeof ITEMS)[number];
/** The features of a payment driver. */
export const PaymentFeatureItems: readonly [PaymentFeature, ...PaymentFeature[]] = ITEMS;
