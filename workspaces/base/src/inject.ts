import { builtin, connections, registry } from '@leyyo/core';
import type { PaymentBase } from './base.ts';
import { payments, type PaymentBaseClass } from './pool.ts';
import { FQN } from './leyyo/namespace.ts';

/** What `@InjectPayment` was given. */
interface InjectPaymentOptions {
  readonly cls?: PaymentBaseClass<PaymentBase>;
  readonly name?: string;
}

const injectPaymentDef = builtin(FQN.of('InjectPayment'), () =>
  registry.define<InjectPaymentOptions, 'accessor'>({
    fqn: FQN.of('InjectPayment'),
    targets: ['accessor'],
    category: 'di',
    tags: ['payment'],
    replace: ({ cls, name }) => ({
      get(this: object): PaymentBase {
        const connection = cls === undefined ? payments.get(name) : payments.get(cls, name);
        // The class that injects it uses it (`usedBy` of /infra/ready).
        connections.find('payment', connection.name)?.use(this.constructor.name);
        return connection;
      },
    }),
  }),
);

/** The accessor decorator of `@InjectPayment`. */
type PaymentAccessorDecorator<T> = <This>(
  target: ClassAccessorDecoratorTarget<This, T>,
  context: ClassAccessorDecoratorContext<This, T>,
) => ClassAccessorDecoratorResult<This, T>;

/**
 * Injects a payment connection of the pool, read on every access, so the order of setup and
 * bootstrap does not matter: `@InjectPayment('refunds') accessor refunds!: PaymentBase`, typed with
 * `@InjectPayment(PaymentStripe, 'refunds') accessor stripe!: PaymentStripe`. Without a name it is
 * `main`; a missing connection, or one of another class, throws on access.
 */
export const InjectPayment = injectPaymentDef.factory(
  <D extends PaymentBase = PaymentBase>(
    clsOrName?: PaymentBaseClass<D> | string,
    name?: string,
  ): PaymentAccessorDecorator<D> => {
    const options: InjectPaymentOptions =
      typeof clsOrName === 'string'
        ? { name: clsOrName }
        : clsOrName === undefined
          ? {}
          : { cls: clsOrName, ...(name === undefined ? {} : { name }) };
    return injectPaymentDef.decorate(options) as unknown as PaymentAccessorDecorator<D>;
  },
);
