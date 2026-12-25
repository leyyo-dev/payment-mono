import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { paymentCurrencyTool, type PaymentAmount, type WireAmount } from '@leyyo/payment';
import {
  PAYOUT_CALL_TIMEOUT_MS,
  PayoutAuthenticationError,
  PayoutBase,
  PayoutConflictError,
  PayoutOutcomeUnknownError,
  PayoutProviderError,
  PayoutSetup,
  PayoutTimeoutError,
  type Payout,
  type PayoutErrorClass,
  type PayoutEvent,
  type PayoutHook,
  type PayoutOperation,
  type PayoutRecipientKind,
  type PayoutSettings,
  type PayoutStatus,
  type PayoutTransport,
  type WirePayoutCreate,
  type WirePayoutNotification,
} from '@leyyo/payment-payout';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
  type HttpResponse,
  oidcClientCredentials,
  OidcTokenRefusedError,
} from '@leyyo/http';
import {
  PAYOUT_PAYPAL_BASE_URL,
  PayoutPaypalConfig,
  type PayoutPaypalOptions,
} from './config/paypal.config.ts';

const DAY_MS = 86_400_000;

/** The setup of `PayoutPaypal`: `.configure(...)`, `.attach()`. */
export class PayoutPaypalSetup extends PayoutSetup<PayoutPaypal, PayoutPaypalOptions> {}

/** An amount of the Payouts API. */
interface PaypalMoney {
  readonly currency?: string;
  readonly value?: string;
}

/** The header of a payout batch. */
interface PaypalBatchHeader {
  readonly payout_batch_id?: string;
  readonly batch_status?: string;
  readonly amount?: PaypalMoney;
}

/** An item of a payout batch (`payout_batch_items`, `payout_item`), with what the driver reads. */
interface PaypalItem {
  readonly payout_item_id?: string;
  readonly payout_batch_id?: string;
  readonly transaction_status?: string;
  readonly payout_item_fee?: PaypalMoney;
  readonly payout_item?: { readonly amount?: PaypalMoney; readonly sender_item_id?: string };
  readonly errors?: { readonly name?: string } | null;
}

/** A payout batch: the answer of `POST` (its header only) and of `GET` (with its items). */
interface PaypalBatch {
  readonly batch_header?: PaypalBatchHeader;
  readonly items?: readonly PaypalItem[];
}

/** An event of a webhook: its resource is a payout item or a payout batch. */
interface PaypalEvent {
  readonly id?: string;
  readonly event_type?: string;
  readonly create_time?: string;
  readonly resource?: PaypalItem & PaypalBatch;
}

/** The body of PayPal's errors. */
interface PaypalError {
  readonly name?: string;
  readonly error?: string;
  readonly details?: readonly { readonly issue?: string }[];
}

/** `recipient_type` of an item, by the kind of the recipient. */
const RECIPIENT_TYPES: Readonly<Partial<Record<PayoutRecipientKind, string>>> = {
  email: 'EMAIL',
  phone: 'PHONE',
  'account-id': 'PAYPAL_ID',
};

/** `batch_status` of a batch whose item is not known yet. */
const BATCH_STATUSES: Readonly<Record<string, PayoutStatus>> = {
  PENDING: 'pending',
  PROCESSING: 'pending',
  SUCCESS: 'pending',
  DENIED: 'failed',
  CANCELED: 'canceled',
};

/**
 * `transaction_status` of an item. `UNCLAIMED` (the recipient has no PayPal account yet; the
 * money goes back after 30 days) and `ONHOLD` (under review) are still on their way; `RETURNED`,
 * `REFUNDED` and `REVERSED` gave the money back to the sender.
 */
const ITEM_STATUSES: Readonly<Record<string, PayoutStatus>> = {
  SUCCESS: 'succeeded',
  PENDING: 'pending',
  UNCLAIMED: 'pending',
  ONHOLD: 'pending',
  FAILED: 'failed',
  BLOCKED: 'failed',
  RETURNED: 'returned',
  REFUNDED: 'returned',
  REVERSED: 'returned',
};

