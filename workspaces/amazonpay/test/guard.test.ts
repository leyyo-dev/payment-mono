import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-amazonpay', () => import('@leyyo/payment-amazonpay'));
