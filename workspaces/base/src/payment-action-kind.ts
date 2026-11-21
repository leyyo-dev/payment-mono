// samet-define:literal
const ITEMS = ['redirect', 'client'] as const;
/**
 * What the customer has to do for a payment in `requires-action`: `redirect`, open the provider's
 * page at `url` (a hosted page, 3-D Secure, a wallet), or `client`, finish it in the browser or the
 * app with the provider's own component and the `token` it was given (Stripe's client secret,
 * Adyen's session data).
 */
export type PaymentActionKind = (typeof ITEMS)[number];
/** The kinds of an action of the customer. */
export const PaymentActionKindItems: readonly [PaymentActionKind, ...PaymentActionKind[]] = ITEMS;
