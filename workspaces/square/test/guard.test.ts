import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-square', () => import('@leyyo/payment-square'));
