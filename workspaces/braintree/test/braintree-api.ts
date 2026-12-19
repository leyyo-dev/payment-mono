import { createHash, createHmac } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up. */
export const KEYS = {
  publicKey: 'velo-public',
  privateKey: 'velo-private',
  currency: 'EUR',
};

/** The id of a transaction the fake knows (a global id of the GraphQL API). */
export const TRANSACTION_ID = 'dHJhbnNhY3Rpb25fdmVsbzE';

/** A `Transaction` as the GraphQL API answers it. */
export function transactionOf(
  id: string,
  status: string,
  refunds: readonly Readonly<Record<string, unknown>>[] = [],
): Readonly<Record<string, unknown>> {
  return {
    id,
    status,
    orderId: 'R-1001',
    amount: { value: '10.50', currencyCode: 'EUR' },
    refunds,
  };
}

/** The id of a dispute the fake knows: the global id of the legacy id `velodispute1`. */
export const DISPUTE_ID = 'ZGlzcHV0ZV92ZWxvZGlzcHV0ZTE';

/** The id of a customer the fake knows (a global id of the GraphQL API). */
export const CUSTOMER_ID = 'Y3VzdG9tZXJfdmVsbzE';

/** The id of the vaulted payment method the fake answers. */
export const METHOD_ID = 'cGF5bWVudG1ldGhvZF9jY192ZWxvMQ';

/** A `Dispute` as the GraphQL API answers it. */
export function disputeOf(
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    id: DISPUTE_ID,
    status,
    type: 'CHARGEBACK',
    amountDisputed: { value: '10.50', currencyCode: 'EUR' },
    responseDeadline: '2026-12-30T05:59:59.000000Z',
    replyByDate: '2026-12-31',
    processorResponse: { reason: 'FRAUD', reasonCode: '10.4' },
    transaction: { id: TRANSACTION_ID },
    ...extra,
  };
}

/** A vaulted card as the GraphQL API answers it. */
export function methodOf(
  id = METHOD_ID,
  details: Readonly<Record<string, unknown>> = {
    __typename: 'CreditCardDetails',
    brandCode: 'VISA',
    last4: '1111',
    expirationMonth: '09',
    expirationYear: '2030',
  },
): Readonly<Record<string, unknown>> {
  return { id, customer: { id: CUSTOMER_ID }, details };
}

/** The `paymentMethods` of a customer as the GraphQL API answers them. */
export function methodsOf(
  nodes: readonly Readonly<Record<string, unknown>>[],
  endCursor?: string,
): Readonly<Record<string, unknown>> {
  return {
    node: {
      id: CUSTOMER_ID,
      paymentMethods: {
        pageInfo: { hasNextPage: endCursor !== undefined, endCursor: endCursor ?? null },
        edges: nodes.map((node) => ({ node })),
      },
    },
  };
}

/** The GraphQL request of a fake call: its operation and its variables. */
export function callOf(request: TestHttpRequest): {
  readonly operation: string;
  readonly variables: Readonly<Record<string, unknown>>;
} {
  const body = request.body as { query: string; variables: Readonly<Record<string, unknown>> };
  const operation = /^(?:query|mutation) (\w+)/.exec(body.query)?.[1] ?? '';
  return { operation, variables: body.variables };
}

/** An error answer of the GraphQL API: a `200` with `errors`. */
export function errorOf(errorClass: string, legacyCode?: string): TestHttpReply {
  return {
    status: 200,
    body: {
      data: null,
      errors: [
        {
          message: 'fake',
          extensions: { errorClass, ...(legacyCode === undefined ? {} : { legacyCode }) },
        },
      ],
    },
  };
}

