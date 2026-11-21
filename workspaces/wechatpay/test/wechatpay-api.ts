import {
  createCipheriv,
  createSign,
  generateKeyPairSync,
  createVerify,
  randomBytes,
} from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

// The key pair and the certificate below are the published test material of WeChat Pay's own
// SDK, wechatpay-apiv3/wechatpay-go (utils/sign_test.go and core/notify/notify_test.go, a
// self-signed "Default Company Ltd" certificate of that key): no merchant's keys. The key's
// label is "TESTING KEY", as in that SDK, so no scanner reads it as a leaked one.

/** The test private key of wechatpay-go (`utils/sign_test.go`), PKCS #8. */
export const SDK_TEST_KEY = `-----BEGIN TESTING KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDZUJN33V+dSfvd
fL0Mu+39XrZNXFFMQSy1V15FpncHeV47SmV0TzTqZc7hHB0ddqAdDi8Z5k3TKqb7
6sOwYr5TcAfuR6PIPaleyE0/0KrljBum2Isa2Nyq7Dgc3ElBQ6YN4l/a+DpvKaz1
FSKmKrhLNskqokWVSlu4g8OlKlbPXQ9ibII14MZRQrrkTmHYHzfi7GXXM0thAKuR
0HNvyhTHBh4/lrYM3GaMvmWwkwvsMavnOex6+eioZHBOb1/EIZ/LzC6zuHArPpyW
3daGaZ1rtQB1vVzTyERAVVFsXXgBHvfFud3w3ShsJYk8JvMwK2RpJ5/gV0QSARcm
LDRUAlPzAgMBAAECggEBAMc7rDeUaXiWv6bMGbZ3BTXpg1FhdddnWUnYE8HfX/km
OFI7XtBHXcgYFpcjYz4D5787pcsk7ezPidAj58zqenuclmjKnUmT3pfbI5eCA2v4
C9HnbYDrmUPK1ZcADtka4D6ScDccpNYNa1g2TFHzkIrEa6H+q7S3O2fqxY/DRVtN
0JIXalBb8daaqL5QVzSmM2BMVnHy+YITJWIkP2a3pKs9C0W65JGDsnG0wVrHinHF
+cnhFZIbaPEI//DAFMc9NkrWOKVRTEgcCUxCFaHOZVNxDWZD7A2ZfJB2rK6eg//y
gEiFDR2h6mTaDowMB4YF2n2dsIO4/dCG8vPHI20jn4ECgYEA/ZGu6lEMlO0XZnam
AZGtiNgLcCfM/C2ZERZE7QTRPZH1WdK92Al9ndldsswFw4baJrJLCmghjF/iG4zi
hhBvLnOLksnZUfjdumxoHDWXo2QBWbI5QsWIE7AuTiWgWj1I7X4fCXSQf6i+M/y2
6TogQ7d0ANpZFyOkTNMn/tiJvLECgYEA22XqlamG/yfAGWery5KNH2DGlTIyd6xJ
WtJ9j3jU99lZ0bCQ5xhiBbU9ImxCi3zgTsoqLWgA/p00HhNFNoUcTl9ofc0G3zwT
D1y0ZzcnVKxGJdZ6ohW52V0hJStAigtjYAsUgjm7//FH7PiQDBDP1Wa6xSRkDQU/
aSbQxvEE8+MCgYEA3bb8krW7opyM0XL9RHH0oqsFlVO30Oit5lrqebS0oHl3Zsr2
ZGgoBlWBsEzk3UqUhTFwm/DhJLTSJ/TQPRkxnhQ5/mewNhS9C7yua7wQkzVmWN+V
YeUGTvDGDF6qDz12/vJAgSwDDRym8x4NcXD5tTw7mmNRcwIfL22SkysThIECgYAV
BgccoEoXWS/HP2/u6fQr9ZIR6eV8Ij5FPbZacTG3LlS1Cz5XZra95UgebFFUHHtC
EY1JHJY7z8SWvTH8r3Su7eWNaIAoFBGffzqqSVazfm6aYZsOvRY6BfqPHT3p/H1h
Tq6AbBffxrcltgvXnCTORjHPglU0CjSxVs7awW3AEQKBgB5WtaC8VLROM7rkfVIq
+RXqE5vtJfa3e3N7W3RqxKp4zHFAPfr82FK5CX2bppEaxY7SEZVvVInKDc5gKdG/
jWNRBmvvftZhY59PILHO2X5vO4FXh7suEjy6VIh0gsnK36mmRboYIBGsNuDHjXLe
BDa+8mDLkWu5nHEhOxy2JJZl
-----END TESTING KEY-----`.replace(/TESTING KEY/g, 'PRIVATE KEY');

