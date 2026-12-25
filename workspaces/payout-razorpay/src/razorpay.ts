import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import { paymentCurrencyTool, type PaymentAmount, type PaymentKeyLookup } from '@leyyo/payment';
import {
  PAYOUT_CALL_TIMEOUT_MS,
  PayoutAuthenticationError,
  PayoutBase,
  PayoutConflictError,
  PayoutNotFoundError,
  PayoutProviderError,
  PayoutQuotaError,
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
  type WireRecipient,
  type PayoutMade,
} from '@leyyo/payment-payout';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  PAYOUT_RAZORPAY_BASE_URL,
  PAYOUT_RAZORPAY_MODE,
  PAYOUT_RAZORPAY_PURPOSE,
  PayoutRazorpayConfig,
  type PayoutRazorpayOptions,
} from './config/razorpay.config.ts';

/** The setup of `PayoutRazorpay`: `.configure(...)`, `.attach()`. */
export class PayoutRazorpaySetup extends PayoutSetup<PayoutRazorpay, PayoutRazorpayOptions> {}

/** A payout of RazorpayX, with what the driver reads. */
interface RazorpayPayout {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: number;
  readonly currency?: string;
  readonly fees?: number | null;
  readonly reference_id?: string | null;
  /** An empty list when there are none. */
  readonly notes?: Readonly<Record<string, unknown>> | readonly unknown[] | null;
  readonly status_details?: { readonly reason?: string | null } | null;
}

/** An event of a webhook. */
interface RazorpayEvent {
  readonly event?: string;
  readonly created_at?: number;
  readonly payload?: { readonly payout?: { readonly entity?: RazorpayPayout } };
}

/** The body of Razorpay's errors. */
interface RazorpayError {
  readonly error?: { readonly code?: string; readonly description?: string };
}

/** The largest page of RazorpayX, and how many a lookup reads. */
const LIST_PAGE = 100;
const MAX_LIST_PAGES = 20;

/**
 * The states of a payout. `queued` (waits for balance), `pending` (waits for an approval),
 * `scheduled` and `processing` are on their way; `reversed` gave the money back after it left.
 */
const STATUSES: Readonly<Record<string, PayoutStatus>> = {
  queued: 'pending',
  pending: 'pending',
  scheduled: 'pending',
  processing: 'pending',
  processed: 'succeeded',
  reversed: 'returned',
  cancelled: 'canceled',
  rejected: 'failed',
  failed: 'failed',
};

/** The statuses whose `status_details.reason` says why the payout did not arrive. */
const UNPAID: ReadonlySet<PayoutStatus> = new Set(['failed', 'returned', 'canceled']);

/** The only currency of RazorpayX. */
const CURRENCY = 'INR';
/** The smallest payout: 100 paise. */
const MIN_AMOUNT = 100;
/** A narration: up to 30 letters, digits and spaces. */
const NARRATION = /^[A-Za-z0-9 ]{1,30}$/;
/** An IFSC: 11 letters and digits. */
const IFSC = /^[A-Za-z0-9]{11}$/;
/** A name RazorpayX takes for the bank account (4 to 120) and for its contact (3 to 50). */
const MIN_NAME = 4;
const MAX_NAME = 50;

/**
 * RazorpayX over its Payouts API through `HttpClient` of `@leyyo/http`, without the SDK: Basic
 * authentication of the API key, `POST /v1/payouts` with `X-Payout-Idempotency` (required by
 * RazorpayX; a call again with the key answers the first payout), `GET /v1/payouts/:id`. A payout
 * goes to a saved fund account (`saved`: its `fa_...` id) or to a bank account, for which the
 * composite form makes the contact and the fund account in the same call. The money leaves the
 * account of the options (`accountNumber`), in INR only, by the `mode` and for the `purpose` of
 * the connection.
 * @see https://razorpay.com/docs/api/x/payouts/
 */
export class PayoutRazorpay extends PayoutBase<HttpClient, PayoutRazorpayOptions> {
  readonly recipientKinds: readonly PayoutRecipientKind[] = ['saved', 'bank-account'];

