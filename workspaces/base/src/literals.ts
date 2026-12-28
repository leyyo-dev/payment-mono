// The literals of the package get their FQNs here (the literal files hold only their
// lists): their texts are under these FQNs, and they are `literal` stereotypes.
import { defineLiteral } from '@leyyo/core';
import { PaymentActionKindItems } from './payment-action-kind.ts';
import { PaymentCaptureModeItems } from './payment-capture-mode.ts';
import { PaymentConnectionScopeItems } from './payment-connection-scope.ts';
import { PaymentDisputeActionItems } from './payment-dispute-action.ts';
import { PaymentDisputeStatusItems } from './payment-dispute-status.ts';
import { PaymentFeatureItems } from './payment-feature.ts';
import { PaymentRefundStatusItems } from './payment-refund-status.ts';
import { PaymentStatusItems } from './payment-status.ts';
import { FQN } from './leyyo/namespace.ts';

defineLiteral(PaymentActionKindItems, FQN.of('PaymentActionKind'));
defineLiteral(PaymentCaptureModeItems, FQN.of('PaymentCaptureMode'));
defineLiteral(PaymentConnectionScopeItems, FQN.of('PaymentConnectionScope'));
defineLiteral(PaymentDisputeActionItems, FQN.of('PaymentDisputeAction'));
defineLiteral(PaymentDisputeStatusItems, FQN.of('PaymentDisputeStatus'));
defineLiteral(PaymentFeatureItems, FQN.of('PaymentFeature'));
defineLiteral(PaymentRefundStatusItems, FQN.of('PaymentRefundStatus'));
defineLiteral(PaymentStatusItems, FQN.of('PaymentStatus'));