/** The certificate of the same key in wechatpay-go (`core/notify/notify_test.go`), serial `D7CE59D1F522D701`. */
export const SDK_TEST_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIDVzCCAj+gAwIBAgIJANfOWdH1ItcBMA0GCSqGSIb3DQEBCwUAMEIxCzAJBgNV
BAYTAlhYMRUwEwYDVQQHDAxEZWZhdWx0IENpdHkxHDAaBgNVBAoME0RlZmF1bHQg
Q29tcGFueSBMdGQwHhcNMjEwNDI3MDg1NTIzWhcNMzEwNDI1MDg1NTIzWjBCMQsw
CQYDVQQGEwJYWDEVMBMGA1UEBwwMRGVmYXVsdCBDaXR5MRwwGgYDVQQKDBNEZWZh
dWx0IENvbXBhbnkgTHRkMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA
2VCTd91fnUn73Xy9DLvt/V62TVxRTEEstVdeRaZ3B3leO0pldE806mXO4RwdHXag
HQ4vGeZN0yqm++rDsGK+U3AH7kejyD2pXshNP9Cq5YwbptiLGtjcquw4HNxJQUOm
DeJf2vg6byms9RUipiq4SzbJKqJFlUpbuIPDpSpWz10PYmyCNeDGUUK65E5h2B83
4uxl1zNLYQCrkdBzb8oUxwYeP5a2DNxmjL5lsJML7DGr5znsevnoqGRwTm9fxCGf
y8wus7hwKz6clt3Whmmda7UAdb1c08hEQFVRbF14AR73xbnd8N0obCWJPCbzMCtk
aSef4FdEEgEXJiw0VAJT8wIDAQABo1AwTjAdBgNVHQ4EFgQUT1c7nd/SUO76HSoZ
umNUJv1R5PwwHwYDVR0jBBgwFoAUT1c7nd/SUO76HSoZumNUJv1R5PwwDAYDVR0T
BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAfTjxKRQMzNB/U6ZoCUS+BSNfa2Oh
0plMN6ZuzwiVVZwg1jywvv5yv04koS7Pd4i9E4gt9ZBUQXlpq+A3oOCEEHNRR6b2
kyazGRM7s0OP5X21WrbpSmKmU6K7hkfx30yYs08LVs/Q8DIhvaj1FCFeJzUCzYn/
fHMq4tsbKO0dKAeydPM/nrUZBmaYQVKMVOORGLFjFKVO7JV6Kq/R86ouhjEPgJOe
2xulNBUcjicqtZlBdEh/PWCYP2SpGVDclKm8jeo175T3EVAkdKzzmfpxtMmnMlmq
cTJOU9TxuGvNASMtjj7pYIerTx+xgZDXEVBWFW9PjJ0TV06tCRsgSHItgg==
-----END CERTIFICATE-----`;

/** The SHA256withRSA signature of `source` with `SDK_TEST_KEY`, as wechatpay-go's test expects it. */
export const SDK_TEST_SIGNATURE =
  'BKyAfU4iMCuvXMXS0Wzam3V/cnxZ+JaqigPM5OhljS2iOT95OO6Fsuml2JkFANJU9K6q9bLlDhPXuoVz+pp4hAm6pHU4ld815U4jsKu1RkyaII+1CYBUYC8TK0XtJ8FwUXXz8vZHh58rrAVN1XwNyvD1vfpxrMT4SL536GLwvpUHlCqIMzoZUguLli/K8V29QiOhuH6IEqLNJn8e9b3nwNcQ7be3CzYGpDAKBfDGPCqCv8Rw5zndhlffk2FEA70G4hvMwe51qMN/RAJbknXG23bSlObuTCN7Ndj1aJGH6/L+hdwfLpUtJm4QYVazzW7DFD27EpSQEqA8bX9+8m1rLg==';

/** The merchant's key pair, made for the tests. */
const MERCHANT = generateKeyPairSync('rsa', { modulusLength: 2048 });

/** The APIv3 key of the tests: 32 made-up characters. */
const API_V3_KEY = 'velo0000velo1111velo2222velo3333';

/** The options of the tests: made up; WeChat Pay's side is the SDK's test certificate. */
export const KEYS = {
  mchid: '1900000109',
  appid: 'wxd678efh567hg6787',
  privateKey: MERCHANT.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  serialNo: '5157F09EFDC096DE15EBE81A47057A7232F1B8E1',
  apiV3Key: API_V3_KEY,
  platformPublicKey: SDK_TEST_CERTIFICATE,
  notifyUrl: 'https://velo.example/payments/wechat',
};

/** The serial of the SDK's test certificate, which `Wechatpay-Serial` carries. */
export const SERIAL = 'D7CE59D1F522D701';

/**
 * Whether the request's `Authorization` is a valid `WECHATPAY2-SHA256-RSA2048` signature of
 * `METHOD\nURL\ntimestamp\nnonce\nbody\n`, checked here with the merchant's public key.
 */
export function isSigned(request: TestHttpRequest): boolean {
  const authorization = String(request.headers.authorization);
  const prefix = 'WECHATPAY2-SHA256-RSA2048 ';
  if (!authorization.startsWith(prefix)) {
    return false;
  }
  const fields: {
    mchid?: string;
    serial_no?: string;
    timestamp?: string;
    nonce_str?: string;
    signature?: string;
  } = Object.fromEntries(
    [...authorization.slice(prefix.length).matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]),
  ) as Record<string, string | undefined>;
  if (fields.mchid !== KEYS.mchid || fields.serial_no !== KEYS.serialNo) {
    return false;
  }
  const message = `${request.method}\n${request.url}\n${fields.timestamp ?? ''}\n${fields.nonce_str ?? ''}\n${request.text}\n`;
  return createVerify('RSA-SHA256')
    .update(message)
    .verify(MERCHANT.publicKey, fields.signature ?? '', 'base64');
}

/** WeChat Pay's signature headers of a text, signed with the SDK's test key. */
export function signedHeaders(
  text: string,
  timestamp = Math.floor(Date.now() / 1000),
  serial = SERIAL,
): Record<string, string> {
  const nonce = randomBytes(16).toString('hex');
  const signature = createSign('RSA-SHA256')
    .update(`${String(timestamp)}\n${nonce}\n${text}\n`)
    .sign(SDK_TEST_KEY, 'base64');
  return {
    'wechatpay-timestamp': String(timestamp),
    'wechatpay-nonce': nonce,
    'wechatpay-signature': signature,
    'wechatpay-serial': serial,
  };
}

/** A signed answer of WeChat Pay. */
export function signedOf(body: unknown, status = 200): TestHttpReply {
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    status,
    headers: {
      ...signedHeaders(text),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: text }),
  };
}

/** An order as WeChat Pay answers its query. */
export function orderOf(id: string, state = 'SUCCESS', total = 1050): Record<string, unknown> {
  return {
    appid: KEYS.appid,
    mchid: KEYS.mchid,
    out_trade_no: id,
    transaction_id: '4200000000202611210000000001',
    trade_type: 'NATIVE',
    trade_state: state,
    trade_state_desc: 'fake',
    amount: { total, payer_total: total, currency: 'CNY', payer_currency: 'CNY' },
  };
}

/** WeChat Pay's error answer, `{ code, message }`, unsigned. */
export function errorOf(status: number, code: string): TestHttpReply {
  return { status, body: { code, message: 'fake' } };
}

/** How the fake answers every request: by the method and the path. */
export function answerOf(request: TestHttpRequest): TestHttpReply {
  if (!isSigned(request)) {
    return errorOf(401, 'SIGN_ERROR');
  }
  const { method, path } = request;
  const body = (request.body ?? {}) as Readonly<Record<string, unknown>>;
  if (path === '/v3/pay/transactions/native') {
    return signedOf({ code_url: 'weixin://wxpay/bizpayurl/up?pr=NwY5Mz9&groupid=00' });
  }
  if (path === '/v3/pay/transactions/h5') {
    return signedOf({
      h5_url: 'https://wx.tenpay.com/cgi-bin/mmpayweb-bin/checkmweb?prepay_id=wx2016&package=1',
    });
  }
  const close = /^\/v3\/pay\/transactions\/out-trade-no\/([^/]+)\/close$/.exec(path)?.[1];
  if (close !== undefined && method === 'POST') {
    return signedOf(undefined, 204);
  }
  const id = /^\/v3\/pay\/transactions\/out-trade-no\/([^/]+)$/.exec(path)?.[1];
  if (id !== undefined) {
    return signedOf(orderOf(id));
  }
  if (path === '/v3/refund/domestic/refunds') {
    const amount = body['amount'] as Readonly<Record<string, unknown>>;
    return signedOf({
      refund_id: '50000000382019052709732678859',
      out_refund_no: body['out_refund_no'],
      out_trade_no: body['out_trade_no'],
      channel: 'ORIGINAL',
      status: 'PROCESSING',
      amount: { refund: amount['refund'], total: amount['total'], currency: 'CNY' },
    });
  }
  return errorOf(404, 'RESOURCE_NOT_EXISTS');
}

/** A notification of WeChat Pay: the resource encrypted with the APIv3 key, the body signed. */
export function notificationOf(
  type = 'TRANSACTION.SUCCESS',
  resource: Readonly<Record<string, unknown>> = orderOf('R-1001'),
  timestamp = Math.floor(Date.now() / 1000),
  key = API_V3_KEY,
): PaymentNotification {
  const nonce = 'Kj7QIyUiYx1q';
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(nonce));
  cipher.setAAD(Buffer.from('transaction'));
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(resource), 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const body = JSON.stringify({
    id: 'EV-2018022511223320873',
    create_time: '2026-11-21T10:00:00+08:00',
    resource_type: 'encrypt-resource',
    event_type: type,
    summary: 'fake',
    resource: {
      original_type: 'transaction',
      algorithm: 'AEAD_AES_256_GCM',
      ciphertext: encrypted.toString('base64'),
      associated_data: 'transaction',
      nonce,
    },
  });
  return { headers: signedHeaders(body, timestamp), body };
}