/** The status an event of an item tells when its resource carries no `transaction_status`. */
const ITEM_EVENTS: Readonly<Record<string, PayoutStatus>> = {
  'PAYMENT.PAYOUTS-ITEM.SUCCEEDED': 'succeeded',
  'PAYMENT.PAYOUTS-ITEM.UNCLAIMED': 'pending',
  'PAYMENT.PAYOUTS-ITEM.HELD': 'pending',
  'PAYMENT.PAYOUTS-ITEM.FAILED': 'failed',
  'PAYMENT.PAYOUTS-ITEM.BLOCKED': 'failed',
  'PAYMENT.PAYOUTS-ITEM.CANCELED': 'canceled',
  'PAYMENT.PAYOUTS-ITEM.RETURNED': 'returned',
  'PAYMENT.PAYOUTS-ITEM.REFUNDED': 'returned',
};

/**
 * The status an event of a batch tells. `PAYMENT.PAYOUTSBATCH.SUCCESS` tells none: the batch was
 * processed, its item may still be unclaimed or on hold.
 */
const BATCH_EVENTS: Readonly<Record<string, PayoutStatus>> = {
  'PAYMENT.PAYOUTSBATCH.PROCESSING': 'pending',
  'PAYMENT.PAYOUTSBATCH.DENIED': 'failed',
};

/** The currencies PayPal takes without decimals, unlike ISO 4217 for two of them. */
const WHOLE_CURRENCIES: ReadonlySet<string> = new Set(['HUF', 'JPY', 'TWD']);

/** The link of a payout batch in an error of PayPal, with the batch's id. */
const BATCH_LINK = /\/v1\/payments\/payouts\/([A-Za-z0-9_-]+)"/;

/** An error of PayPal that names a repeated `sender_batch_id`. */
const DUPLICATE_BATCH = /sender_batch_id[^"]*(already|duplicate)|duplicate[^"]*sender_batch_id/i;

/** The headers PayPal signs a notification with, by their field of `verify-webhook-signature`. */
const SIGNATURE_HEADERS = {
  auth_algo: 'paypal-auth-algo',
  cert_url: 'paypal-cert-url',
  transmission_id: 'paypal-transmission-id',
  transmission_sig: 'paypal-transmission-sig',
  transmission_time: 'paypal-transmission-time',
} as const;

/**
 * PayPal Payouts over its Payouts API v1 through `HttpClient` of `@leyyo/http`, without the SDK:
 * an OAuth token of the client-credentials grant as a bearer token. A payout is a batch of one
 * item (`POST /v1/payments/payouts`): its id is the batch's (`payout_batch_id`), which `get`
 * reads with its item (`GET /v1/payments/payouts/{id}`) and an event names. The idempotency key
 * is `sender_batch_id` (PayPal refuses one used in the last 30 days) and `PayPal-Request-Id`; the
 * reference is the item's `sender_item_id`.
 * @see https://developer.paypal.com/docs/api/payments.payouts-batch/v1/
 */
export class PayoutPaypal extends PayoutBase<HttpClient, PayoutPaypalOptions> {
  readonly recipientKinds: readonly PayoutRecipientKind[] = ['email', 'phone', 'account-id'];

  /** PayPal refuses a `sender_batch_id` it saw in the last 30 days. */
  override readonly keyLifetimesMs: Readonly<Partial<Record<PayoutOperation, number>>> = {
    create: 30 * DAY_MS,
  };

