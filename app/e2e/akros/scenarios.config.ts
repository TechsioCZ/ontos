import type { E2EConfig } from 'e2e';
import regression from './e2e.config.ts';
import { required } from './lib/env.ts';

// The candidate is explicit. Never fall through to STABLE for acceptance probes.
required('AKROS_URL');
export default { ...regression, tests: ['scenarios/**/*.e2e.ts', 'parity/**/*.e2e.ts'] } satisfies E2EConfig;
