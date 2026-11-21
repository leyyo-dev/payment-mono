import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-razorpay', () => import('@leyyo/payment-razorpay'));