  /** The setup of a RazorpayX connection; `main` without a name. */
  static create(name?: string): PayoutRazorpaySetup {
    return new PayoutRazorpaySetup(
      name,
      (settings, n, _library, hooks) => new PayoutRazorpay(n, settings, hooks),
      PayoutRazorpayConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PayoutSettings<PayoutRazorpayOptions, PayoutRazorpayOptions>,
    hooks: HookSet<PayoutHook> | undefined,
  ) {
    super('razorpay', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PayoutRazorpayOptions): readonly PayoutTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call.
   * @throws {DeveloperError} `leyyo.payout.razorpay.missing-key`,
   * `leyyo.payout.razorpay.missing-account`.
   */
  protected open(): Promise<HttpClient> {
    const { keyId, keySecret, accountNumber, baseUrl, callTimeoutMs } = this.resolved();
    if (!keyId.startsWith('rzp_') || keySecret === '') {
      throw new DeveloperError(
        'leyyo.payout.razorpay.missing-key',
        'A RazorpayX connection needs the Key ID and the Key Secret of an API key',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Razorpay takes Basic authentication of the Key ID (rzp_test_... or rzp_live_...) and its Key Secret.',
          fix: 'Give PAYOUT_RAZORPAY_KEY_ID=rzp_test_... and PAYOUT_RAZORPAY_KEY_SECRET from the Dashboard.',
        },
      );
    }
    if (accountNumber.trim() === '') {
      throw new DeveloperError(
        'leyyo.payout.razorpay.missing-account',
        'A RazorpayX connection needs the number of the account its payouts are paid from',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Every payout names the RazorpayX account the money leaves (account_number); it is not the account of the recipient.',
          fix: 'Give PAYOUT_RAZORPAY_ACCOUNT_NUMBER, the account number shown in the RazorpayX Dashboard.',
        },
      );
    }
    const timeoutMs = callTimeoutMs ?? PAYOUT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'razorpay-x',
        baseUrl: baseUrl ?? PAYOUT_RAZORPAY_BASE_URL,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        basicAuth: { user: keyId, password: keySecret },
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    );
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  /**
   * `POST /v1/payouts` with `X-Payout-Idempotency`: to `fund_account_id` of a saved recipient, or
   * with the composite `fund_account` of a bank account (its contact is the holder's name).
   * @throws {PayoutInvalidError} `currency` other than INR, `amount` below 100 paise, `note` that
   * is no narration (up to 30 letters, digits and spaces), `recipient` for a holder's name outside
   * 4 to 50 characters or a bank code that is no IFSC.
   */
  protected async createPayout(
    native: HttpClient,
    wire: WirePayoutCreate,
    signal: AbortSignal,
  ): Promise<Payout> {
    const { accountNumber, keySecret, mode, purpose, shouldQueueIfLowBalance } = this.resolved();
    const { amount, recipient, reference, note, idempotencyKey } = wire;
    if (amount.currency !== CURRENCY) {
      this.refuse('create', 'currency');
    }
    if (amount.value < MIN_AMOUNT) {
      this.refuse('create', 'amount');
    }
    if (note !== undefined && !NARRATION.test(note)) {
      this.refuse('create', 'note');
    }
    const key = this.markOf(wire);
    const body = {
      account_number: accountNumber,
      ...this._recipientFor(recipient),
      amount: amount.value,
      currency: CURRENCY,
      mode: mode ?? PAYOUT_RAZORPAY_MODE,
      purpose: purpose ?? PAYOUT_RAZORPAY_PURPOSE,
      ...(shouldQueueIfLowBalance === undefined
        ? {}
        : { queue_if_low_balance: shouldQueueIfLowBalance }),
      reference_id: reference,
      ...(note === undefined ? {} : { narration: note }),
      // So a repeat finds its own payout.
      notes: { payout_key: key, payout_to: this.recipientMarkOf(wire, keySecret) },
    };
    const made = await this.sendOnce(
      wire,
      'create',
      () => this._madeOf(native, wire, accountNumber, signal),
      async () => {
        const answer = await native.post<RazorpayPayout>('v1/payouts', body, {
          headers: { 'X-Payout-Idempotency': idempotencyKey },
          signal,
          retry: false,
        });
        return answer.body;
      },
      // No code names a key it knows with another body, only the text of its `400`.
      (e) => /idempoten/i.test(this._descriptionOf(e)),
    );
    return this._payoutOf(made, 'create');
  }

