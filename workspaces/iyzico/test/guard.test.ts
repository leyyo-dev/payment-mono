import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-iyzico', () => import('@leyyo/payment-iyzico'));