  /** The setup of a PayPal Payouts connection; `main` without a name. */
  static create(name?: string): PayoutPaypalSetup {
    return new PayoutPaypalSetup(
      name,
      (settings, n, _library, hooks) => new PayoutPaypal(n, settings, hooks),
      PayoutPaypalConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PayoutSettings<PayoutPaypalOptions, PayoutPaypalOptions>,
    hooks: HookSet<PayoutHook> | undefined,
  ) {
    super('paypal', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PayoutPaypalOptions): readonly PayoutTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client and its token provider; makes no call.
   * @throws {DeveloperError} `leyyo.payout.paypal.missing-credentials`.
   */
  protected open(): Promise<HttpClient> {
    const { clientId, clientSecret, baseUrl, callTimeoutMs } = this.resolved();
    if (clientId === '' || clientSecret === '') {
      throw new DeveloperError(
        'leyyo.payout.paypal.missing-credentials',
        'A PayPal Payouts connection needs the client id and the secret of a REST app',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'PayPal gives an OAuth token for the client id and the secret of a REST app (client credentials); the app needs the Payouts feature.',
          fix: 'Give PAYOUT_PAYPAL_CLIENT_ID and PAYOUT_PAYPAL_CLIENT_SECRET from the app in the developer dashboard.',
        },
      );
    }
    const base = (baseUrl ?? PAYOUT_PAYPAL_BASE_URL).replace(/\/+$/, '');
    const timeoutMs = callTimeoutMs ?? PAYOUT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'paypal-payouts',
        baseUrl: base,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        tokenProvider: oidcClientCredentials({
          tokenUrl: `${base}/v1/oauth2/token`,
          clientId,
          clientSecret,
        }),
        // 0 leaves the time to the client's provider.
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    );
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  /**
   * `POST /v1/payments/payouts` with one item. PayPal answers the header of the batch only
   * (`PENDING` once it passed the first checks), so the payout comes back `pending` with the
   * amount and the reference that were asked. A key PayPal saw before answers the payout of the
   * first call.
   * @throws {PayoutInvalidError} `amount` for a fraction of HUF, JPY or TWD.
   */
  protected async createPayout(
    native: HttpClient,
    wire: WirePayoutCreate,
    signal: AbortSignal,
  ): Promise<Payout> {
    const { emailSubject } = this.resolved();
    const { amount, recipient, reference, note, idempotencyKey } = wire;
    const body = {
      sender_batch_header: {
        sender_batch_id: idempotencyKey,
        ...(emailSubject === undefined ? {} : { email_subject: emailSubject }),
      },
      items: [
        {
          recipient_type: RECIPIENT_TYPES[recipient.kind],
          amount: this._moneyFor(amount),
          receiver: recipient.value,
          sender_item_id: reference,
          ...(note === undefined ? {} : { note }),
        },
      ],
    };
    let answer: HttpResponse<PaypalBatch>;
    try {
      answer = await native.post<PaypalBatch>('v1/payments/payouts', body, {
        headers: { 'PayPal-Request-Id': idempotencyKey },
        signal,
        retry: false,
      });
    } catch (e) {
      const duplicate = this._duplicateOf(e);
      if (duplicate === undefined) {
        throw e;
      }
      return this._firstPayout(native, wire, duplicate, e, signal);
    }
    const header = answer.body.batch_header;
    const id = header?.payout_batch_id;
    const status = header?.batch_status;
    if (id === undefined || status === undefined) {
      throw new PayoutProviderError({ connection: this.name, driver: this.tech, op: 'create' });
    }
    return {
      id,
      status: BATCH_STATUSES[status] ?? 'pending',
      providerStatus: status,
      amount: { value: amount.value, currency: amount.currency },
      reference,
    };
  }

  /**
   * What PayPal's refusal of a repeated `sender_batch_id` says: the id of the first batch, which
   * the error links; `{}` when it names the duplicate without a link; `undefined` for any other
   * error. PayPal documents the link but not its place in the body, so it is looked for in all of it.
   */
  private _duplicateOf(e: unknown): { readonly payoutId?: string } | undefined {
    const status = e instanceof BaseError ? this.statusOf(e) : undefined;
    if (!(e instanceof BaseError) || status === undefined || status < 400 || status >= 500) {
      return undefined;
    }
    const text = JSON.stringify(e.sensitive['body'] ?? '');
    const payoutId = BATCH_LINK.exec(text)?.[1];
    if (payoutId !== undefined) {
      return { payoutId };
    }
    return DUPLICATE_BATCH.test(text) ? {} : undefined;
  }

  /**
   * The payout an earlier call with the same key made, read from PayPal: a repeated `create`
   * answers it instead of paying again.
   * @throws {PayoutConflictError} when it is another payout (another amount or reference);
   * {PayoutOutcomeUnknownError} when it cannot be read, with its `payoutId` when PayPal linked it.
   */
  private async _firstPayout(
    native: HttpClient,
    wire: WirePayoutCreate,
    { payoutId }: { readonly payoutId?: string },
    cause: unknown,
    signal: AbortSignal,
  ): Promise<Payout> {
    const params = {
      connection: this.name,
      driver: this.tech,
      op: 'create',
      reason: 'duplicate',
      ...(payoutId === undefined ? {} : { payoutId }),
    };
    if (payoutId === undefined) {
      throw PayoutOutcomeUnknownError.from(cause, params);
    }
    let first: Payout;
    try {
      first = await this.readPayout(native, payoutId, signal);
    } catch (e) {
      throw PayoutOutcomeUnknownError.from(e, params);
    }
    const { amount, reference } = wire;
    if (
      (first.reference !== undefined && first.reference !== reference) ||
      (first.amount !== undefined &&
        (first.amount.value !== amount.value || first.amount.currency !== amount.currency))
    ) {
      throw PayoutConflictError.from(cause, params);
    }
    return { amount: { value: amount.value, currency: amount.currency }, reference, ...first };
  }

  /**
   * `GET /v1/payments/payouts/{id}`: the batch with its one item, whose `transaction_status` is
   * where the payout stands; until PayPal lists the item, the status of the batch.
   * @throws {PayoutProviderError} for an answer without an id or a status.
   */
  protected async readPayout(
    native: HttpClient,
    payoutId: string,
    signal: AbortSignal,
  ): Promise<Payout> {
    const { body } = await native.get<PaypalBatch>(
      `v1/payments/payouts/${encodeURIComponent(payoutId)}`,
      { signal, retry: false },
    );
    const header = body.batch_header;
    const item = body.items?.[0];
    const id = header?.payout_batch_id;
    const providerStatus = item?.transaction_status ?? header?.batch_status;
    if (id === undefined || providerStatus === undefined) {
      throw new PayoutProviderError({ connection: this.name, driver: this.tech, op: 'get' });
    }
    const status =
      item?.transaction_status === undefined
        ? BATCH_STATUSES[providerStatus]
        : ITEM_STATUSES[providerStatus];
    const amount = this._amountOf(item?.payout_item?.amount ?? header?.amount);
    const fee = this._amountOf(item?.payout_item_fee);
    const reference = item?.payout_item?.sender_item_id;
    const failure = item?.errors?.name;
    return {
      id,
      status: status ?? 'pending',
      providerStatus,
      ...(amount === undefined ? {} : { amount }),
      ...(fee === undefined ? {} : { fee }),
      ...(reference === undefined ? {} : { reference }),
      ...(failure === undefined ? {} : { failure }),
    };
  }

  /**
   * Has PayPal confirm a notification (`POST /v1/notifications/verify-webhook-signature`), with
   * its five `PAYPAL-*` headers, the webhook's id and the event exactly as it came.
   * @throws {DeveloperError} `leyyo.payout.paypal.missing-webhook-id`.
   */
  protected async verifyNotification(
    native: HttpClient,
    wire: WirePayoutNotification,
    signal: AbortSignal,
  ): Promise<readonly PayoutEvent[]> {
    const { webhookId } = this.resolved();
    if (webhookId === undefined || webhookId === '') {
      throw new DeveloperError(
        'leyyo.payout.paypal.missing-webhook-id',
        'Verifying a PayPal notification needs the id of the webhook',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'PayPal signs every notification for one webhook of the app; its id is part of what is verified.',
          fix: 'Give PAYOUT_PAYPAL_WEBHOOK_ID, the id of the webhook in the app of the developer dashboard.',
        },
      );
    }
    const fields: string[] = [];
    for (const [field, header] of Object.entries(SIGNATURE_HEADERS)) {
      const value = wire.headers[header] ?? this.unverified('no-signature');
      fields.push(`${JSON.stringify(field)}:${JSON.stringify(value)}`);
    }
    let event: PaypalEvent;
    try {
      event = JSON.parse(wire.text) as PaypalEvent;
    } catch {
      return this.unverified('body');
    }
    // The event goes back as it came: a parsed and printed copy would not match the signature.
    const body = `{${fields.join(',')},"webhook_id":${JSON.stringify(webhookId)},"webhook_event":${wire.text}}`;
    const { body: answer } = await native.post<{ verification_status?: string } | undefined>(
      'v1/notifications/verify-webhook-signature',
      body,
      { headers: { 'Content-Type': 'application/json' }, signal, retry: false },
    );
    if (answer?.verification_status !== 'SUCCESS') {
      this.unverified('signature');
    }
    return [this._eventOf(event)];
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const answer = (e.sensitive['body'] ?? {}) as PaypalError;
    return (
      answer.details?.find((d) => typeof d.issue === 'string')?.issue ?? answer.name ?? answer.error
    );
  }

