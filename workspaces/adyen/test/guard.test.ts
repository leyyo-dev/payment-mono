import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-adyen', () => import('@leyyo/payment-adyen'));
