import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { PaymentInvalidError } from './payment-invalid.error.ts';
import { paymentCurrencyTool } from './payment-currency.tool.ts';
import { PaymentCaptureModeItems } from './payment-capture-mode.ts';
import { PaymentDisputeActionItems } from './payment-dispute-action.ts';
import type {
  PaymentAmount,
  PaymentCancelRequest,
  PaymentCaptureRequest,
  PaymentCheckoutRequest,
  PaymentCreateRequest,
  PaymentCustomer,
  PaymentCustomerSaveRequest,
  PaymentDisputeAnswerRequest,
  PaymentItem,
  PaymentMethodDeleteRequest,
  PaymentMethodSaveRequest,
  PaymentNotification,
  PaymentOrder,
  PaymentRefundRequest,
  PaymentSplit,
  PaymentSplitReleaseRequest,
  WireAmount,
  WireCancel,
  WireCapture,
  WireCheckout,
  WireCreate,
  WireCustomerSave,
  WireDisputeAnswer,
  WireItem,
  WireMethodDelete,
  WireMethodSave,
  WireNotification,
  WireOrder,
  WireRefund,
  WireSplit,
  WireSplitRelease,
} from './request.ts';

/** Control characters (C0, DEL, C1); none in a text sent to a provider. */
// eslint-disable-next-line no-control-regex -- the control characters are what it finds
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,64}$/;
/** A provider's id: it goes into a path, so no `/`, `?`, `#`, `%` or space. */
const PAYMENT_ID = /^[A-Za-z0-9._:=~+-]{1,255}$/;
const METADATA_KEY = /^[A-Za-z0-9_.-]{1,40}$/;
const LOCALE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const E164 = /^\+[1-9]\d{6,14}$/;
const COUNTRY = /^[A-Z]{2}$/;
const MAX_METADATA = 50;
const MAX_TEXT = 500;
const MAX_REFERENCE = 64;
/** The longest evidence text of a dispute. */
const MAX_EVIDENCE = 5000;
const MAX_ITEMS = 100;
const MAX_SPLITS = 100;
/** The longest id of a seller; it never goes into a path, so any text is one. */
const MAX_SELLER = 255;
/** The largest notification body the base reads: 1 MiB. */
const MAX_NOTIFICATION_BYTES = 1024 * 1024;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The connection a request is checked for, named in the errors. */
interface WireConnection {
  /** The connection's name. */
  readonly name: string;
  /** The driver's technology (`tech` of the base). */
  readonly driver: string;
}

/** Checks a request and builds what drivers get; every check throws `PaymentInvalidError`. */
interface WireBuilder {
  create(request: PaymentCreateRequest, connection: WireConnection): WireCreate;
  checkout(request: PaymentCheckoutRequest, connection: WireConnection): WireCheckout;
  capture(request: PaymentCaptureRequest, connection: WireConnection): WireCapture;
  cancel(request: PaymentCancelRequest, connection: WireConnection): WireCancel;
  refund(request: PaymentRefundRequest, connection: WireConnection): WireRefund;
  splitRelease(
    request: PaymentSplitReleaseRequest,
    connection: WireConnection,
    op: 'release-split' | 'hold-split',
  ): WireSplitRelease;
  paymentId(id: unknown, connection: WireConnection, op: string, field?: string): string;
  disputeAnswer(
    request: PaymentDisputeAnswerRequest,
    connection: WireConnection,
  ): WireDisputeAnswer;
  customerSave(request: PaymentCustomerSaveRequest, connection: WireConnection): WireCustomerSave;
  methodSave(request: PaymentMethodSaveRequest, connection: WireConnection): WireMethodSave;
  methodDelete(request: PaymentMethodDeleteRequest, connection: WireConnection): WireMethodDelete;
  notification(notification: PaymentNotification, connection: WireConnection): WireNotification;
  amount(amount: PaymentAmount, connection: WireConnection, op: string, field?: string): WireAmount;
}

