import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/billing-paddle', () => import('@leyyo/billing-paddle'));
