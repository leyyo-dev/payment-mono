import {
  createDecipheriv,
  createSign,
  createVerify,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import type { RequestSigner, SignableRequest } from '@leyyo/http';

/** The scheme of `Authorization`. */
export const PAYMENT_WECHATPAY_SCHEME = 'WECHATPAY2-SHA256-RSA2048';

/** What signs the requests of a connection. */
export interface PaymentWechatpayCredentials {
  /** The merchant id. */
  readonly mchid: string;
  /** The serial number of the merchant's API certificate. */
  readonly serialNo: string;
  /** The private key of the API certificate. */
  readonly privateKey: KeyObject | string;
}

/** What a signed answer or notification carries in its headers. */
export interface PaymentWechatpaySigned {
  /** `Wechatpay-Timestamp`: seconds since the epoch. */
  readonly timestamp: string;
  /** `Wechatpay-Nonce`. */
  readonly nonce: string;
  /** `Wechatpay-Signature`: base64. */
  readonly signature: string;
  /** The body as it came. */
  readonly body: string | Uint8Array;
}

/** An encrypted resource of a notification. */
export interface PaymentWechatpayResource {
  /** The base64 cipher text, the 16-byte tag at its end. */
  readonly ciphertext: string;
  /** The nonce (12 characters). */
  readonly nonce: string;
  /** The associated data; empty when missing. */
  readonly associatedData?: string | undefined;
}

/**
 * WeChat Pay API v3's signatures: SHA256withRSA (RSASSA-PKCS1-v1_5) of
 * `METHOD\nURL\ntimestamp\nnonce\nbody\n` in `Authorization: WECHATPAY2-SHA256-RSA2048 ...`; the
 * answers and notifications signed by WeChat Pay over `timestamp\nnonce\nbody\n`; and the
 * AEAD_AES_256_GCM resources of the notifications, decrypted with the APIv3 key.
 * @see RFC 8017
 * @see NIST SP 800-38D
 */
export interface PaymentWechatpaySigner {
  /** The text a request signs: `METHOD\nURL\ntimestamp\nnonce\nbody\n`, the URL its path and query. */
  message(method: string, url: string, timestamp: string, nonce: string, body: string): string;
  /** The base64 SHA256withRSA signature of `message`. */
  sign(privateKey: KeyObject | string, message: string): string;
  /** The value of `Authorization` for a request. */
  authorization(
    credentials: PaymentWechatpayCredentials,
    method: string,
    url: string,
    timestamp: string,
    nonce: string,
    body: string,
  ): string;
  /** Whether WeChat Pay's signature of an answer or a notification is valid with its public key. */
  isValid(publicKey: KeyObject | string, signed: PaymentWechatpaySigned): boolean;
  /**
   * The plain text of an encrypted resource: AES-GCM with the APIv3 key (32 bytes: AES-256), the
   * tag the last 16 bytes of the cipher text.
   * @throws {Error} of `node:crypto` for a wrong key, a changed text or tag.
   */
  decrypt(key: string, resource: PaymentWechatpayResource): string;
  /**
   * The request signer of `HttpClient`: a timestamp and a nonce per try, `Accept` and
   * `Authorization`.
   */
  signer(credentials: () => PaymentWechatpayCredentials): RequestSigner;
}

/** The letters of a nonce. */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** The length of the GCM tag. */
const TAG_BYTES = 16;

const DECODER = new TextDecoder();

class PaymentWechatpaySignerImpl implements PaymentWechatpaySigner {
  message(method: string, url: string, timestamp: string, nonce: string, body: string): string {
    return `${method}\n${url}\n${timestamp}\n${nonce}\n${body}\n`;
  }

  sign(privateKey: KeyObject | string, message: string): string {
    return createSign('RSA-SHA256').update(message).sign(privateKey, 'base64');
  }

  authorization(
    credentials: PaymentWechatpayCredentials,
    method: string,
    url: string,
    timestamp: string,
    nonce: string,
    body: string,
  ): string {
    const signature = this.sign(
      credentials.privateKey,
      this.message(method, url, timestamp, nonce, body),
    );
    return (
      `${PAYMENT_WECHATPAY_SCHEME} mchid="${credentials.mchid}",nonce_str="${nonce}",` +
      `signature="${signature}",timestamp="${timestamp}",serial_no="${credentials.serialNo}"`
    );
  }

  isValid(publicKey: KeyObject | string, signed: PaymentWechatpaySigned): boolean {
    const body = typeof signed.body === 'string' ? signed.body : DECODER.decode(signed.body);
    try {
      return createVerify('RSA-SHA256')
        .update(`${signed.timestamp}\n${signed.nonce}\n${body}\n`)
        .verify(publicKey, signed.signature, 'base64');
    } catch {
      // A signature that is no base64 of the key's size.
      return false;
    }
  }

  decrypt(key: string, resource: PaymentWechatpayResource): string {
    const secret = Buffer.from(key, 'utf8');
    const data = Buffer.from(resource.ciphertext, 'base64');
    const decipher = createDecipheriv(
      `aes-${String(secret.length * 8)}-gcm` as 'aes-256-gcm',
      secret,
      Buffer.from(resource.nonce, 'utf8'),
    );
    decipher.setAAD(Buffer.from(resource.associatedData ?? '', 'utf8'));
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
    return Buffer.concat([
      decipher.update(data.subarray(0, data.length - TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
  }

  signer(credentials: () => PaymentWechatpayCredentials): RequestSigner {
    return (request: SignableRequest) => {
      const url = new URL(request.url);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const nonce = [...randomBytes(32)].map((b) => ALPHABET[b % ALPHABET.length]).join('');
      const body = request.body === undefined ? '' : DECODER.decode(request.body);
      return {
        Accept: 'application/json',
        Authorization: this.authorization(
          credentials(),
          request.method,
          `${url.pathname}${url.search}`,
          timestamp,
          nonce,
          body,
        ),
      };
    };
  }
}

/** WeChat Pay API v3's request, answer and notification signatures. */
export const paymentWechatpaySigner: PaymentWechatpaySigner = new PaymentWechatpaySignerImpl();
