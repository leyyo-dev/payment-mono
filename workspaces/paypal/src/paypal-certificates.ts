import type { X509Certificate } from 'node:crypto';

/** The most certificates kept. */
const MAX_CERTIFICATES = 16;

/** How long a certificate that could not be had is not asked again: 30 seconds. */
const FAILURE_TTL_MS = 30_000;

/** The most failed certificates kept: their names come from notifications not verified yet. */
const MAX_FAILURES = 256;

/**
 * The most certificates fetched a minute: a notification names its certificate before it is
 * verified, so ever-new names would make a request each. PayPal rotates its certificate rarely.
 */
const MAX_FETCHES = 20;
const FETCH_WINDOW_MS = 60_000;

/**
 * The certificates a PayPal connection checks notifications with, by their address without the
 * query: kept until they expire, asked for once by concurrent calls, a failure kept for
 * `FAILURE_TTL_MS`, and `MAX_FETCHES` a minute at most. One per connection.
 */
export class PaypalCertificates {
  private readonly _kept = new Map<string, X509Certificate>();
  private readonly _failures = new Map<
    string,
    { readonly untilMs: number; readonly error: Error }
  >();
  private readonly _pending = new Map<string, Promise<X509Certificate>>();
  /** When the certificates of the last minute were fetched. */
  private _fetchedAtMs: readonly number[] = [];

  /**
   * @param _fetch fetches a certificate and checks it.
   * @param _tooMany the error of a certificate that is not fetched, over `MAX_FETCHES`.
   */
  constructor(
    private readonly _fetch: (url: URL) => Promise<X509Certificate>,
    private readonly _tooMany: () => Error,
  ) {}

  /** The certificate of an address; what `fetch` or `tooMany` give when it cannot be had. */
  async of(url: URL): Promise<X509Certificate> {
    const key = `${url.origin}${url.pathname}`;
    const now = Date.now();
    const kept = this._kept.get(key);
    if (kept !== undefined && Date.parse(kept.validTo) > now) {
      return kept;
    }
    const failure = this._failures.get(key);
    if (failure !== undefined && failure.untilMs > now) {
      throw failure.error;
    }
    let pending = this._pending.get(key);
    if (pending === undefined) {
      this._fetchedAtMs = this._fetchedAtMs.filter((at) => at > now - FETCH_WINDOW_MS);
      if (this._fetchedAtMs.length >= MAX_FETCHES) {
        throw this._tooMany();
      }
      this._fetchedAtMs = [...this._fetchedAtMs, now];
      pending = this._load(url, key).finally(() => this._pending.delete(key));
      this._pending.set(key, pending);
    }
    return pending;
  }

  /** Fetches a certificate and keeps it, or its failure. */
  private async _load(url: URL, key: string): Promise<X509Certificate> {
    this._failures.delete(key);
    try {
      const certificate = await this._fetch(url);
      this._keep(this._kept, key, certificate, MAX_CERTIFICATES);
      return certificate;
    } catch (error) {
      if (error instanceof Error) {
        this._keep(
          this._failures,
          key,
          { untilMs: Date.now() + FAILURE_TTL_MS, error },
          MAX_FAILURES,
        );
      }
      throw error;
    }
  }

  /** Adds an entry to a cache of at most `max`, in place of the oldest one. */
  private _keep<V>(cache: Map<string, V>, key: string, value: V, max: number): void {
    if (cache.size >= max && !cache.has(key)) {
      const [oldest] = cache.keys();
      if (oldest !== undefined) {
        cache.delete(oldest);
      }
    }
    cache.set(key, value);
  }
}
