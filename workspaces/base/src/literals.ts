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

defineLiteral(PaymentActionKindItems, 'leyyo.payment.PaymentActionKind');
defineLiteral(PaymentCaptureModeItems, 'leyyo.payment.PaymentCaptureMode');
defineLiteral(PaymentConnectionScopeItems, 'leyyo.payment.PaymentConnectionScope');
defineLiteral(PaymentDisputeActionItems, 'leyyo.payment.PaymentDisputeAction');
defineLiteral(PaymentDisputeStatusItems, 'leyyo.payment.PaymentDisputeStatus');
defineLiteral(PaymentFeatureItems, 'leyyo.payment.PaymentFeature');
defineLiteral(PaymentRefundStatusItems, 'leyyo.payment.PaymentRefundStatus');
defineLiteral(PaymentStatusItems, 'leyyo.payment.PaymentStatus');
