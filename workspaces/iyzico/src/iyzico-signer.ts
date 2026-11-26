import { randomInt } from 'node:crypto';
import { webhookHmac } from '@leyyo/webhook-signature';
import type { RequestSigner, SignableRequest } from '@leyyo/http';

/** The credentials an `IYZWSv2` signature is made of. */
export interface PaymentIyzicoCredentials {
  /** The API key, written into the authorization. */
  readonly apiKey: string;
  /** The secret key, the key of the HMAC; it never travels. */
  readonly secretKey: string;
}

/**
 * iyzico's signatures: the `IYZWSv2` authorization of every request, and the `signature` of its
 * answers (both HMAC-SHA256 with the secret key, as hex).
 * @see RFC 2104
 */
export interface PaymentIyzicoSigner {
  /**
   * The value of `Authorization`: `IYZWSv2 ` and the base64 of
   * `apiKey:<apiKey>&randomKey:<randomKey>&signature:<hex HMAC-SHA256 of randomKey + uriPath + body>`.
   */
  authorization(
    credentials: PaymentIyzicoCredentials,
    randomKey: string,
    uriPath: string,
    body: string,
  ): string;
  /**
   * The request signer of `HttpClient`: a new random key per try in `x-iyzi-rnd`, the path of
   * the URL (without its query) and the body as sent.
   */
  signer(credentials: () => PaymentIyzicoCredentials): RequestSigner;
  /**
   * The `signature` of an answer: the hex HMAC-SHA256 of its parameters joined with `:`, prices
   * without trailing zeros (`10.50` as `10.5`, `10.0` as `10`).
   */
  responseSignature(
    secretKey: string,
    params: readonly (string | number | null | undefined)[],
  ): string;
}

const DECODER = new TextDecoder();

class PaymentIyzicoSignerImpl implements PaymentIyzicoSigner {
  authorization(
    credentials: PaymentIyzicoCredentials,
    randomKey: string,
    uriPath: string,
    body: string,
  ): string {
    const signature = webhookHmac.hmac(
      'sha256',
      credentials.secretKey,
      `${randomKey}${uriPath}${body}`,
      'hex',
    );
    const params = `apiKey:${credentials.apiKey}&randomKey:${randomKey}&signature:${signature}`;
    return `IYZWSv2 ${Buffer.from(params, 'utf8').toString('base64')}`;
  }

  signer(credentials: () => PaymentIyzicoCredentials): RequestSigner {
    return (request: SignableRequest) => {
      const randomKey = this._randomKey();
      const body = request.body === undefined ? '' : DECODER.decode(request.body);
      return {
        Authorization: this.authorization(
          credentials(),
          randomKey,
          new URL(request.url).pathname,
          body,
        ),
        'x-iyzi-rnd': randomKey,
      };
    };
  }

  responseSignature(
    secretKey: string,
    params: readonly (string | number | null | undefined)[],
  ): string {
    const data = params.map((p) => this._textOf(p)).join(':');
    return webhookHmac.hmac('sha256', secretKey, data, 'hex');
  }

  /** A parameter as signed: a decimal without trailing zeros, nothing for a missing one. */
  private _textOf(param: string | number | null | undefined): string {
    if (param === null || param === undefined) {
      return '';
    }
    const text = String(param);
    return /^-?\d+\.\d+$/.test(text) ? text.replace(/\.?0+$/, '') : text;
  }

  /** The time in milliseconds and nine random digits, as iyzico's own examples make it. */
  private _randomKey(): string {
    return `${String(Date.now())}${String(randomInt(0, 1_000_000_000)).padStart(9, '0')}`;
  }
}

/** iyzico's request and answer signatures. */
export const paymentIyzicoSigner: PaymentIyzicoSigner = new PaymentIyzicoSignerImpl();
