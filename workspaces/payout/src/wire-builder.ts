import { randomUUID } from 'node:crypto';
import {
  paymentCurrencyTool,
  type PaymentAmount,
  type PaymentNotification,
  type WireAmount,
} from '@leyyo/payment';
import { PayoutInvalidError } from './payout-invalid.error.ts';
import { PayoutRecipientKindItems, type PayoutRecipientKind } from './payout-recipient-kind.ts';
import type {
  PayoutCreateRequest,
  PayoutRecipient,
  WirePayoutCreate,
  WirePayoutNotification,
  WireRecipient,
} from './request.ts';

/** The connection a request is checked for, as errors name it. */
interface WireConnection {
  readonly name: string;
  readonly driver: string;
}

/** An idempotency key every provider takes: RazorpayX allows 4 to 36 of these characters. */
const KEY = /^[A-Za-z0-9_-]{4,36}$/;
/** A reference: what both providers keep as it is (RazorpayX: 40 characters). */
const REFERENCE = /^[A-Za-z0-9._:-]{1,40}$/;
/** An id of a provider: no spaces, no slashes, nothing a path could be built with. */
const ID = /^[A-Za-z0-9._:-]{1,255}$/;
/** An e-mail address, as far as a payout needs it checked: PayPal takes up to 127 characters. */
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,62}$/;
/** A phone number in E.164. */
const PHONE = /^\+[1-9]\d{6,14}$/;
/** A bank account number or a bank code: letters and digits. */
const BANK = /^[A-Za-z0-9]{4,35}$/;
const MAX_NOTE = 255;
const MAX_NAME = 120;
/** The largest notification a connection reads: 1 MiB. */
const MAX_NOTIFICATION_BYTES = 1_048_576;

/**
 * Checks the requests of a payout connection and turns them into the form drivers get, so every
 * driver gets the same input and no invalid request reaches a provider.
 */
export interface PayoutWireBuilder {
  /** @throws {PayoutInvalidError} with the `field`. */
  create(
    request: PayoutCreateRequest,
    connection: WireConnection,
    kinds: readonly PayoutRecipientKind[],
  ): WirePayoutCreate;
  /** @throws {PayoutInvalidError} `payout-id`. */
  payoutId(id: unknown, connection: WireConnection, op: string): string;
  /** @throws {PayoutInvalidError} `notification`. */
  notification(
    notification: PaymentNotification,
    connection: WireConnection,
  ): WirePayoutNotification;
}

class PayoutWireBuilderImpl implements PayoutWireBuilder {
  create(
    request: PayoutCreateRequest,
    connection: WireConnection,
    kinds: readonly PayoutRecipientKind[],
  ): WirePayoutCreate {
    const op = 'create';
    // A caller without types may give anything.
    const { amount, recipient, reference, note, idempotencyKey } =
      request as Partial<PayoutCreateRequest>;
    if (idempotencyKey !== undefined && !this._matches(idempotencyKey, KEY)) {
      this._refuse(connection, op, 'idempotency-key');
    }
    if (typeof amount !== 'object' || (amount as unknown) === null) {
      this._refuse(connection, op, 'amount');
    }
    if (!this._matches(reference, REFERENCE)) {
      this._refuse(connection, op, 'reference');
    }
    if (note !== undefined && !this._isText(note, MAX_NOTE)) {
      this._refuse(connection, op, 'note');
    }
    return {
      idempotencyKey: idempotencyKey ?? randomUUID(),
      amount: this._amount(amount, connection, op),
      recipient: this._recipient(recipient, connection, op, kinds),
      reference,
      ...(note === undefined ? {} : { note }),
    };
  }

  payoutId(id: unknown, connection: WireConnection, op: string): string {
    if (!this._matches(id, ID)) {
      this._refuse(connection, op, 'payout-id');
    }
    return id;
  }

  notification(
    notification: PaymentNotification,
    connection: WireConnection,
  ): WirePayoutNotification {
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

  /** The recipient with the fields of its kind only, each checked. */
  private _recipient(
    recipient: PayoutRecipient | undefined,
    connection: WireConnection,
    op: string,
    kinds: readonly PayoutRecipientKind[],
  ): WireRecipient {
    if (typeof recipient !== 'object' || (recipient as unknown) === null) {
      this._refuse(connection, op, 'recipient');
    }
    const { kind, value, name, accountNumber, bankCode } = recipient as Partial<PayoutRecipient>;
    const isKnown =
      kind !== undefined && (PayoutRecipientKindItems as readonly string[]).includes(kind);
    // A kind the provider of the connection cannot pay is refused here, before the driver.
    if (!isKnown || !kinds.includes(kind)) {
      this._refuse(connection, op, 'recipient');
    }
    if (name !== undefined && !this._isText(name, MAX_NAME)) {
      this._refuse(connection, op, 'recipient');
    }
    const named = name === undefined ? {} : { name };
    if (kind === 'bank-account') {
      const isValid =
        name !== undefined && this._matches(accountNumber, BANK) && this._matches(bankCode, BANK);
      if (!isValid) {
        this._refuse(connection, op, 'recipient');
      }
      return { kind, value: '', ...named, accountNumber, bankCode };
    }
    const pattern = kind === 'email' ? EMAIL : kind === 'phone' ? PHONE : ID;
    if (!this._matches(value, pattern)) {
      this._refuse(connection, op, 'recipient');
    }
    return { kind, value, ...named };
  }

  /** The amount with its decimal text. */
  private _amount(amount: PaymentAmount, connection: WireConnection, op: string): WireAmount {
    const { value, currency } = amount as Partial<PaymentAmount>;
    if (typeof currency !== 'string' || !paymentCurrencyTool.isKnown(currency)) {
      this._refuse(connection, op, 'currency');
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      this._refuse(connection, op, 'amount');
    }
    const exponent = paymentCurrencyTool.findExponent(currency) ?? 2;
    return {
      value,
      currency,
      exponent,
      decimal: paymentCurrencyTool.toDecimal(value, currency, exponent),
    };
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

  /** A text that is not empty, not only spaces and within `max` characters. */
  private _isText(value: unknown, max: number): value is string {
    return typeof value === 'string' && value.trim() !== '' && value.length <= max;
  }

  private _refuse(connection: WireConnection, op: string, field: string): never {
    throw new PayoutInvalidError({
      connection: connection.name,
      driver: connection.driver,
      op,
      field,
    });
  }
}

/** The wire builder of the package; never exported from it. */
export const payoutWireBuilder: PayoutWireBuilder = new PayoutWireBuilderImpl();
