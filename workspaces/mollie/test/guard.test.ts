import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-mollie', () => import('@leyyo/payment-mollie'));
