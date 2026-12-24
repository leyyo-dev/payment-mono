import {
  dataSourcePools,
  DeveloperError,
  type DataSourceClass,
  type DataSourcePool,
} from '@leyyo/core';
import type { BillingBase } from './base.ts';
import { billingHooks, type BillingHook } from './hooks.ts';

/**
 * A class of billing connections, abstract ones included. Only its prototype and name are needed, so
 * classes with a protected constructor (every driver) fit too.
 */
export type BillingBaseClass<D extends BillingBase> = DataSourceClass<D>;

/**
 * The billing connections of the process, by name (the pool of `@leyyo/core`): `get` throws `leyyo.billing.not-found`, `leyyo.billing.wrong-class`; `hook(...)` takes
 * a `BillingHook` or a transport. A read attaches the setups left without `.attach()` first.
 */
export type BillingPool = DataSourcePool<BillingBase, BillingHook>;

/** The billing connections of the process: `billings.get('eu')`. */
export const billings: BillingPool = dataSourcePools.create<BillingBase, BillingHook>({
  hooks: billingHooks,
  resetKey: 'leyyo.billing.billings',
  errors: {
    notFound: (name) =>
      new DeveloperError('leyyo.billing.not-found', 'No billing connection of this name', {
        name,
        hint: 'Only the connections the application attached (or set up and built at start) are in the pool.',
        fix: `Attach it in the setup of the application: BillingStripe.named('${name}').configure({ ... }).attach(), or ask for a name it has.`,
      }),
    wrongClass: (name, expected, found) =>
      new DeveloperError(
        'leyyo.billing.wrong-class',
        'The billing connection of this name is of another class',
        {
          name,
          expected,
          actual: found.constructor.name,
          hint: 'The pool holds one connection per name; the class asked for must be its driver class or a parent of it.',
          fix: `Ask for billings.get(${found.constructor.name}, '${name}'), or attach a ${expected} under another name.`,
        },
      ),
    duplicateName: (connection) =>
      new DeveloperError(
        'leyyo.billing.duplicate-name',
        'A billing connection of this name is already attached',
        {
          name: connection.name,
          hint: 'Names are unique in the pool; a second connection of one name would hide the first.',
          fix: "Give each connection its own name: BillingStripe.named('eu').configure({ ... }), or attach the setup once.",
        },
      ),
  },
});
