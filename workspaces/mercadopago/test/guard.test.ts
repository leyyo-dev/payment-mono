import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-mercadopago', () => import('@leyyo/payment-mercadopago'));