class WireBuilderImpl implements WireBuilder {
  create(request: PaymentCreateRequest, connection: WireConnection): WireCreate {
    const order = this._order(request, connection, 'create');
    const { paymentMethod, paymentMethodType, customerId } = request;
    if (customerId !== undefined) {
      this.paymentId(customerId, connection, 'create', 'customer-id');
    }
    if (paymentMethod !== undefined && !this._isText(paymentMethod, 255)) {
      this._refuse(connection, 'create', 'payment-method');
    }
    if (paymentMethodType !== undefined && !this._isText(paymentMethodType, 64)) {
      this._refuse(connection, 'create', 'payment-method-type');
    }
    return {
      ...order,
      ...(paymentMethod === undefined ? {} : { paymentMethod }),
      ...(paymentMethodType === undefined ? {} : { paymentMethodType }),
      ...(customerId === undefined ? {} : { customerId }),
    };
  }

  checkout(request: PaymentCheckoutRequest, connection: WireConnection): WireCheckout {
    const order = this._order(request, connection, 'checkout');
    const { returnUrl, expiresAt } = request;
    if (order.returnUrl === undefined || returnUrl === '') {
      this._refuse(connection, 'checkout', 'return-url');
    }
    if (
      expiresAt !== undefined &&
      (!(expiresAt instanceof Date) || !(expiresAt.getTime() > Date.now()))
    ) {
      this._refuse(connection, 'checkout', 'expires-at');
    }
    return {
      ...order,
      returnUrl: order.returnUrl,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };
  }

  capture(request: PaymentCaptureRequest, connection: WireConnection): WireCapture {
    const paymentId = this.paymentId(request.paymentId, connection, 'capture');
    const amount =
      request.amount === undefined ? undefined : this.amount(request.amount, connection, 'capture');
    const splits = this._splits(request.splits, amount, connection, 'capture');
    return {
      idempotencyKey: this._key(request.idempotencyKey, connection, 'capture'),
      paymentId,
      ...(amount === undefined ? {} : { amount }),
      ...(splits === undefined ? {} : { splits }),
    };
  }

  cancel(request: PaymentCancelRequest, connection: WireConnection): WireCancel {
    return {
      idempotencyKey: this._key(request.idempotencyKey, connection, 'cancel'),
      paymentId: this.paymentId(request.paymentId, connection, 'cancel'),
    };
  }

  refund(request: PaymentRefundRequest, connection: WireConnection): WireRefund {
    const { reason, reference } = request;
    if (reason !== undefined && !this._isText(reason, MAX_TEXT)) {
      this._refuse(connection, 'refund', 'reason');
    }
    if (reference !== undefined && !this._isText(reference, MAX_REFERENCE)) {
      this._refuse(connection, 'refund', 'reference');
    }
    const paymentId = this.paymentId(request.paymentId, connection, 'refund');
    const amount =
      request.amount === undefined ? undefined : this.amount(request.amount, connection, 'refund');
    const splits = this._splits(request.splits, amount, connection, 'refund');
    return {
      idempotencyKey: this._key(request.idempotencyKey, connection, 'refund'),
      paymentId,
      ...(amount === undefined ? {} : { amount }),
      ...(reason === undefined ? {} : { reason }),
      ...(reference === undefined ? {} : { reference }),
      ...(splits === undefined ? {} : { splits }),
    };
  }

  splitRelease(
    request: PaymentSplitReleaseRequest,
    connection: WireConnection,
    op: 'release-split' | 'hold-split',
  ): WireSplitRelease {
    const { seller } = request as Partial<PaymentSplitReleaseRequest>;
    const paymentId = this.paymentId(request.paymentId, connection, op);
    if (!this._isText(seller, MAX_SELLER)) {
      this._refuse(connection, op, 'seller');
    }
    return { idempotencyKey: this._key(request.idempotencyKey, connection, op), paymentId, seller };
  }

  paymentId(id: unknown, connection: WireConnection, op: string, field = 'payment-id'): string {
    if (typeof id !== 'string' || !PAYMENT_ID.test(id)) {
      this._refuse(connection, op, field);
    }
    return id;
  }

