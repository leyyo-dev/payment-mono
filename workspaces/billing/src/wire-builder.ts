import { randomUUID } from 'node:crypto';
import {
  paymentCurrencyTool,
  type PaymentAmount,
  type PaymentNotification,
  type WireAmount,
} from '@leyyo/payment';
import { BillingIntervalUnitItems } from './billing-interval-unit.ts';
import { BillingInvalidError } from './billing-invalid.error.ts';
import { BillingMomentItems, type BillingMoment } from './billing-moment.ts';
import { BillingProrationItems } from './billing-proration.ts';
import type {
  BillingChangeRequest,
  BillingCheckoutRequest,
  BillingInvoicesRequest,
  BillingItemRequest,
  BillingOrder,
  BillingPlan,
  BillingPortalRequest,
  BillingResumeRequest,
  BillingSubscribeRequest,
  BillingUsageRequest,
  WireBillingCheckout,
  WireBillingItem,
  WireBillingNotification,
  WireBillingOrder,
  WireBillingPlan,
  WireChange,
  WireInvoices,
  WirePortal,
  WireResume,
  WireStop,
  WireSubscribe,
  WireUsage,
} from './request.ts';

/** The connection a request is checked for, as errors name it. */
interface WireConnection {
  readonly name: string;
  readonly driver: string;
}

// eslint-disable-next-line no-control-regex -- control characters are what it refuses
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const KEY = /^[A-Za-z0-9._:-]{1,64}$/;
/** An id of a provider: nothing a path could be built with (`/`, `?`, `#`, `%`, a space). */
const ID = /^[A-Za-z0-9._:=~+-]{1,255}$/;
const MAX_REFERENCE = 64;
const MAX_NAME = 255;
/** What Stripe takes on one subscription; Paddle takes more. */
const MAX_ITEMS = 20;
const MAX_QUANTITY = 1_000_000;
const MAX_METER = 100;
const MAX_USAGE = 1_000_000_000_000;
const USAGE_DECIMALS = 6;
/** How far, as a share of the value, a sum of decimals may be off its 6 decimals. */
const USAGE_NOISE = 1e-9;
const MAX_TRIAL_DAYS = 730;
const MAX_INTERVAL = 365;
const MAX_INVOICES = 100;
const DEFAULT_INVOICES = 20;
/** The largest notification a connection reads: 1 MiB. */
const MAX_NOTIFICATION_BYTES = 1_048_576;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Checks the requests of a billing connection and turns them into the form drivers get, so every
 * driver gets the same input and no invalid request reaches a provider. Every method throws
 * `BillingInvalidError` with the `field` of the first part that is wrong.
 */
export interface BillingWireBuilder {
  /** @throws {BillingInvalidError} with the `field`. */
  subscribe(request: BillingSubscribeRequest, connection: WireConnection): WireSubscribe;
  /** @throws {BillingInvalidError} with the `field`. */
  checkout(request: BillingCheckoutRequest, connection: WireConnection): WireBillingCheckout;
  /** @throws {BillingInvalidError} with the `field`. */
  change(request: BillingChangeRequest, connection: WireConnection): WireChange;
  /**
   * A cancel or a pause.
   * @throws {BillingInvalidError} `subscription-id`, `at`.
   */
  stop(
    request: { readonly subscriptionId: string; readonly at: BillingMoment },
    connection: WireConnection,
    op: string,
  ): WireStop;
  /** @throws {BillingInvalidError} `subscription-id`, `idempotency-key`. */
  resume(request: BillingResumeRequest, connection: WireConnection): WireResume;
  /** @throws {BillingInvalidError} `subscription-id`, `limit`. */
  invoices(request: BillingInvoicesRequest, connection: WireConnection): WireInvoices;
  /** @throws {BillingInvalidError} `customer-id`, `return-url`. */
  portal(request: BillingPortalRequest, connection: WireConnection): WirePortal;
  /** @throws {BillingInvalidError} `customer-id`, `meter`, `value`, `used-at`, `idempotency-key`. */
  usage(request: BillingUsageRequest, connection: WireConnection): WireUsage;
  /**
   * An id of the provider.
   * @throws {BillingInvalidError} with `field`.
   */
  id(id: unknown, field: string, connection: WireConnection, op: string): string;
  /** @throws {BillingInvalidError} `notification`. */
  notification(
    notification: PaymentNotification,
    connection: WireConnection,
  ): WireBillingNotification;
}

