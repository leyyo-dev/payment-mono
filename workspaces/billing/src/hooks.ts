import { HookSet, type SourceHook } from '@leyyo/core';

/**
 * The hook of the billing connections (`docs/hooks.md` of leyyo/common-mono): `opened` when a
 * connection opens, `closed` when it closes. Attached with `billings.hook(...)`.
 */
export type BillingHook = SourceHook;

/** The hooks attached with `billings.hook(...)`; the base sends them its events. */
export const billingHooks = new HookSet<BillingHook>('billing', '@leyyo/billing');