  disputeAnswer(
    request: PaymentDisputeAnswerRequest,
    connection: WireConnection,
  ): WireDisputeAnswer {
    const op = 'answer-dispute';
    const { action, evidence } = request as Partial<PaymentDisputeAnswerRequest>;
    const disputeId = this.paymentId(request.disputeId, connection, op, 'dispute-id');
    if (
      action === undefined ||
      !(PaymentDisputeActionItems as readonly string[]).includes(action)
    ) {
      this._refuse(connection, op, 'action');
    }
    // An accepted dispute takes no evidence; a contested one is nothing without it.
    const isValid =
      action === 'accept' ? evidence === undefined : this._isText(evidence, MAX_EVIDENCE);
    if (!isValid) {
      this._refuse(connection, op, 'evidence');
    }
    return {
      idempotencyKey: this._key(request.idempotencyKey, connection, op),
      disputeId,
      action,
      ...(evidence === undefined ? {} : { evidence }),
    };
  }

  customerSave(request: PaymentCustomerSaveRequest, connection: WireConnection): WireCustomerSave {
    const op = 'save-customer';
    // A caller without types may give anything, also `null`.
    const { customer } = request as { readonly customer?: PaymentCustomer | null };
    if (typeof customer !== 'object' || customer === null) {
      this._refuse(connection, op, 'customer');
    }
    this._checkCustomer(customer, connection, op);
    return { idempotencyKey: this._key(request.idempotencyKey, connection, op), customer };
  }

  methodSave(request: PaymentMethodSaveRequest, connection: WireConnection): WireMethodSave {
    const op = 'save-method';
    const { customerId, paymentMethod } = request as Partial<PaymentMethodSaveRequest>;
    if (customerId !== undefined) {
      this.paymentId(customerId, connection, op, 'customer-id');
    }
    if (!this._isText(paymentMethod, 255)) {
      this._refuse(connection, op, 'payment-method');
    }
    return {
      idempotencyKey: this._key(request.idempotencyKey, connection, op),
      ...(customerId === undefined ? {} : { customerId }),
      paymentMethod,
    };
  }

  methodDelete(request: PaymentMethodDeleteRequest, connection: WireConnection): WireMethodDelete {
    const op = 'delete-method';
    const { customerId } = request as Partial<PaymentMethodDeleteRequest>;
    const methodId = this.paymentId(request.methodId, connection, op, 'method-id');
    if (customerId !== undefined) {
      this.paymentId(customerId, connection, op, 'customer-id');
    }
    return { methodId, ...(customerId === undefined ? {} : { customerId }) };
  }