class BillingWireBuilderImpl implements BillingWireBuilder {
  subscribe(request: BillingSubscribeRequest, connection: WireConnection): WireSubscribe {
    const op = 'subscribe';
    const { customerId, paymentMethod } = request as Partial<BillingSubscribeRequest>;
    return {
      ...this._order(request, connection, op),
      customerId: this.id(customerId, 'customer-id', connection, op),
      ...(paymentMethod === undefined
        ? {}
        : { paymentMethod: this.id(paymentMethod, 'payment-method', connection, op) }),
    };
  }

  checkout(request: BillingCheckoutRequest, connection: WireConnection): WireBillingCheckout {
    const op = 'checkout';
    const { customerId } = request;
    const returnUrl = this._url(request.returnUrl, connection, op, 'return-url');
    const cancelUrl = this._url(request.cancelUrl, connection, op, 'cancel-url');
    return {
      ...this._order(request, connection, op),
      ...(customerId === undefined
        ? {}
        : { customerId: this.id(customerId, 'customer-id', connection, op) }),
      ...(returnUrl === undefined ? {} : { returnUrl }),
      ...(cancelUrl === undefined ? {} : { cancelUrl }),
    };
  }

  change(request: BillingChangeRequest, connection: WireConnection): WireChange {
    const op = 'change';
    const { subscriptionId, items, proration, idempotencyKey } =
      request as Partial<BillingChangeRequest>;
    if (
      proration !== undefined &&
      !(BillingProrationItems as readonly string[]).includes(proration)
    ) {
      this._refuse(connection, op, 'proration');
    }
    return {
      idempotencyKey: this._key(idempotencyKey, connection, op),
      subscriptionId: this.id(subscriptionId, 'subscription-id', connection, op),
      items: this._items(items, connection, op),
      ...(proration === undefined ? {} : { proration }),
    };
  }

  stop(
    request: { readonly subscriptionId: string; readonly at: BillingMoment },
    connection: WireConnection,
    op: string,
  ): WireStop {
    const { subscriptionId, at } = request;
    if (!(BillingMomentItems as readonly unknown[]).includes(at)) {
      this._refuse(connection, op, 'at');
    }
    return { subscriptionId: this.id(subscriptionId, 'subscription-id', connection, op), at };
  }

  resume(request: BillingResumeRequest, connection: WireConnection): WireResume {
    const { subscriptionId, idempotencyKey } = request;
    return {
      idempotencyKey: this._key(idempotencyKey, connection, 'resume'),
      subscriptionId: this.id(subscriptionId, 'subscription-id', connection, 'resume'),
    };
  }

  invoices(request: BillingInvoicesRequest, connection: WireConnection): WireInvoices {
    const { subscriptionId, limit = DEFAULT_INVOICES } = request;
    if (!this._isCount(limit, MAX_INVOICES)) {
      this._refuse(connection, 'invoices', 'limit');
    }
    return {
      subscriptionId: this.id(subscriptionId, 'subscription-id', connection, 'invoices'),
      limit,
    };
  }

  portal(request: BillingPortalRequest, connection: WireConnection): WirePortal {
    const returnUrl = this._url(request.returnUrl, connection, 'portal', 'return-url');
    return {
      customerId: this.id(request.customerId, 'customer-id', connection, 'portal'),
      ...(returnUrl === undefined ? {} : { returnUrl }),
    };
  }

