import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/payment', () => import('@leyyo/payment'));