/** How the fake answers every request: by the GraphQL operation. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { operation, variables } = callOf(request);
  const input = (variables['input'] ?? {}) as Readonly<Record<string, unknown>>;
  const id =
    typeof input['transactionId'] === 'string' ? input['transactionId'] : `txn${String(count)}`;
  const data: Readonly<Record<string, unknown>> = {
    Ping: { ping: 'pong' },
    Account: {
      viewer: {
        merchant: {
          merchantAccounts: {
            edges: [
              { node: { id: 'velo_usd', currencyCode: 'USD', isDefault: false } },
              { node: { id: 'velo_eur', currencyCode: 'EUR', isDefault: true } },
            ],
          },
        },
      },
    },
    Read: { node: transactionOf(String(variables['id']), 'SETTLED') },
    Charge: { chargePaymentMethod: { transaction: transactionOf(id, 'SUBMITTED_FOR_SETTLEMENT') } },
    Authorize: { authorizePaymentMethod: { transaction: transactionOf(id, 'AUTHORIZED') } },
    Capture: { captureTransaction: { transaction: transactionOf(id, 'SUBMITTED_FOR_SETTLEMENT') } },
    Void: { voidTransaction: { transaction: transactionOf(id, 'VOIDED') } },
    Refund: {
      refundTransaction: {
        refund: {
          id: `refund${String(count)}`,
          status: 'SUBMITTED_FOR_SETTLEMENT',
          amount: {
            value: (input['refund'] as { amount?: string } | undefined)?.amount ?? '10.50',
            currencyCode: 'EUR',
          },
        },
      },
    },
    ReadDispute: { node: disputeOf('OPEN', { evidence: [] }) },
    AcceptDispute: { acceptDispute: { dispute: disputeOf('ACCEPTED') } },
    AddEvidence: { createDisputeTextEvidence: { evidence: { id: 'evidence1' } } },
    FinalizeDispute: { finalizeDispute: { dispute: disputeOf('DISPUTED') } },
    CreateCustomer: { createCustomer: { customer: { id: CUSTOMER_ID } } },
    DeleteCustomer: { deleteCustomer: { clientMutationId: null } },
    Vault: {
      vaultPaymentMethod: { paymentMethod: methodOf(), verification: { status: 'VERIFIED' } },
    },
    Methods: methodsOf([methodOf()]),
    DeleteMethod: { deletePaymentMethodFromVault: { clientMutationId: null } },
  };
  return { status: 200, body: { data: data[operation] ?? null } };
}

/** A notification of a settled transaction, as Braintree's sample notifications write it. */
export const SETTLED_XML = `<notification>
    <timestamp type="datetime">2026-12-18T10:00:00Z</timestamp>
    <kind>transaction_settled</kind>
    <subject><transaction>
  <id>velo1</id>
  <status>settled</status>
  <type>sale</type>
  <currency-iso-code>EUR</currency-iso-code>
  <amount>10.50</amount>
  <order-id>R-1001 &amp; co</order-id>
  <merchant-account-id>velo_eur</merchant-account-id>
  <disbursement-details>
    <id>ignored</id>
  </disbursement-details>
</transaction></subject>
</notification>`;

/**
 * A notification of a dispute, as the sample notifications of Braintree's SDKs write it: the
 * legacy ids of the dispute (`velodispute1`) and of its transaction (`velo1`).
 */
export function disputeXmlOf(kind: string, status: string, type = 'chargeback'): string {
  return `<notification>
    <timestamp type="datetime">2026-12-18T10:00:00Z</timestamp>
    <kind>${kind}</kind>
    <subject><dispute>
  <amount>12.00</amount>
  <amount-disputed>10.5</amount-disputed>
  <amount-won>0.00</amount-won>
  <currency-iso-code>EUR</currency-iso-code>
  <received-date type="date">2026-12-17</received-date>
  <reply-by-date type="date">2026-12-31</reply-by-date>
  <kind>${type}</kind>
  <status>${status}</status>
  <reason>fraud</reason>
  <id>velodispute1</id>
  <transaction>
    <id>velo1</id>
    <amount>12.00</amount>
  </transaction>
  <date-opened type="date">2026-12-17</date-opened>
</dispute></subject>
</notification>`;
}

/**
 * A webhook as Braintree posts it: a form of `bt_signature` (`<public key>|<hex HMAC-SHA1 keyed
 * with the SHA-1 of the private key>`) and `bt_payload` (base64 of the XML and a line break, as
 * its SDKs' sample notifications).
 */
export function notificationOf(
  xml = SETTLED_XML,
  privateKey = KEYS.privateKey,
  publicKey = KEYS.publicKey,
): PaymentNotification {
  const payload = `${Buffer.from(xml, 'utf8').toString('base64')}\n`;
  const key = createHash('sha1').update(privateKey).digest();
  const signature = createHmac('sha1', key).update(payload).digest('hex');
  const body = new URLSearchParams({
    bt_signature: `other-key|${'0'.repeat(40)}&${publicKey}|${signature}`,
    bt_payload: payload,
  }).toString();
  return { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body };
}
