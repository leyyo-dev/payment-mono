import { constants, createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import type { RequestSigner, SignableRequest } from '@leyyo/http';

/** A private key: PEM text or a key object. */
type AmazonpayKey = KeyObject | string;

/** The algorithm of the signatures, in `Authorization` and in the string to sign. */
export const PAYMENT_AMAZONPAY_ALGORITHM = 'AMZN-PAY-RSASSA-PSS-V2';

/** The salt length of `AMZN-PAY-RSASSA-PSS-V2` (the older `AMZN-PAY-RSASSA-PSS` used 20). */
const SALT_LENGTH = 32;

/** What signs the requests of a connection. */
export interface PaymentAmazonpayCredentials {
  /** The public key id, written into `Authorization`. */
  readonly publicKeyId: string;
  /** The private key, PEM or a key object. */
  readonly privateKey: AmazonpayKey;
  /** The region, sent in `x-amz-pay-region`. */
  readonly region: string;
  /** The host of the API, sent in `x-amz-pay-host`. */
  readonly host: string;
}

/** A request as it is signed: its method, path, query, the signed headers and the body. */
export interface PaymentAmazonpayCanonical {
  readonly method: string;
  /** The path, URI-encoded as sent (`/live/v2/checkoutSessions`). */
  readonly path: string;
  /** The query, as sent (`a=1&b=2`), or empty. */
  readonly query: string;
  /** The headers to sign; their names in any case. */
  readonly headers: Readonly<Record<string, string>>;
  /** The body as sent; empty without one. */
  readonly body: string | Uint8Array;
}

/**
 * Amazon Pay's request signature, `AMZN-PAY-RSASSA-PSS-V2`: a canonical request (the method, the
 * path, the sorted query, the sorted lower-case headers, their names and the hex SHA-256 of the
 * body), its hex SHA-256 after the algorithm's name, signed with RSASSA-PSS (SHA-256, MGF1
 * SHA-256, salt 32) and base64-encoded.
 * @see RFC 8017
 * @see RFC 3986
 */
export interface PaymentAmazonpaySigner {
  /** The canonical request, joined with `\n`. */
  canonicalRequest(request: PaymentAmazonpayCanonical): string;
  /** `AMZN-PAY-RSASSA-PSS-V2\n` and the lower-case hex SHA-256 of the canonical request. */
  stringToSign(canonicalRequest: string): string;
  /** The base64 RSASSA-PSS signature of `stringToSign`. */
  sign(privateKey: AmazonpayKey, stringToSign: string): string;
  /**
   * The signature of the payload of the Amazon Pay button (`createCheckoutSessionConfig`):
   * `AMZN-PAY-RSASSA-PSS-V2\n` and the hex SHA-256 of the payload, signed the same way.
   */
  signPayload(privateKey: AmazonpayKey, payload: string): string;
  /**
   * The request signer of `HttpClient`: `accept`, `content-type`, `x-amz-pay-date` (now),
   * `x-amz-pay-host`, `x-amz-pay-region` and the request's `x-amz-pay-idempotency-key` are
   * signed and sent with `Authorization`. `now` is for tests.
   */
  signer(credentials: () => PaymentAmazonpayCredentials, now?: () => Date): RequestSigner;
}

class PaymentAmazonpaySignerImpl implements PaymentAmazonpaySigner {
  canonicalRequest(request: PaymentAmazonpayCanonical): string {
    const headers = Object.entries(request.headers)
      .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, ' ')] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return [
      request.method,
      request.path,
      this._queryOf(request.query),
      ...headers.map(([name, value]) => `${name}:${value}`),
      '',
      headers.map(([name]) => name).join(';'),
      createHash('sha256').update(request.body).digest('hex'),
    ].join('\n');
  }

  stringToSign(canonicalRequest: string): string {
    const hash = createHash('sha256').update(canonicalRequest).digest('hex');
    return `${PAYMENT_AMAZONPAY_ALGORITHM}\n${hash}`;
  }

  sign(privateKey: AmazonpayKey, stringToSign: string): string {
    const key = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey;
    return sign('sha256', Buffer.from(stringToSign, 'utf8'), {
      key,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: SALT_LENGTH,
    }).toString('base64');
  }

  signPayload(privateKey: AmazonpayKey, payload: string): string {
    const hash = createHash('sha256').update(payload).digest('hex');
    return this.sign(privateKey, `${PAYMENT_AMAZONPAY_ALGORITHM}\n${hash}`);
  }

  signer(
    credentials: () => PaymentAmazonpayCredentials,
    now = (): Date => new Date(),
  ): RequestSigner {
    return (request: SignableRequest) => {
      const { publicKeyId, privateKey, region, host } = credentials();
      const url = new URL(request.url);
      const idempotencyKey = Object.entries(request.headers).find(
        ([name]) => name.toLowerCase() === 'x-amz-pay-idempotency-key',
      )?.[1];
      const headers: Record<string, string> = {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-amz-pay-date': this._dateOf(now()),
        'x-amz-pay-host': host,
        'x-amz-pay-region': region,
        ...(idempotencyKey === undefined ? {} : { 'x-amz-pay-idempotency-key': idempotencyKey }),
      };
      const canonical = this.canonicalRequest({
        method: request.method,
        path: url.pathname,
        query: url.search.slice(1),
        headers,
        body: request.body ?? '',
      });
      const signature = this.sign(privateKey, this.stringToSign(canonical));
      const signed = Object.keys(headers).sort().join(';');
      return {
        ...headers,
        authorization: `${PAYMENT_AMAZONPAY_ALGORITHM} PublicKeyId=${publicKeyId}, SignedHeaders=${signed}, Signature=${signature}`,
      };
    };
  }

  /** The query sorted by name, then value, every part encoded as RFC 3986 asks (`%20`, not `+`). */
  private _queryOf(query: string): string {
    if (query === '') {
      return '';
    }
    return [...new URLSearchParams(query)]
      .map(([name, value]) => [this._encode(name), this._encode(value)] as const)
      .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1))
      .map(([name, value]) => `${name}=${value}`)
      .join('&');
  }

  /** RFC 3986 encoding: only `A-Z a-z 0-9 - _ . ~` stay. */
  private _encode(text: string): string {
    return encodeURIComponent(text).replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  }

  /** The time as Amazon Pay's examples write it: `20190805T051457Z`. */
  private _dateOf(date: Date): string {
    return `${date.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
  }
}

/** Amazon Pay's request signature. */
export const paymentAmazonpaySigner: PaymentAmazonpaySigner = new PaymentAmazonpaySignerImpl();