  protected errorClassOf(e: unknown): PayoutErrorClass | undefined {
    // The signal of the call ran out, or the client's own limit.
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientCanceledError) {
      return PayoutTimeoutError;
    }
    if (e instanceof HttpClientNetworkError) {
      return this.classOfNetwork(e);
    }
    if (e instanceof OidcTokenRefusedError) {
      return PayoutAuthenticationError;
    }
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /**
   * An amount as PayPal takes it: whole numbers for HUF, JPY and TWD, decimals otherwise.
   * @throws {PayoutInvalidError} `amount` for a fraction of HUF, JPY or TWD.
   */
  private _moneyFor(amount: WireAmount): { currency: string; value: string } {
    const { currency } = amount;
    const digits = WHOLE_CURRENCIES.has(currency) ? 0 : amount.exponent;
    const value = paymentCurrencyTool.rescale(amount.value, amount.exponent, digits);
    if (value === undefined) {
      this.refuse('create', 'amount');
    }
    return { currency, value: paymentCurrencyTool.toDecimal(value, currency, digits) };
  }

  /** An amount of PayPal in ISO 4217 minor units; `undefined` when it cannot be read. */
  private _amountOf(money: PaypalMoney | undefined): PaymentAmount | undefined {
    const currency = money?.currency;
    if (currency === undefined || money?.value === undefined) {
      return undefined;
    }
    const value = paymentCurrencyTool.toMinor(money.value, currency);
    return value === undefined ? undefined : { value, currency };
  }

