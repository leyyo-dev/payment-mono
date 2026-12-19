import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PaymentNotification } from '@leyyo/payment';

/** A file of `certs/`. */
const certFile = (name: string): string =>
  readFileSync(new URL(`./certs/${name}`, import.meta.url), 'utf8');

/**
 * A self-signed certificate that stands in for the signing certificate of Amazon SNS: made for
 * these tests only (`openssl req -x509 -newkey rsa:2048 -days 36500`), trusted by nothing.
 */
export const SNS_CERTIFICATE = certFile('sns.pem');

/** The private key of `SNS_CERTIFICATE`. */
const SNS_KEY = certFile('sns.key');

/** The SNS topic of the tests' notifications. */
export const TOPIC = 'arn:aws:sns:us-east-1:123456789012:velo-ipn';

/** Where the tests' certificate claims to live: an SNS host, fetched from the fake. */
export const CERT_URL = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-velo.pem';

/** The subscription URL of a confirmation, on an SNS host. */
export const SUBSCRIBE_URL =
  'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=velo&Token=t-1';

/** The fields SNS signs for each type, in their order. */
const SIGNED: Readonly<Record<string, readonly string[]>> = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: [
    'Message',
    'MessageId',
    'SubscribeURL',
    'Timestamp',
    'Token',
    'TopicArn',
    'Type',
  ],
};

/** An SNS message, signed with the tests' key as SNS signs (`SignatureVersion` 1 or 2). */
export function snsOf(
  fields: Readonly<Record<string, string>>,
  version: '1' | '2' = '2',
): Record<string, string> {
  const message: Record<string, string> = {
    MessageId: 'm-1',
    TopicArn: TOPIC,
    Timestamp: '2026-12-18T10:00:00.000Z',
    SignatureVersion: version,
    SigningCertURL: CERT_URL,
    ...fields,
  };
  const text = (SIGNED[message['Type'] ?? ''] ?? [])
    .filter((name) => message[name] !== undefined)
    .map((name) => `${name}\n${message[name] ?? ''}\n`)
    .join('');
  message['Signature'] = createSign(version === '1' ? 'RSA-SHA1' : 'RSA-SHA256')
    .update(text)
    .sign(SNS_KEY, 'base64');
  return message;
}

/** An SNS message as Amazon SNS posts it: JSON as `text/plain`. */
export function postOf(message: Readonly<Record<string, string>>): PaymentNotification {
  return {
    headers: {
      'content-type': 'text/plain; charset=UTF-8',
      'x-amz-sns-message-type': message['Type'] ?? '',
    },
    body: JSON.stringify(message),
  };
}

/** An instant payment notification of Amazon Pay about an object, in a signed SNS message. */
export function ipnOf(objectType: string, objectId: string): PaymentNotification {
  return postOf(
    snsOf({
      Type: 'Notification',
      Message: JSON.stringify({
        ReleaseEnvironment: 'Sandbox',
        MerchantID: 'A2VELO',
        ObjectType: objectType,
        ObjectId: objectId,
        ChargePermissionId: 'S01-5105180-3221187',
        NotificationType: 'STATE_CHANGE',
        NotificationId: 'n-1',
        NotificationVersion: 'V1',
      }),
    }),
  );
}
