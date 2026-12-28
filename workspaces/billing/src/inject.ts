import { builtin, connections, registry } from '@leyyo/core';
import type { BillingBase } from './base.ts';
import { billings, type BillingBaseClass } from './pool.ts';
import { FQN } from './leyyo/namespace.ts';

/** What `@InjectBilling` was given. */
interface InjectBillingOptions {
  readonly cls?: BillingBaseClass<BillingBase>;
  readonly name?: string;
}

const injectBillingDef = builtin(FQN.of('InjectBilling'), () =>
  registry.define<InjectBillingOptions, 'accessor'>({
    fqn: FQN.of('InjectBilling'),
    targets: ['accessor'],
    category: 'di',
    tags: ['billing'],
    replace: ({ cls, name }) => ({
      get(this: object): BillingBase {
        const connection = cls === undefined ? billings.get(name) : billings.get(cls, name);
        // The class that injects it uses it (`usedBy` of /infra/ready).
        connections.find('billing', connection.name)?.use(this.constructor.name);
        return connection;
      },
    }),
  }),
);

/** The accessor decorator of `@InjectBilling`. */
type BillingAccessorDecorator<T> = <This>(
  target: ClassAccessorDecoratorTarget<This, T>,
  context: ClassAccessorDecoratorContext<This, T>,
) => ClassAccessorDecoratorResult<This, T>;

/**
 * Injects a billing connection of the pool, read on every access, so the order of setup and
 * bootstrap does not matter: `@InjectBilling('eu') accessor billing!: BillingBase`, typed with
 * `@InjectBilling(BillingStripe, 'eu') accessor stripe!: BillingStripe`. Without a name it is
 * `main`; a missing connection, or one of another class, throws on access.
 */
export const InjectBilling = injectBillingDef.factory(
  <D extends BillingBase = BillingBase>(
    clsOrName?: BillingBaseClass<D> | string,
    name?: string,
  ): BillingAccessorDecorator<D> => {
    const options: InjectBillingOptions =
      typeof clsOrName === 'string'
        ? { name: clsOrName }
        : clsOrName === undefined
          ? {}
          : { cls: clsOrName, ...(name === undefined ? {} : { name }) };
    return injectBillingDef.decorate(options) as unknown as BillingAccessorDecorator<D>;
  },
);