  notification(notification: PaymentNotification, connection: WireConnection): WireNotification {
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

  /** The first value of each entry of headers or a query; header names in lower case. */
  private _firstOf(
    values: Readonly<Record<string, string | readonly string[] | undefined>>,
    isHeaders: boolean,
  ): Record<string, string> {
    const firsts: Record<string, string> = {};
    for (const [name, value] of Object.entries(values)) {
      const first = typeof value === 'string' ? value : value?.[0];
      if (typeof first === 'string') {
        firsts[isHeaders ? name.toLowerCase() : name] = first;
      }
    }
    return firsts;
  }

  amount(
    amount: PaymentAmount,
    connection: WireConnection,
    op: string,
    field = 'amount',
  ): WireAmount {
    const { value, currency } = amount as Partial<PaymentAmount>;
    if (typeof currency !== 'string' || !paymentCurrencyTool.isKnown(currency)) {
      this._refuse(connection, op, 'currency');
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      this._refuse(connection, op, field);
    }
    return this._wireAmount(value, currency);
  }

  /** The checks every order shares. */
  private _order(order: PaymentOrder, connection: WireConnection, op: string): WireOrder {
    const amount = this.amount(order.amount, connection, op);
    const { reference, description, customer, items, metadata, capture, locale } = order;
    if (typeof reference !== 'string' || !this._isText(reference, MAX_REFERENCE)) {
      this._refuse(connection, op, 'reference');
    }
    if (description !== undefined && !this._isText(description, MAX_TEXT)) {
      this._refuse(connection, op, 'description');
    }
    if (customer !== undefined) {
      this._checkCustomer(customer, connection, op);
    }
    if (metadata !== undefined) {
      this._checkMetadata(metadata, connection, op);
    }
    if (
      capture !== undefined &&
      !(PaymentCaptureModeItems as readonly string[]).includes(capture)
    ) {
      this._refuse(connection, op, 'capture');
    }
    if (locale !== undefined && !LOCALE.test(locale)) {
      this._refuse(connection, op, 'locale');
    }
    const returnUrl = this._url(order.returnUrl, connection, op, 'return-url');
    const cancelUrl = this._url(order.cancelUrl, connection, op, 'cancel-url');
    const wireItems =
      items === undefined
        ? [
            this._itemOf(
              { name: description ?? reference, quantity: 1, unitAmount: amount.value },
              amount,
            ),
          ]
        : this._items(items, amount, connection, op);
    const splits = this._splits(order.splits, amount, connection, op);
    return {
      idempotencyKey: this._key(order.idempotencyKey, connection, op),
      amount,
      reference,
      ...(description === undefined ? {} : { description }),
      ...(customer === undefined ? {} : { customer }),
      items: wireItems,
      hasItems: items !== undefined,
      ...(returnUrl === undefined ? {} : { returnUrl }),
      ...(cancelUrl === undefined ? {} : { cancelUrl }),
      ...(metadata === undefined ? {} : { metadata }),
      capture: capture ?? 'automatic',
      ...(locale === undefined ? {} : { locale }),
      ...(splits === undefined ? {} : { splits }),
    };
  }

  /**
   * The shares of the sellers, checked: 1 to `MAX_SPLITS`, each seller once, all in the currency of
   * the amount, `amount` and `fee` of each adding up to it. A capture or a refund with splits needs
   * its amount.
   */
  private _splits(
    splits: readonly PaymentSplit[] | undefined,
    amount: WireAmount | undefined,
    connection: WireConnection,
    op: string,
  ): readonly WireSplit[] | undefined {
    if (splits === undefined) {
      return undefined;
    }
    if (amount === undefined) {
      this._refuse(connection, op, 'amount');
    }
    if (!Array.isArray(splits) || splits.length === 0 || splits.length > MAX_SPLITS) {
      this._refuse(connection, op, 'splits');
    }
    const sellers = new Set<string>();
    const result: WireSplit[] = [];
    let sum = 0;
    for (const split of splits as readonly (Partial<PaymentSplit> | null)[]) {
      const { seller, reference } = split ?? {};
      if (
        !this._isText(seller, MAX_SELLER) ||
        sellers.has(seller) ||
        (reference !== undefined && !this._isText(reference, MAX_REFERENCE))
      ) {
        this._refuse(connection, op, 'splits');
      }
      const share = this._shareOf(split?.amount, amount, connection, op);
      const fee =
        split?.fee === undefined ? undefined : this._shareOf(split.fee, amount, connection, op);
      const total = share.value + (fee?.value ?? 0);
      sum += total;
      if (sum > amount.value) {
        this._refuse(connection, op, 'splits');
      }
      sellers.add(seller);
      result.push({
        seller,
        amount: share,
        ...(fee === undefined ? {} : { fee }),
        total: this._wireAmount(total, amount.currency),
        ...(reference === undefined ? {} : { reference }),
      });
    }
    if (sum !== amount.value) {
      this._refuse(connection, op, 'splits');
    }
    return result;
  }

  /** The money of a share: above 0, in the currency of the whole. */
  private _shareOf(
    share: PaymentAmount | undefined,
    whole: WireAmount,
    connection: WireConnection,
    op: string,
  ): WireAmount {
    const { value, currency } = (share ?? {}) as Partial<PaymentAmount>;
    if (
      currency !== whole.currency ||
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      this._refuse(connection, op, 'splits');
    }
    return this._wireAmount(value, currency);
  }

  /** The items, checked: each one valid, at most `MAX_ITEMS`, adding up to the amount. */
  private _items(
    items: readonly PaymentItem[],
    amount: WireAmount,
    connection: WireConnection,
    op: string,
  ): WireItem[] {
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS) {
      this._refuse(connection, op, 'items');
    }
    let sum = 0;
    const result: WireItem[] = [];
    for (const item of items as readonly Partial<PaymentItem>[]) {
      const { name, quantity, unitAmount, id } = item;
      if (
        typeof name !== 'string' ||
        !this._isText(name, 250) ||
        (id !== undefined && !this._isText(id, 64)) ||
        typeof quantity !== 'number' ||
        !Number.isSafeInteger(quantity) ||
        quantity < 1 ||
        typeof unitAmount !== 'number' ||
        !Number.isSafeInteger(unitAmount) ||
        unitAmount < 0 ||
        !Number.isSafeInteger(quantity * unitAmount)
      ) {
        this._refuse(connection, op, 'items');
      }
      sum += quantity * unitAmount;
      result.push(
        this._itemOf({ name, quantity, unitAmount, ...(id === undefined ? {} : { id }) }, amount),
      );
    }
    if (sum !== amount.value) {
      this._refuse(connection, op, 'items');
    }
    return result;
  }

