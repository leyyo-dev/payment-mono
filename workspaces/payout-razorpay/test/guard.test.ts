import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment-payout-razorpay', () => import('@leyyo/payment-payout-razorpay'));
