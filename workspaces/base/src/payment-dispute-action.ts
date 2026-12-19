// leyyo-define:literal
const ITEMS = ['accept', 'contest'] as const;
/**
 * How a dispute is answered: `accept` (the merchant gives the money back and the dispute is
 * lost, without a fight) or `contest` (the merchant sends its evidence and the bank decides).
 */
export type PaymentDisputeAction = (typeof ITEMS)[number];
/** The answers to a dispute. */
export const PaymentDisputeActionItems: readonly [PaymentDisputeAction, ...PaymentDisputeAction[]] =
  ITEMS;
