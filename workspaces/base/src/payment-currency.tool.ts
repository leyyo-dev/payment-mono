import { DeveloperError } from '@leyyo/core';

/**
 * The active codes of ISO 4217 (list one, the edition of 2026, funds codes included, precious
 * metals and test codes left out) by their minor unit: the digits after the point.
 */
const EXPONENTS: Readonly<Record<number, string>> = {
  0: 'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF',
  2: [
    'AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BMD BND BOB BOV BRL BSD BTN BWP BYN BZD CAD',
    'CDF CHE CHF CHW CNY COP COU CRC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS',
    'GIP GMD GTQ GYD HKD HNL HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD KZT LAK LBP LKR LRD',
    'LSL MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO NOK NPR NZD PAB',
    'PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP',
    'SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD USN UZS VED VES WST XCD XCG YER ZAR ZMW ZWG',
  ].join(' '),
  3: 'BHD IQD JOD KWD LYD OMR TND',
  4: 'CLF UYW',
};

const TABLE: ReadonlyMap<string, number> = new Map(
  Object.entries(EXPONENTS).flatMap(([exponent, codes]) =>
    codes.split(' ').map((code) => [code, Number(exponent)] as const),
  ),
);

/** A decimal text: digits, then an optional point and digits. */
const DECIMAL = /^(\d+)(?:\.(\d+))?$/;

/**
 * The currencies of ISO 4217 and the conversion of amounts between minor units and decimal text,
 * without floating point arithmetic: `paymentCurrencyTool.toDecimal(1050, 'EUR')` is `'10.50'`,
 * `toMinor('10.5', 'EUR')` is `1050`.
 * @see ISO 4217
 */
export interface PaymentCurrencyTool {
  /** Whether `code` is an active ISO 4217 code, upper case. */
  isKnown(code: string): boolean;
  /** The digits after the point of the currency; `undefined` for an unknown code. */
  findExponent(code: string): number | undefined;
  /** Every known code, sorted. */
  codes(): readonly string[];
  /**
   * The decimal text of an amount in minor units: `exponent` digits after a `.`, none for 0
   * (`toDecimal(1050, 'EUR')` `'10.50'`, `toDecimal(1000, 'JPY')` `'1000'`).
   * @param value the amount in minor units.
   * @param currency the ISO 4217 code.
   * @param exponent the provider's own exponent of the currency, when it differs from ISO 4217.
   * @throws {DeveloperError} `leyyo.payment.currency.unknown` for an unknown code without an
   * exponent, `leyyo.payment.currency.not-minor` for a value that is no safe integer of 0 or more.
   */
  toDecimal(value: number, currency: string, exponent?: number): string;
  /**
   * The minor units of a decimal text (`'10.5'` of `EUR` is 1050); `undefined` for a text that is
   * no plain non-negative decimal, has more digits after the point than the currency, or is too
   * large for a safe integer.
   * @param text the decimal text.
   * @param currency the ISO 4217 code.
   * @param exponent the provider's own exponent of the currency, when it differs from ISO 4217.
   */
  toMinor(text: string, currency: string, exponent?: number): number | undefined;
  /**
   * The minor units of an amount in a provider's own exponent of the currency (Stripe takes ISK
   * with 2 digits, ISO 4217 has 0): `rescale(5, 0, 2)` is 500, `rescale(500, 2, 0)` is 5;
   * `undefined` when the amount does not fit (`rescale(505, 2, 0)`, a fraction) or is too large.
   */
  rescale(value: number, from: number, to: number): number | undefined;
}

class PaymentCurrencyToolImpl implements PaymentCurrencyTool {
  isKnown(code: string): boolean {
    return TABLE.has(code);
  }

  findExponent(code: string): number | undefined {
    return TABLE.get(code);
  }

  codes(): readonly string[] {
    return [...TABLE.keys()].sort();
  }

  toDecimal(value: number, currency: string, exponent?: number): string {
    const digits = this._exponentOf(currency, exponent);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new DeveloperError(
        'leyyo.payment.currency.not-minor',
        'An amount in minor units is a safe integer',
        {
          currency,
          hint: 'Amounts are kept in the minor unit of the currency (cents), never as a fraction.',
          fix: 'Give the amount in minor units: 1050 for 10.50 EUR.',
        },
      );
    }
    const text = String(value).padStart(digits + 1, '0');
    return digits === 0 ? text : `${text.slice(0, -digits)}.${text.slice(-digits)}`;
  }

  toMinor(text: string, currency: string, exponent?: number): number | undefined {
    const digits = exponent ?? TABLE.get(currency);
    const match = DECIMAL.exec(text.trim());
    if (digits === undefined || match === null) {
      return undefined;
    }
    const whole = match[1] ?? '';
    const fraction = (match[2] ?? '').replace(/0+$/, '');
    if (fraction.length > digits) {
      return undefined;
    }
    const value = Number(`${whole}${fraction.padEnd(digits, '0')}`);
    return Number.isSafeInteger(value) ? value : undefined;
  }

  rescale(value: number, from: number, to: number): number | undefined {
    if (to >= from) {
      const scaled = value * 10 ** (to - from);
      return Number.isSafeInteger(scaled) ? scaled : undefined;
    }
    const divisor = 10 ** (from - to);
    return value % divisor === 0 ? value / divisor : undefined;
  }

  /**
   * The exponent of a currency, the given one first.
   * @throws {DeveloperError} `leyyo.payment.currency.unknown`.
   */
  private _exponentOf(currency: string, exponent: number | undefined): number {
    const digits = exponent ?? TABLE.get(currency);
    if (digits === undefined) {
      throw new DeveloperError(
        'leyyo.payment.currency.unknown',
        'The currency is not in ISO 4217',
        {
          currency,
          hint: 'Amounts are converted with the minor unit of their currency, which only known codes have.',
          fix: 'Give an active ISO 4217 code in upper case (EUR, TRY, JPY), or the exponent of the provider.',
        },
      );
    }
    return digits;
  }
}

/** The currencies of ISO 4217 and the conversion of amounts. */
export const paymentCurrencyTool: PaymentCurrencyTool = new PaymentCurrencyToolImpl();