  /** The payout of the reference whose notes have the mark of the key, page after page. */
  private async _madeOf(
    native: HttpClient,
    wire: WirePayoutCreate,
    accountNumber: string | undefined,
    signal: AbortSignal,
  ): Promise<PaymentKeyLookup<PayoutMade<RazorpayPayout>>> {
    const key = this.markOf(wire);
    const to = this.recipientMarkOf(wire, this.resolved().keySecret);
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const { body } = await native.get<{ items?: readonly RazorpayPayout[] }>('v1/payouts', {
        query: {
          account_number: accountNumber,
          reference_id: wire.reference,
          count: LIST_PAGE,
          skip: page * LIST_PAGE,
        },
        signal,
        retry: false,
      });
      const items = body.items ?? [];
      const answer = items.find((p) => this._notesOf(p)['payout_key'] === key);
      if (answer !== undefined) {
        return {
          made: {
            answer,
            amount: this._moneyOf(answer.amount, answer.currency),
            isRecipient: this._notesOf(answer)['payout_to'] === to,
          },
          isComplete: true,
        };
      }
      if (items.length < LIST_PAGE) {
        return { isComplete: true };
      }
    }
    return { isComplete: false };
  }

  private _notesOf(payout: RazorpayPayout): Readonly<Record<string, unknown>> {
    return (payout.notes ?? {}) as Readonly<Record<string, unknown>>;
  }

  /** `GET /v1/payouts/:id`. */
  protected async readPayout(
    native: HttpClient,
    payoutId: string,
    signal: AbortSignal,
  ): Promise<Payout> {
    const { body } = await native.get<RazorpayPayout>(
      `v1/payouts/${encodeURIComponent(payoutId)}`,
      { signal, retry: false },
    );
    return this._payoutOf(body, 'get');
  }

  /**
   * Verifies `X-Razorpay-Signature`: the hex HMAC-SHA256 of the raw body with the webhook's
   * secret. Razorpay signs no timestamp; `x-razorpay-event-id` is the event's id, the same for
   * every delivery of it.
   * @throws {DeveloperError} `leyyo.payout.razorpay.missing-webhook-secret`.
   */
  protected verifyNotification(
    _native: HttpClient,
    wire: WirePayoutNotification,
  ): Promise<readonly PayoutEvent[]> {
    const { webhookSecret } = this.resolved();
    if (webhookSecret === undefined || webhookSecret === '') {
      throw new DeveloperError(
        'leyyo.payout.razorpay.missing-webhook-secret',
        'Verifying a RazorpayX notification needs the secret of the webhook',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Razorpay signs every webhook with the secret given when the webhook was set up in the Dashboard; it is not the Key Secret.',
          fix: 'Give PAYOUT_RAZORPAY_WEBHOOK_SECRET, the secret of the webhook in the Dashboard.',
        },
      );
    }
    const given = wire.headers['x-razorpay-signature'] ?? this.unverified('no-signature');
    const expected = webhookHmac.hmac('sha256', webhookSecret, wire.bytes, 'hex');
    if (!webhookHmac.isEqual(expected, given)) {
      this.unverified('signature');
    }
    let event: RazorpayEvent;
    try {
      event = JSON.parse(wire.text) as RazorpayEvent;
    } catch {
      return this.unverified('body');
    }
    return Promise.resolve([this._eventOf(event, wire.headers['x-razorpay-event-id'])]);
  }

  private _descriptionOf(e: unknown): string {
    const body =
      e instanceof BaseError ? (e.sensitive['body'] as RazorpayError | undefined) : undefined;
    return body?.error?.description ?? '';
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { error } = (e.sensitive['body'] ?? {}) as RazorpayError;
    return error?.code;
  }

  protected errorClassOf(e: unknown): PayoutErrorClass | undefined {
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientCanceledError) {
      return PayoutTimeoutError;
    }
    if (e instanceof HttpClientNetworkError) {
      return this.classOfNetwork(e);
    }
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { error } = (e.sensitive['body'] ?? {}) as RazorpayError;
    const status = e.params['status'];
    if (/does not exist|not found/i.test(error?.description ?? '')) {
      return PayoutNotFoundError;
    }
    if (status === 401) {
      return PayoutAuthenticationError;
    }
    if (status === 409) {
      return PayoutConflictError;
    }
    if (status === 429) {
      return PayoutQuotaError;
    }
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /**
   * The recipient as the API takes it: `fund_account_id`, or the composite `fund_account`.
   * @throws {PayoutInvalidError} `recipient`.
   */
  private _recipientFor(recipient: WireRecipient): Readonly<Record<string, unknown>> {
    if (recipient.kind === 'saved') {
      return { fund_account_id: recipient.value };
    }
    const name = recipient.name ?? '';
    const ifsc = recipient.bankCode ?? '';
    if (name.length < MIN_NAME || name.length > MAX_NAME || !IFSC.test(ifsc)) {
      this.refuse('create', 'recipient');
    }
    return {
      fund_account: {
        account_type: 'bank_account',
        bank_account: { name, ifsc, account_number: recipient.accountNumber },
        contact: { name },
      },
    };
  }

  /**
   * A payout, mapped.
   * @throws {PayoutProviderError} for an answer without an id or a status.
   */
  private _payoutOf(payout: RazorpayPayout | undefined, op: PayoutOperation): Payout {
    const id = payout?.id;
    const providerStatus = payout?.status;
    if (id === undefined || providerStatus === undefined) {
      throw new PayoutProviderError({ connection: this.name, driver: this.tech, op });
    }
    const status = STATUSES[providerStatus] ?? 'pending';
    const amount = this._moneyOf(payout?.amount, payout?.currency);
    const fees = payout?.fees;
    const fee =
      typeof fees === 'number' && fees > 0 ? this._moneyOf(fees, payout?.currency) : undefined;
    const reference = payout?.reference_id;
    const failure = UNPAID.has(status) ? payout?.status_details?.reason : undefined;
    return {
      id,
      status,
      providerStatus,
      ...(amount === undefined ? {} : { amount }),
      ...(fee === undefined ? {} : { fee }),
      ...(typeof reference === 'string' ? { reference } : {}),
      ...(typeof failure === 'string' ? { failure } : {}),
    };
  }

  /** An amount of Razorpay (paise and an ISO code); `undefined` when it cannot be read. */
  private _moneyOf(value: unknown, currency: unknown): PaymentAmount | undefined {
    return typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      typeof currency === 'string' &&
      paymentCurrencyTool.isKnown(currency)
      ? { value, currency }
      : undefined;
  }

  /** An event of a webhook: its payout; an event without one keeps its type only. */
  private _eventOf(event: RazorpayEvent, id: string | undefined): PayoutEvent {
    const type = event.event ?? 'unknown';
    const entity = event.payload?.payout?.entity;
    const payout =
      entity?.id === undefined || entity.status === undefined
        ? undefined
        : this._payoutOf(entity, 'verify');
    return {
      ...(id === undefined ? {} : { id }),
      type,
      ...(event.created_at === undefined ? {} : { occurredAt: new Date(event.created_at * 1000) }),
      ...(payout === undefined
        ? {}
        : {
            payoutId: payout.id,
            status: payout.status,
            ...(payout.amount === undefined ? {} : { amount: payout.amount }),
            ...(payout.reference === undefined ? {} : { reference: payout.reference }),
            ...(payout.failure === undefined ? {} : { failure: payout.failure }),
          }),
    };
  }
}
