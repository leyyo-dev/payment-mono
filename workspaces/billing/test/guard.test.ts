import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/billing', () => import('@leyyo/billing'));
