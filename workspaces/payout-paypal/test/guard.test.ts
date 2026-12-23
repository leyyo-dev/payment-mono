import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-payout-paypal', () => import('@leyyo/payment-payout-paypal'));
