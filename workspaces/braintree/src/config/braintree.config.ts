import { Config, Field, Sealed, Secret, TransportInsecureConfig } from '@leyyo/core';
import type { PaymentOptions } from '@leyyo/payment';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentBraintreeConfig`, its token in `.configure(...)`. */
export const PAYMENT_BRAINTREE_CONFIG = FQN.of('PaymentBraintreeConfig');

/** The address of Braintree's production GraphQL API when the options give none. */
export const PAYMENT_BRAINTREE_BASE_URL = 'https://payments.braintree-api.com';

/** The address of Braintree's sandbox GraphQL API. */
export const PAYMENT_BRAINTREE_SANDBOX_URL = 'https://payments.sandbox.braintree-api.com';

/** The `Braintree-Version` of every request when the options give none. */
export const PAYMENT_BRAINTREE_VERSION = '2019-01-01';

/** The options of a Braintree connection: an API key pair and the merchant account. */
export interface PaymentBraintreeOptions extends PaymentOptions {
  /** The public key of the API key pair, the user of Basic authentication. */
  readonly publicKey: string;
  /** The private key of the pair. */
  readonly privateKey: string;
  /**
   * The ISO 4217 currency of the merchant account: Braintree charges in the account's currency
   * whatever the request says, so a request in another currency is refused. Checked against the
   * merchant account when the connection opens.
   */
  readonly currency: string;
  /** The merchant account of the transactions; the gateway's default when missing. */
  readonly merchantAccountId?: string | undefined;
  /**
   * The merchant accounts of the other currencies, by their ISO 4217 code:
   * `{ USD: 'velo_usd', GBP: 'velo_gbp' }`, or the same as the text of the environment
   * (`USD:velo_usd,GBP:velo_gbp`). A payment in one of them is charged on its account; `currency`
   * and `merchantAccountId` stay the default pair, and a currency outside both is refused. Each
   * account's currency is checked when the connection opens.
   */
  readonly merchantAccounts?: Readonly<Record<string, string>> | string | undefined;
  /** `Braintree-Version` of every request (`YYYY-MM-DD`); `2019-01-01` when missing. */
  readonly apiVersion?: string | undefined;
  /**
   * The address of the API: `https://payments.braintree-api.com` when missing,
   * `https://payments.sandbox.braintree-api.com` for the sandbox.
   */
  readonly baseUrl?: string | undefined;
}

/**
 * The config of a Braintree connection, `PAYMENT_BRAINTREE_*`, read only when a connection uses
 * it (`.configure(PAYMENT_BRAINTREE_CONFIG)`). The driver uses no SDK, so there are no aliases.
 */
@Config(PAYMENT_BRAINTREE_CONFIG, { prefix: 'PAYMENT_BRAINTREE', onDemand: true })
export class PaymentBraintreeConfig implements PaymentBraintreeOptions {
  /** `PAYMENT_BRAINTREE_PUBLIC_KEY`: the public key of the API key pair. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  publicKey!: string;
  /** `PAYMENT_BRAINTREE_PRIVATE_KEY`: the private key of the pair. */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  privateKey!: string;
  /** `PAYMENT_BRAINTREE_CURRENCY`: the currency of the merchant account. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  currency!: string;
  /** `PAYMENT_BRAINTREE_MERCHANT_ACCOUNT_ID`: the merchant account of the transactions. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  merchantAccountId: string | undefined;
  /**
   * `PAYMENT_BRAINTREE_MERCHANT_ACCOUNTS`: the merchant accounts of the other currencies,
   * `USD:velo_usd,GBP:velo_gbp`.
   */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  merchantAccounts: string | undefined;
  /** `PAYMENT_BRAINTREE_API_VERSION`: `Braintree-Version`; `2019-01-01` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  apiVersion: string | undefined;
  /** `PAYMENT_BRAINTREE_BASE_URL`: the address of the API; production when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** `PAYMENT_BRAINTREE_CALL_TIMEOUT_MS`: how long one call may take; 1 minute when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  /**
   * `PAYMENT_BRAINTREE_EAGER`: the connection opens at start; off when missing (it opens on its first
   * operation). `PAYMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `PAYMENT_BRAINTREE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