  usage(request: BillingUsageRequest, connection: WireConnection): WireUsage {
    const op = 'record-usage';
    // A caller without types may give anything.
    const { customerId, meter, value, usedAt, idempotencyKey } =
      request as Partial<BillingUsageRequest>;
    if (!this._isText(meter, MAX_METER)) {
      this._refuse(connection, op, 'meter');
    }
    if (typeof value !== 'number' || !(value > 0 && value <= MAX_USAGE)) {
      this._refuse(connection, op, 'value');
    }
    const decimal = value.toFixed(USAGE_DECIMALS);
    // More decimals than are sent would bill another amount than was asked for; the noise of a sum
    // of decimals (0.1 + 0.2) is none.
    if (Math.abs(Number(decimal) - value) > value * USAGE_NOISE) {
      this._refuse(connection, op, 'value');
    }
    if (usedAt !== undefined && !(usedAt instanceof Date && !Number.isNaN(usedAt.getTime()))) {
      this._refuse(connection, op, 'used-at');
    }
    return {
      idempotencyKey: this._key(idempotencyKey, connection, op),
      customerId: this.id(customerId, 'customer-id', connection, op),
      meter,
      value: decimal.replace(/\.?0+$/, ''),
      ...(usedAt === undefined ? {} : { usedAt }),
    };
  }

  id(id: unknown, field: string, connection: WireConnection, op: string): string {
    // `.` and `..` would leave the path they are put into.
    if (!this._matches(id, ID) || /^\.+$/.test(id)) {
      this._refuse(connection, op, field);
    }
    return id;
  }

  notification(
    notification: PaymentNotification,
    connection: WireConnection,
  ): WireBillingNotification {
    const { headers, body, query } = notification as Partial<PaymentNotification>;
    const bytes =
      typeof body === 'string'
        ? Buffer.from(body, 'utf8')
        : body instanceof Uint8Array
          ? Buffer.from(body.buffer, body.byteOffset, body.byteLength)
          : undefined;
    if (
      bytes === undefined ||
      bytes.length === 0 ||
      bytes.length > MAX_NOTIFICATION_BYTES ||
      typeof headers !== 'object' ||
      (headers as unknown) === null ||
      !['object', 'undefined'].includes(typeof query)
    ) {
      this._refuse(connection, 'verify', 'notification');
    }
    return {
      headers: this._firstOf(headers, true),
      text: bytes.toString('utf8'),
      bytes,
      query: this._firstOf(query ?? {}, false),
    };
  }

  /** What `subscribe` and `checkout` share. */
  private _order(request: BillingOrder, connection: WireConnection, op: string): WireBillingOrder {
    // A caller without types may give anything.
    const { items, reference, trialDays, coupon, idempotencyKey } =
      request as Partial<BillingOrder>;
    if (!this._isText(reference, MAX_REFERENCE)) {
      this._refuse(connection, op, 'reference');
    }
    if (trialDays !== undefined && !this._isCount(trialDays, MAX_TRIAL_DAYS)) {
      this._refuse(connection, op, 'trial-days');
    }
    return {
      idempotencyKey: this._key(idempotencyKey, connection, op),
      items: this._items(items, connection, op),
      reference,
      ...(trialDays === undefined ? {} : { trialDays }),
      ...(coupon === undefined ? {} : { coupon: this.id(coupon, 'coupon', connection, op) }),
    };
  }

