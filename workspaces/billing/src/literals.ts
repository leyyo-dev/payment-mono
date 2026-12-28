// The literals of the package get their FQNs here (the literal files hold only their
// lists): their texts are under these FQNs, and they are `literal` stereotypes.
import { defineLiteral } from '@leyyo/core';
import { BillingEventKindItems } from './billing-event-kind.ts';
import { BillingFeatureItems } from './billing-feature.ts';
import { BillingIntervalUnitItems } from './billing-interval-unit.ts';
import { BillingInvoiceStatusItems } from './billing-invoice-status.ts';
import { BillingMomentItems } from './billing-moment.ts';
import { BillingProrationItems } from './billing-proration.ts';
import { BillingStatusItems } from './billing-status.ts';
import { FQN } from './leyyo/namespace.ts';

defineLiteral(BillingEventKindItems, FQN.of('BillingEventKind'));
defineLiteral(BillingFeatureItems, FQN.of('BillingFeature'));
defineLiteral(BillingIntervalUnitItems, FQN.of('BillingIntervalUnit'));
defineLiteral(BillingInvoiceStatusItems, FQN.of('BillingInvoiceStatus'));
defineLiteral(BillingMomentItems, FQN.of('BillingMoment'));
defineLiteral(BillingProrationItems, FQN.of('BillingProration'));
defineLiteral(BillingStatusItems, FQN.of('BillingStatus'));
