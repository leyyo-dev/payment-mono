import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-paypal', () => import('@leyyo/payment-paypal'));
