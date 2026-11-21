import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-checkoutcom', () => import('@leyyo/payment-checkoutcom'));
