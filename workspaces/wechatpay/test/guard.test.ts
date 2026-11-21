import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-wechatpay', () => import('@leyyo/payment-wechatpay'));
