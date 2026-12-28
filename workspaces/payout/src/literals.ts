// The literals of the package get their FQNs here (the literal files hold only their
// lists): their texts are under these FQNs, and they are `literal` stereotypes.
import { defineLiteral } from '@leyyo/core';
import { PayoutRecipientKindItems } from './payout-recipient-kind.ts';
import { PayoutStatusItems } from './payout-status.ts';
import { FQN } from './leyyo/namespace.ts';

defineLiteral(PayoutRecipientKindItems, FQN.of('PayoutRecipientKind'));
defineLiteral(PayoutStatusItems, FQN.of('PayoutStatus'));
