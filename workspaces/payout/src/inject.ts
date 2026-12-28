import { builtin, connections, registry } from '@leyyo/core';
import type { PayoutBase } from './base.ts';
import { payouts, type PayoutBaseClass } from './pool.ts';
import { FQN } from './leyyo/namespace.ts';

/** What `@InjectPayout` was given. */
interface InjectPayoutOptions {
  readonly cls?: PayoutBaseClass<PayoutBase>;
  readonly name?: string;
}

const injectPayoutDef = builtin(FQN.of('InjectPayout'), () =>
  registry.define<InjectPayoutOptions, 'accessor'>({
    fqn: FQN.of('InjectPayout'),
    targets: ['accessor'],
    category: 'di',
    tags: ['payout'],
    replace: ({ cls, name }) => ({
      get(this: object): PayoutBase {
        const connection = cls === undefined ? payouts.get(name) : payouts.get(cls, name);
        // The class that injects it uses it (`usedBy` of /infra/ready).
        connections.find('payout', connection.name)?.use(this.constructor.name);
        return connection;
      },
    }),
  }),
);

/** The accessor decorator of `@InjectPayout`. */
type PayoutAccessorDecorator<T> = <This>(
  target: ClassAccessorDecoratorTarget<This, T>,
  context: ClassAccessorDecoratorContext<This, T>,
) => ClassAccessorDecoratorResult<This, T>;

/**
 * Injects a payout connection of the pool, read on every access, so the order of setup and
 * bootstrap does not matter: `@InjectPayout('vendors') accessor vendors!: PayoutBase`, typed with
 * `@InjectPayout(PayoutPaypal, 'vendors') accessor paypal!: PayoutPaypal`. Without a name it is
 * `main`; a missing connection, or one of another class, throws on access.
 */
export const InjectPayout = injectPayoutDef.factory(
  <D extends PayoutBase = PayoutBase>(
    clsOrName?: PayoutBaseClass<D> | string,
    name?: string,
  ): PayoutAccessorDecorator<D> => {
    const options: InjectPayoutOptions =
      typeof clsOrName === 'string'
        ? { name: clsOrName }
        : clsOrName === undefined
          ? {}
          : { cls: clsOrName, ...(name === undefined ? {} : { name }) };
    return injectPayoutDef.decorate(options) as unknown as PayoutAccessorDecorator<D>;
  },
);
