import { it } from 'effect-rstest';

import { workerHost } from './worker-process.fixture.ts';

/*
 * The process a test starts and kills. It is not a test and matches no test pattern of the package: only the run that
 * names it runs it, because the runner is what resolves this package's TypeScript and build marker the same way for both
 * processes.
 */
it.live('runs the Outbox Worker host until the process is ended', () => workerHost, { timeout: 600_000 });
