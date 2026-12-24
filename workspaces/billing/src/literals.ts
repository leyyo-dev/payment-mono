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

defineLiteral(BillingEventKindItems, 'leyyo.billing.BillingEventKind');
defineLiteral(BillingFeatureItems, 'leyyo.billing.BillingFeature');
defineLiteral(BillingIntervalUnitItems, 'leyyo.billing.BillingIntervalUnit');
defineLiteral(BillingInvoiceStatusItems, 'leyyo.billing.BillingInvoiceStatus');
defineLiteral(BillingMomentItems, 'leyyo.billing.BillingMoment');
defineLiteral(BillingProrationItems, 'leyyo.billing.BillingProration');
defineLiteral(BillingStatusItems, 'leyyo.billing.BillingStatus');
