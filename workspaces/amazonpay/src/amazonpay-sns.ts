import { createVerify, X509Certificate } from 'node:crypto';

/** A message of Amazon SNS as it is posted to an HTTPS subscription, the fields that are read. */
export interface AmazonpaySnsMessage {
  readonly Type: string;
  readonly MessageId: string;
  readonly TopicArn: string;
  readonly Message: string;
  readonly Timestamp: string;
  readonly SignatureVersion: string;
  readonly Signature: string;
  readonly SigningCertURL: string;
  readonly Subject?: string;
  readonly Token?: string;
  readonly SubscribeURL?: string;
}

/** The kinds of SNS messages. */
const TYPES = new Set(['Notification', 'SubscriptionConfirmation', 'UnsubscribeConfirmation']);

/**
 * The host of an SNS endpoint: `sns.<region>.amazonaws.com` (and `.com.cn` in China), the only one
 * a certificate or a subscription URL is taken from.
 */
const SNS_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/;

/** The algorithm of each `SignatureVersion`. */
const ALGORITHMS: Readonly<Record<string, string>> = { '1': 'RSA-SHA1', '2': 'RSA-SHA256' };

/** The most certificates kept; SNS rotates its certificate rarely. */
const MAX_CERTIFICATES = 16;

/** The text of a URL, fetched by the connection's client. */
type FetchText = (url: URL) => Promise<string>;

/**
 * Verifies messages of Amazon SNS, as Amazon's own validators do: the certificate is taken only
 * from an `https` URL of an SNS host and ending in `.pem`, cached by its URL; the signature
 * (`SignatureVersion` 1 SHA1withRSA, 2 SHA256withRSA) covers the documented fields of the message
 * in their order, each as its name and its value on lines of their own. One per connection.
 * @see https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html
 */
export class AmazonpaySns {
  private readonly _certificates = new Map<string, X509Certificate>();

  /**
   * @param _fetchText fetches the text of a certificate or a subscription URL.
   * @param _baseUrl when given, the path of an SNS URL is fetched from here instead of its host
   * (a proxy, a test server); the host of the URL is still checked.
   */
  constructor(
    private readonly _fetchText: FetchText,
    private readonly _baseUrl: string | undefined,
  ) {}

  /**
   * The message of a body, its fields checked; the reason of a refusal otherwise.
   */
  parse(text: string): AmazonpaySnsMessage | string {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return 'payload';
    }
    if (typeof value !== 'object' || value === null) {
      return 'payload';
    }
    const message = value as Readonly<Record<string, unknown>>;
    const required = [
      'Type',
      'MessageId',
      'TopicArn',
      'Message',
      'Timestamp',
      'SignatureVersion',
      'Signature',
      'SigningCertURL',
    ];
    if (required.some((name) => typeof message[name] !== 'string')) {
      return 'payload';
    }
    const parsed = message as unknown as AmazonpaySnsMessage;
    if (!TYPES.has(parsed.Type)) {
      return 'type';
    }
    if (parsed.Type !== 'Notification' && typeof parsed.SubscribeURL !== 'string') {
      return 'payload';
    }
    return parsed;
  }

  /**
   * Whether the signature of a message is SNS's: `undefined` when it is, the reason otherwise.
   * Fetches the certificate the first time its URL is seen.
   */
  async check(message: AmazonpaySnsMessage, now = new Date()): Promise<string | undefined> {
    const algorithm = ALGORITHMS[message.SignatureVersion];
    if (algorithm === undefined) {
      return 'signature-version';
    }
    const url = this.snsUrlOf(message.SigningCertURL);
    if (!url?.pathname.endsWith('.pem')) {
      return 'certificate-url';
    }
    const certificate = await this._certificateOf(url);
    if (certificate === undefined) {
      return 'certificate';
    }
    if (now < new Date(certificate.validFrom) || now > new Date(certificate.validTo)) {
      return 'certificate';
    }
    const isValid = createVerify(algorithm)
      .update(this._stringToSign(message), 'utf8')
      .verify(certificate.publicKey, message.Signature, 'base64');
    return isValid ? undefined : 'signature';
  }

  /** Confirms a subscription: a `GET` of its `SubscribeURL`, checked like a certificate's. */
  async confirm(message: AmazonpaySnsMessage): Promise<boolean> {
    const url = this.snsUrlOf(message.SubscribeURL ?? '');
    if (url === undefined) {
      return false;
    }
    await this._fetchText(this._targetOf(url));
    return true;
  }

  /** An `https` URL of an SNS host; `undefined` for any other. */
  snsUrlOf(text: string): URL | undefined {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return undefined;
    }
    return url.protocol === 'https:' && SNS_HOST.test(url.hostname) && url.port === ''
      ? url
      : undefined;
  }

  /** The certificate of a URL, from the cache or fetched; `undefined` when it is no certificate. */
  private async _certificateOf(url: URL): Promise<X509Certificate | undefined> {
    const key = url.href;
    const cached = this._certificates.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const pem = await this._fetchText(this._targetOf(url));
    let certificate: X509Certificate;
    try {
      certificate = new X509Certificate(pem);
    } catch {
      return undefined;
    }
    if (this._certificates.size >= MAX_CERTIFICATES) {
      const [oldest] = this._certificates.keys();
      if (oldest !== undefined) {
        this._certificates.delete(oldest);
      }
    }
    this._certificates.set(key, certificate);
    return certificate;
  }

  /** Where a checked SNS URL is fetched from: itself, or its path and query on the base URL. */
  private _targetOf(url: URL): URL {
    if (this._baseUrl === undefined) {
      return url;
    }
    return new URL(`${url.pathname}${url.search}`, this._baseUrl);
  }

  /** The text SNS signs: the fields of the message's type in their order, name and value per line. */
  private _stringToSign(message: AmazonpaySnsMessage): string {
    const names =
      message.Type === 'Notification'
        ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type']
        : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
    const fields = message as unknown as Readonly<Record<string, string | undefined>>;
    return names
      .filter((name) => fields[name] !== undefined)
      .map((name) => `${name}\n${fields[name] ?? ''}\n`)
      .join('');
  }
}
