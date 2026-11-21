import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-paytr', () => import('@leyyo/payment-paytr'));
