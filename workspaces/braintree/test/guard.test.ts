import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-braintree', () => import('@leyyo/payment-braintree'));
