import {
  dataSourcePools,
  DeveloperError,
  type DataSourceClass,
  type DataSourcePool,
} from '@leyyo/core';
import type { PayoutBase } from './base.ts';
import { payoutHooks, type PayoutHook } from './hooks.ts';

/**
 * A class of payout connections, abstract ones included. Only its prototype and name are needed, so
 * classes with a protected constructor (every driver) fit too.
 */
export type PayoutBaseClass<D extends PayoutBase> = DataSourceClass<D>;

/**
 * The payout connections of the process, by name (the pool of `@leyyo/core`): `get` throws `leyyo.payout.not-found`, `leyyo.payout.wrong-class`; `hook(...)` takes
 * a `PayoutHook` or a transport. A read attaches the setups left without `.attach()` first.
 */
export type PayoutPool = DataSourcePool<PayoutBase, PayoutHook>;

/** The payout connections of the process: `payouts.get('vendors')`. */
export const payouts: PayoutPool = dataSourcePools.create<PayoutBase, PayoutHook>({
  hooks: payoutHooks,
  resetKey: 'leyyo.payout.payouts',
  errors: {
    notFound: (name) =>
      new DeveloperError('leyyo.payout.not-found', 'No payout connection of this name', {
        name,
        hint: 'Only the connections the application attached (or set up and built at start) are in the pool.',
        fix: `Attach it in the setup of the application: PayoutPaypal.named('${name}').configure({ ... }).attach(), or ask for a name it has.`,
      }),
    wrongClass: (name, expected, found) =>
      new DeveloperError(
        'leyyo.payout.wrong-class',
        'The payout connection of this name is of another class',
        {
          name,
          expected,
          actual: found.constructor.name,
          hint: 'The pool holds one connection per name; the class asked for must be its driver class or a parent of it.',
          fix: `Ask for payouts.get(${found.constructor.name}, '${name}'), or attach a ${expected} under another name.`,
        },
      ),
    duplicateName: (connection) =>
      new DeveloperError(
        'leyyo.payout.duplicate-name',
        'A payout connection of this name is already attached',
        {
          name: connection.name,
          hint: 'Names are unique in the pool; a second connection of one name would hide the first.',
          fix: "Give each connection its own name: PayoutPaypal.named('vendors').configure({ ... }), or attach the setup once.",
        },
      ),
  },
});
