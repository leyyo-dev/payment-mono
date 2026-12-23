// leyyo-define:literal
const ITEMS = ['email', 'phone', 'account-id', 'bank-account', 'saved'] as const;
/**
 * How the recipient of a payout is named: `email`, an e-mail address (a PayPal account, or an
 * invitation to open one); `phone`, a phone number in E.164; `account-id`, the provider's own id
 * of the recipient's account (PayPal's payer id); `bank-account`, the holder's name, the account
 * number and the bank's code (an IFSC in India); `saved`, the id of a recipient kept at the
 * provider (a fund account of RazorpayX). A driver takes only the kinds of its provider
 * (`recipientKinds`).
 */
export type PayoutRecipientKind = (typeof ITEMS)[number];
/** Every `PayoutRecipientKind`. */
export const PayoutRecipientKindItems: readonly [PayoutRecipientKind, ...PayoutRecipientKind[]] =
  ITEMS;