  /**
   * An event of a webhook: of a payout item (its `transaction_status`, else what the event's
   * name tells) or of a batch; any other event keeps its type only. The payout is named by the
   * id of its batch, as `create` answered it.
   */
  private _eventOf(event: PaypalEvent): PayoutEvent {
    const type = event.event_type ?? 'unknown';
    const { resource } = event;
    const occurredAt = event.create_time === undefined ? undefined : new Date(event.create_time);
    const base = {
      ...(event.id === undefined ? {} : { id: event.id }),
      type,
      ...(occurredAt === undefined || Number.isNaN(occurredAt.getTime()) ? {} : { occurredAt }),
    };
    if (type.startsWith('PAYMENT.PAYOUTSBATCH.')) {
      const payoutId = resource?.batch_header?.payout_batch_id;
      const status = BATCH_EVENTS[type];
      return {
        ...base,
        ...(payoutId === undefined ? {} : { payoutId }),
        ...(status === undefined ? {} : { status }),
      };
    }
    if (!type.startsWith('PAYMENT.PAYOUTS-ITEM.')) {
      return base;
    }
    const payoutId = resource?.payout_batch_id;
    const status = ITEM_STATUSES[resource?.transaction_status ?? ''] ?? ITEM_EVENTS[type];
    const amount = this._amountOf(resource?.payout_item?.amount);
    const reference = resource?.payout_item?.sender_item_id;
    const failure = resource?.errors?.name;
    return {
      ...base,
      ...(payoutId === undefined ? {} : { payoutId }),
      ...(status === undefined ? {} : { status }),
      ...(amount === undefined ? {} : { amount }),
      ...(reference === undefined ? {} : { reference }),
      ...(failure === undefined ? {} : { failure }),
    };
  }
}
