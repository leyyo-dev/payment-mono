import { HookSet, type SourceHook } from '@leyyo/core';

/**
 * The hook of the payment connections (`docs/hooks.md` of leyyo/common-mono): `opened` when a
 * connection opens, `closed` when it closes. Attached with `payments.hook(...)`.
 */
export type PaymentHook = SourceHook;

/** The hooks attached with `payments.hook(...)`; the base sends them its events. */
export const paymentHooks = new HookSet<PaymentHook>('payment', '@leyyo/payment');
