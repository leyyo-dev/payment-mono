// samet-define:literal
const ITEMS = ['automatic', 'manual'] as const;
/**
 * When the money of a payment is taken: `automatic`, as soon as the customer authorized it, or
 * `manual`, held until `capture` (or released by `cancel`).
 */
export type PaymentCaptureMode = (typeof ITEMS)[number];
/** The capture modes of a payment. */
export const PaymentCaptureModeItems: readonly [PaymentCaptureMode, ...PaymentCaptureMode[]] =
  ITEMS;
