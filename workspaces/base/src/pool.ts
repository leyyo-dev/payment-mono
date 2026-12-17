import {
  dataSourcePools,
  DeveloperError,
  type DataSourceClass,
  type DataSourcePool,
} from '@leyyo/core';
import type { PaymentBase } from './base.ts';
import { paymentHooks, type PaymentHook } from './hooks.ts';

/**
 * A class of payment connections, abstract ones included. Only its prototype and name are needed, so
 * classes with a protected constructor (every driver) fit too.
 */
export type PaymentBaseClass<D extends PaymentBase> = DataSourceClass<D>;

/**
 * The payment connections of the process, by name (the pool of `@leyyo/core`): `get` throws `leyyo.payment.not-found`, `leyyo.payment.wrong-class`; `hook(...)` takes
 * a `PaymentHook` or a transport. A read attaches the setups left without `.attach()` first.
 */
export type PaymentPool = DataSourcePool<PaymentBase, PaymentHook>;

/** The payment connections of the process: `payments.get('reports')`. */
export const payments: PaymentPool = dataSourcePools.create<PaymentBase, PaymentHook>({
  hooks: paymentHooks,
  resetKey: 'leyyo.payment.payments',
  errors: {
    notFound: (name) =>
      new DeveloperError('leyyo.payment.not-found', 'No payment connection of this name', {
        name,
        hint: 'Only the connections the application attached (or set up and built at start) are in the pool.',
        fix: `Attach it in the setup of the application: PaymentStripe.named('${name}').configure({ ... }).attach(), or ask for a name it has.`,
      }),
    wrongClass: (name, expected, found) =>
      new DeveloperError(
        'leyyo.payment.wrong-class',
        'The payment connection of this name is of another class',
        {
          name,
          expected,
          actual: found.constructor.name,
          hint: 'The pool holds one connection per name; the class asked for must be its driver class or a parent of it.',
          fix: `Ask for payments.get(${found.constructor.name}, '${name}'), or attach a ${expected} under another name.`,
        },
      ),
    duplicateName: (connection) =>
      new DeveloperError(
        'leyyo.payment.duplicate-name',
        'A payment connection of this name is already attached',
        {
          name: connection.name,
          hint: 'Names are unique in the pool; a second connection of one name would hide the first.',
          fix: "Give each connection its own name: PaymentStripe.named('reports').configure({ ... }), or attach the setup once.",
        },
      ),
  },
});
