#!/bin/sh
# Sent over the DEV VPN as `ssh app 'sh -l -s' < proc-cpu.sh`. Only the offline fixture supplies a filesystem root.
exec node --input-type=module - "${1:-/}" <<'NODE'
import { readFileSync, readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, join } from 'node:path';

const root = process.argv[2];
const read = (file) => {
  try {
    return readFileSync(join(root, file), 'utf8');
  } catch {
    // Processes can exit between listing and reading; cmdline and cpu.max may be inaccessible.
    return '';
  }
};

// DEV's app host starts three serve-units pools. Inspect argv locally, never emit a path, unit ID or other argument.
const roleOf = (cmdline) => {
  const [executable, ...args] = cmdline.split('\0');
  const runtime = basename(executable);
  if (runtime !== 'node' && runtime !== 'bun') return 'other';
  const entry = args.findIndex((arg) => !arg.startsWith('-'));
  const script = args[entry] ?? '';
  if (basename(script) === 'app-host.mts') return 'app-host';
  if (script.endsWith('/outbox-worker-host/worker.mjs')) return 'outbox-worker-host';
  if (basename(script) !== 'serve-units.mts') return runtime === 'node' ? 'node' : 'other';
  switch (args[entry + 1]) {
    case 'shell-super-app': return 'shell';
    case 'commerce-search':
    case 'commerce-storefront-api': return 'storefront-search';
    default: return 'owners';
  }
};

console.log('cores', availableParallelism());
const quota = read('sys/fs/cgroup/cpu.max').trim();
if (/^(?:max|\d+) \d+$/.test(quota)) console.log('cpumax', quota);
const host = read('proc/stat').split('\n', 1)[0].trim().split(/\s+/).slice(1, 9);
if (host.length === 8 && host.every((tick) => /^\d+$/.test(tick))) console.log('cpu', ...host);

for (const pid of readdirSync(join(root, 'proc'))) {
  if (!/^\d+$/.test(pid) || (root === '/' && pid === String(process.pid))) continue;
  // comm (field 2) can contain spaces, closing parentheses and newlines. Emit only fields 14, 15 and 22.
  const stat = read(`proc/${pid}/stat`);
  const end = stat.lastIndexOf(') ');
  if (end < 0) continue;
  const fields = stat.slice(end + 2).split(' ');
  const counters = [fields[11], fields[12], fields[19]];
  if (counters.every((tick) => /^\d+$/.test(tick))) {
    console.log(pid, ...counters, roleOf(read(`proc/${pid}/cmdline`)));
  }
}
NODE
