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
const SNS_HOST = /^sns\.[a-z]{2,4}(-[a-z]+){1,2}-\d{1,2}\.amazonaws\.com(\.cn)?$/;

/** The path of a certificate of SNS. */
const CERTIFICATE_PATH = /^\/SimpleNotificationService(-[A-Za-z0-9]+)?\.pem$/;

/** The algorithm of each `SignatureVersion`. */
const ALGORITHMS: Readonly<Record<string, string>> = { '1': 'RSA-SHA1', '2': 'RSA-SHA256' };

/** The most certificates kept; SNS rotates its certificate rarely. */
const MAX_CERTIFICATES = 16;

/** How long a certificate that could not be had is not asked again: 30 seconds. */
const FAILURE_TTL_MS = 30_000;

/** The most failed certificates kept: their names come from notifications not verified yet. */
const MAX_FAILURES = 256;

/**
 * The most certificates fetched a minute: a notification names its certificate before it is
 * verified, so ever-new names would make a request each. SNS rotates its certificate rarely.
 */
const MAX_FETCHES = 20;
const FETCH_WINDOW_MS = 60_000;

/** The text of a URL, fetched by the connection's client; `undefined` when SNS does not have it. */
type FetchText = (url: URL) => Promise<string | undefined>;

/** A certificate that could not be had; `error` when the request failed. */
interface CertificateFailure {
  readonly untilMs: number;
  readonly error?: Error;
}

/**
 * Verifies messages of Amazon SNS, as Amazon's own validators do: the certificate is taken only
 * from an `https` URL of an SNS host and ending in `.pem`, cached by its URL; the signature
 * (`SignatureVersion` 1 SHA1withRSA, 2 SHA256withRSA) covers the documented fields of the message
 * in their order, each as its name and its value on lines of their own. One per connection.
 * @see https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html
 */
export class AmazonpaySns {
  private readonly _certificates = new Map<string, X509Certificate>();
  private readonly _failures = new Map<string, CertificateFailure>();
  private readonly _pending = new Map<string, Promise<X509Certificate | undefined>>();
  /** When the certificates of the last minute were fetched. */
  private _fetchedAtMs: readonly number[] = [];

  /**
   * @param _fetchText fetches the text of a certificate or a subscription URL.
   * @param _baseUrl when given, the path of an SNS URL is fetched from here instead of its host
   * (a proxy, a test server); the host of the URL is still checked.
   * @param _tooMany the error of a certificate that is not fetched, over `MAX_FETCHES`.
   */
  constructor(
    private readonly _fetchText: FetchText,
    private readonly _baseUrl: string | undefined,
    private readonly _tooMany: () => Error,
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
    if (url?.search !== '' || !CERTIFICATE_PATH.test(url.pathname)) {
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
    return (await this._fetchText(this._targetOf(url))) !== undefined;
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

  /**
   * The certificate of a URL, from the cache or fetched, once for concurrent calls; `undefined`
   * when it is no certificate. A failure is kept for `FAILURE_TTL_MS`. Over `MAX_FETCHES` a minute
   * nothing is fetched: a certificate that is kept still serves, a new one waits for the sender's
   * next try.
   */
  private async _certificateOf(url: URL): Promise<X509Certificate | undefined> {
    const key = url.href;
    const cached = this._certificates.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const failure = this._failures.get(key);
    if (failure !== undefined && failure.untilMs > Date.now()) {
      if (failure.error !== undefined) {
        throw failure.error;
      }
      return undefined;
    }
    let pending = this._pending.get(key);
    if (pending === undefined) {
      const now = Date.now();
      this._fetchedAtMs = this._fetchedAtMs.filter((at) => at > now - FETCH_WINDOW_MS);
      if (this._fetchedAtMs.length >= MAX_FETCHES) {
        throw this._tooMany();
      }
      this._fetchedAtMs = [...this._fetchedAtMs, now];
      pending = this._fetchCertificate(url, key).finally(() => this._pending.delete(key));
      this._pending.set(key, pending);
    }
    return pending;
  }

  /** Fetches a certificate and keeps it, or its failure. */
  private async _fetchCertificate(url: URL, key: string): Promise<X509Certificate | undefined> {
    this._failures.delete(key);
    let certificate: X509Certificate | undefined;
    try {
      certificate = this._parse(await this._fetchText(this._targetOf(url)));
    } catch (error) {
      if (error instanceof Error) {
        const untilMs = Date.now() + FAILURE_TTL_MS;
        this._keep(this._failures, key, { untilMs, error }, MAX_FAILURES);
      }
      throw error;
    }
    if (certificate === undefined) {
      this._keep(this._failures, key, { untilMs: Date.now() + FAILURE_TTL_MS }, MAX_FAILURES);
    } else {
      this._keep(this._certificates, key, certificate, MAX_CERTIFICATES);
    }
    return certificate;
  }

  /** The certificate of a PEM text; `undefined` when it is none. */
  private _parse(pem: string | undefined): X509Certificate | undefined {
    try {
      return pem === undefined ? undefined : new X509Certificate(pem);
    } catch {
      return undefined;
    }
  }

  /** Adds an entry to a cache of at most `max`, in place of the oldest one. */
  private _keep<V>(cache: Map<string, V>, key: string, value: V, max: number): void {
    if (cache.size >= max) {
      const [oldest] = cache.keys();
      if (oldest !== undefined) {
        cache.delete(oldest);
      }
    }
    cache.set(key, value);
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
