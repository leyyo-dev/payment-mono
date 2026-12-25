import { createHash, createHmac } from 'node:crypto';

/** How long before the end of a key's time at the provider a repeat is not sent any more. */
const KEY_MARGIN_MS = 60_000;

/** What a driver found of the key of a call, in what its provider keeps. */
export interface PaymentKeyLookup<M> {
  /** What was made with the key, with the facts the base compares with the request. */
  readonly made?: M | undefined;
  /** Whether everything was read; `false` when the lookup stopped at its page limit. */
  readonly isComplete: boolean;
}

/** One change of `paymentKeyTool.once`. */
export interface PaymentKeyCall<T, M extends { readonly answer: T }> {
  /** Whether the caller gave the key, so the call may repeat one whose answer was lost. */
  readonly isKeyGiven: boolean;
  /** Looks for what was made with the key. */
  readonly find: () => Promise<PaymentKeyLookup<M>>;
  /** Whether what was found is what the request asks for. */
  readonly isSame: (made: M) => boolean;
  readonly send: () => Promise<T>;
  /** Whether the provider refused a key it knows with another body. */
  readonly isReused: (error: unknown) => boolean;
  /** The `unknown-key` error of the package, of a refusal or of the lookup alone. */
  readonly unknown: (cause?: unknown) => Error;
}

/** The idempotency keys of calls that move money, shared by the payment, billing and payout bases. */
export interface PaymentKeyTool {
  /** The mark of a key that a provider keeps with what was made: a hash of the parts. */
  markOf(...parts: readonly string[]): string;
  /**
   * The mark of parts nobody may find by trying them (an account number): an HMAC with a secret of
   * the connection. It differs once that secret is rotated.
   */
  secretMarkOf(secret: string, ...parts: readonly string[]): string;
  /**
   * What `firstTriedAt` says of a call: `invalid` for no date, one in the future or none of a key;
   * `expired` when the provider forgot the key (`lifetimeMs`), always for a lifetime of 0.
   */
  ageOf(
    firstTriedAt: Date | undefined,
    lifetimeMs: number | undefined,
    isKeyGiven: boolean,
  ): 'fresh' | 'invalid' | 'expired';
  /**
   * What was made with the key; `undefined` when nothing was.
   * @throws {Error} the one of `unknown`: it is not what was asked for, or not all was read.
   */
  check<M>(
    lookup: PaymentKeyLookup<M>,
    isSame: (made: M) => boolean,
    unknown: () => Error,
  ): M | undefined;
  /** Answers what was made with a given key, else sends; a refused key is looked up again. */
  once<T, M extends { readonly answer: T }>(call: PaymentKeyCall<T, M>): Promise<T>;
}

class PaymentKeyToolImpl implements PaymentKeyTool {
  markOf(...parts: readonly string[]): string {
    const text = parts.length === 1 ? (parts[0] ?? '') : JSON.stringify(parts);
    return createHash('sha256').update(text).digest('base64url').slice(0, 32);
  }

  secretMarkOf(secret: string, ...parts: readonly string[]): string {
    const text = JSON.stringify(parts);
    return createHmac('sha256', secret).update(text).digest('base64url').slice(0, 32);
  }

  ageOf(
    firstTriedAt: Date | undefined,
    lifetimeMs: number | undefined,
    isKeyGiven: boolean,
  ): 'fresh' | 'invalid' | 'expired' {
    if (firstTriedAt === undefined) {
      return 'fresh';
    }
    // A caller without types may give anything.
    const at = (firstTriedAt as unknown) instanceof Date ? firstTriedAt.getTime() : Number.NaN;
    if (Number.isNaN(at) || !isKeyGiven) {
      return 'invalid';
    }
    if (lifetimeMs === 0) {
      return 'expired';
    }
    // The clocks of two machines differ a little; more is a mistake that would hide the age.
    const ageMs = Date.now() - at;
    if (ageMs < -KEY_MARGIN_MS) {
      return 'invalid';
    }
    // A minute before the end: the request takes a while to arrive.
    return lifetimeMs !== undefined && ageMs >= lifetimeMs - KEY_MARGIN_MS ? 'expired' : 'fresh';
  }

  check<M>(
    { made, isComplete }: PaymentKeyLookup<M>,
    isSame: (made: M) => boolean,
    unknown: () => Error,
  ): M | undefined {
    if (made === undefined ? !isComplete : !isSame(made)) {
      throw unknown();
    }
    return made;
  }

  async once<T, M extends { readonly answer: T }>(call: PaymentKeyCall<T, M>): Promise<T> {
    if (!call.isKeyGiven) {
      return call.send();
    }
    const made = this.check(await call.find(), call.isSame, call.unknown);
    if (made !== undefined) {
      return made.answer;
    }
    try {
      return await call.send();
    } catch (e) {
      if (!call.isReused(e)) {
        throw e;
      }
      const other = await call.find().catch(() => undefined);
      if (other?.made === undefined || !call.isSame(other.made)) {
        throw call.unknown(e);
      }
      return other.made.answer;
    }
  }
}

/** The one instance, for the bases of the payment, billing and payout drivers. */
export const paymentKeyTool: PaymentKeyTool = new PaymentKeyToolImpl();
