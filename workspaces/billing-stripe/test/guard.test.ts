import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/billing-stripe', () => import('@leyyo/billing-stripe'));