  /** The items: 1 to 20, no price twice (a provider keeps a price once, with its quantity). */
  private _items(
    items: readonly BillingItemRequest[] | undefined,
    connection: WireConnection,
    op: string,
  ): readonly WireBillingItem[] {
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS) {
      this._refuse(connection, op, 'items');
    }
    const wire = (items as readonly BillingItemRequest[]).map((i) => this._item(i, connection, op));
    const prices = wire.flatMap((i) => (i.priceId === undefined ? [] : [i.priceId]));
    if (new Set(prices).size !== prices.length) {
      this._refuse(connection, op, 'items');
    }
    return wire;
  }

  private _item(item: unknown, connection: WireConnection, op: string): WireBillingItem {
    if (typeof item !== 'object' || item === null) {
      this._refuse(connection, op, 'items');
    }
    const { priceId, plan, quantity, isMetered = false } = item as BillingItemRequest;
    // Exactly one of them says what is billed.
    if ((priceId === undefined) === (plan === undefined)) {
      this._refuse(connection, op, 'items');
    }
    if (quantity !== undefined && !this._isCount(quantity, MAX_QUANTITY)) {
      this._refuse(connection, op, 'quantity');
    }
    // The usage says how many: a quantity beside it would be dropped by the provider or refused.
    if (typeof isMetered !== 'boolean' || (isMetered && (quantity ?? plan) !== undefined)) {
      this._refuse(connection, op, 'is-metered');
    }
    return {
      ...(plan === undefined
        ? { priceId: this.id(priceId, 'price-id', connection, op) }
        : { plan: this._plan(plan, connection, op) }),
      ...(quantity === undefined ? {} : { quantity }),
      ...(isMetered ? { isMetered } : {}),
    };
  }

  /** Checks a plan, whose parts JavaScript may leave out. */
  private _plan(
    plan: Partial<BillingPlan> | null,
    connection: WireConnection,
    op: string,
  ): WireBillingPlan {
    const { name, amount, interval } = plan ?? {};
    const { unit, count = 1 } = interval ?? {};
    if (
      !this._isText(name, MAX_NAME) ||
      unit === undefined ||
      !BillingIntervalUnitItems.includes(unit) ||
      !this._isCount(count, MAX_INTERVAL)
    ) {
      this._refuse(connection, op, 'plan');
    }
    return { name, amount: this._amount(amount, connection, op), interval: { unit, count } };
  }

  /** The amount of a plan with its decimal text. */
  private _amount(
    amount: PaymentAmount | undefined,
    connection: WireConnection,
    op: string,
  ): WireAmount {
    const { value, currency } = (amount as Partial<PaymentAmount> | null | undefined) ?? {};
    if (
      typeof currency !== 'string' ||
      !paymentCurrencyTool.isKnown(currency) ||
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      this._refuse(connection, op, 'plan');
    }
    const exponent = paymentCurrencyTool.findExponent(currency) ?? 2;
    return {
      value,
      currency,
      exponent,
      decimal: paymentCurrencyTool.toDecimal(value, currency, exponent),
    };
  }

  /** The given idempotency key, or a new UUID. */
  private _key(key: unknown, connection: WireConnection, op: string): string {
    if (key === undefined) {
      return randomUUID();
    }
    if (!this._matches(key, KEY)) {
      this._refuse(connection, op, 'idempotency-key');
    }
    return key;
  }

  /** An `https:` address without credentials; `http:` only on this machine. */
  private _url(
    url: string | undefined,
    connection: WireConnection,
    op: string,
    field: string,
  ): string | undefined {
    if (url === undefined) {
      return undefined;
    }
    const parsed = typeof (url as unknown) === 'string' ? URL.parse(url) : null;
    const isValid =
      parsed?.username === '' &&
      parsed.password === '' &&
      (parsed.protocol === 'https:' ||
        (parsed.protocol === 'http:' && LOCAL_HOSTS.has(parsed.hostname)));
    if (!isValid) {
      this._refuse(connection, op, field);
    }
    return url;
  }

  /** The first value of each entry of headers or a query; header names in lower case. */
  private _firstOf(
    values: Readonly<Record<string, string | readonly string[] | undefined>>,
    isHeaders: boolean,
  ): Readonly<Record<string, string>> {
    const first: Record<string, string> = {};
    for (const [name, value] of Object.entries(values)) {
      const one = typeof value === 'string' ? value : value?.[0];
      if (typeof one === 'string') {
        first[isHeaders ? name.toLowerCase() : name] = one;
      }
    }
    return first;
  }

  private _matches(value: unknown, pattern: RegExp): value is string {
    return typeof value === 'string' && pattern.test(value);
  }

  private _isCount(value: unknown, max: number): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
  }

  /** A text that is not empty, not only spaces, without control characters and within `max`. */
  private _isText(value: unknown, max: number): value is string {
    return (
      typeof value === 'string' &&
      value.trim() !== '' &&
      value.length <= max &&
      !CONTROL.test(value)
    );
  }

  private _refuse(connection: WireConnection, op: string, field: string): never {
    throw new BillingInvalidError({
      connection: connection.name,
      driver: connection.driver,
      op,
      field,
    });
  }
}

/** The wire builder of the package; never exported from it. */
export const billingWireBuilder: BillingWireBuilder = new BillingWireBuilderImpl();
