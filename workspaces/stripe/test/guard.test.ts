import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-stripe', () => import('@leyyo/payment-stripe'));