  private _itemOf(item: PaymentItem, amount: WireAmount): WireItem {
    return {
      ...(item.id === undefined ? {} : { id: item.id }),
      name: item.name,
      quantity: item.quantity,
      unitAmount: this._wireAmount(item.unitAmount, amount.currency),
      total: this._wireAmount(item.quantity * item.unitAmount, amount.currency),
    };
  }

  private _wireAmount(value: number, currency: string): WireAmount {
    const exponent = paymentCurrencyTool.findExponent(currency) ?? 2;
    return { value, currency, exponent, decimal: paymentCurrencyTool.toDecimal(value, currency) };
  }

  private _checkCustomer(customer: PaymentCustomer, connection: WireConnection, op: string): void {
    const { id, email, name, phone, ip, nationalId, address } = customer;
    const isValid =
      (id === undefined || this._isText(id, 64)) &&
      (email === undefined || (EMAIL.test(email) && email.length <= 254)) &&
      (name === undefined || this._isText(name, 200)) &&
      (phone === undefined || E164.test(phone)) &&
      (ip === undefined || isIP(ip) !== 0) &&
      (nationalId === undefined || this._isText(nationalId, 32)) &&
      (address === undefined ||
        (this._isText(address.line, 250) &&
          this._isText(address.city, 100) &&
          COUNTRY.test(address.country) &&
          (address.postalCode === undefined || this._isText(address.postalCode, 20))));
    if (!isValid) {
      this._refuse(connection, op, 'customer');
    }
  }

  private _checkMetadata(
    metadata: Readonly<Record<string, string>>,
    connection: WireConnection,
    op: string,
  ): void {
    const entries = Object.entries(metadata);
    const isValid =
      entries.length <= MAX_METADATA &&
      entries.every(
        ([key, value]) =>
          METADATA_KEY.test(key) &&
          typeof value === 'string' &&
          value.length <= MAX_TEXT &&
          !CONTROL.test(value),
      );
    if (!isValid) {
      this._refuse(connection, op, 'metadata');
    }
  }

  /** An absolute `https` URL, or `http` of a local host; `undefined` stays. */
  private _url(
    url: string | undefined,
    connection: WireConnection,
    op: string,
    field: string,
  ): string | undefined {
    if (url === undefined) {
      return undefined;
    }
    let parsed: URL | undefined;
    try {
      parsed = new URL(url);
    } catch {
      parsed = undefined;
    }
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

  /** The given key, checked, or a new UUID. */
  private _key(key: string | undefined, connection: WireConnection, op: string): string {
    if (key === undefined) {
      return randomUUID();
    }
    if (!IDEMPOTENCY_KEY.test(key)) {
      this._refuse(connection, op, 'idempotency-key');
    }
    return key;
  }

  /** A text of 1 to `max` characters, not only spaces, without control characters. */
  private _isText(value: unknown, max: number): value is string {
    return (
      typeof value === 'string' &&
      value.trim() !== '' &&
      value.length <= max &&
      !CONTROL.test(value)
    );
  }

  private _refuse(connection: WireConnection, op: string, field: string): never {
    throw new PaymentInvalidError({
      connection: connection.name,
      driver: connection.driver,
      op,
      field,
    });
  }
}

/** The checks of the requests. */
export const wireBuilder: WireBuilder = new WireBuilderImpl();
