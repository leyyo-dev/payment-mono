import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-craftgate', () => import('@leyyo/payment-craftgate'));
