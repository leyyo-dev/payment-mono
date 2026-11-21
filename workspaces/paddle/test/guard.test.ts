import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-paddle', () => import('@leyyo/payment-paddle'));
