import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/billing-mollie', () => import('@leyyo/billing-mollie'));
