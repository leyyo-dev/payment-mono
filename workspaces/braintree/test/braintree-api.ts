import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';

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
  };
  return { status: 200, body: { data: data[operation] ?? null } };
}
