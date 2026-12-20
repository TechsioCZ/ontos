import { readFile, writeFile } from 'node:fs/promises';
import { assertDevConfig } from './lifecycle.mjs';
import { availabilityKey, demoAvailability } from './demo-availability.mjs';

const path = process.argv[2];
let config;
try { config = JSON.parse(await readFile(path, 'utf8')); }
catch { throw new Error('Cannot read DEV deployment configuration'); }
assertDevConfig(config);
config.variables.app[availabilityKey] = demoAvailability(config.variables.app[availabilityKey] ?? '[]');
assertDevConfig(config);
await writeFile(path, JSON.stringify(config) + '\n', { mode: 0o600 });
