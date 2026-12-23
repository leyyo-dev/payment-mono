import { HookSet, type SourceHook } from '@leyyo/core';

/**
 * The hook of the payout connections (`docs/hooks.md` of leyyo/common-mono): `opened` when a
 * connection opens, `closed` when it closes. Attached with `payouts.hook(...)`.
 */
export type PayoutHook = SourceHook;

/** The hooks attached with `payouts.hook(...)`; the base sends them its events. */
export const payoutHooks = new HookSet<PayoutHook>('payout', '@leyyo/payment-payout');
