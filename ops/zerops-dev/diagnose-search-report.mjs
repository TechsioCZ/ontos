// Report of diagnose-search.sh: PostgreSQL statements and connection activity of each load phase.
// Usage: node diagnose-search-report.mjs <output directory>
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const [directory] = process.argv.slice(2);
const rows = (file) =>
  existsSync(path.join(directory, file))
    ? readFileSync(path.join(directory, file), 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => line.split('\t'))
    : [];
const phases = rows('phases.tsv').map(([name, start, end, count]) => ({
  count: Number(count),
  end: Number(end),
  name,
  start: Number(start),
}));

const statements = (name) =>
  new Map(
    rows(`statements-${name}.tsv`).map(([queryid, role, calls, time, rowCount, hit, read, query]) => [
      `${queryid}\t${role}`,
      { calls: Number(calls), hit: Number(hit), query, read: Number(read), role, rows: Number(rowCount), time: Number(time) },
    ]),
  );
const ms = (value) => value.toFixed(1);
let before = statements('start');
for (const phase of phases) {
  const after = statements(phase.name);
  const deltas = [];
  for (const [key, now] of after) {
    const was = before.get(key) ?? { calls: 0, hit: 0, read: 0, rows: 0, time: 0 };
    if (now.calls > was.calls) {
      deltas.push({
        calls: now.calls - was.calls,
        hit: now.hit - was.hit,
        query: now.query,
        read: now.read - was.read,
        role: now.role,
        rows: now.rows - was.rows,
        time: now.time - was.time,
      });
    }
  }
  before = after;
  if (deltas.length === 0) continue;
  const calls = deltas.reduce((sum, delta) => sum + delta.calls, 0);
  const time = deltas.reduce((sum, delta) => sum + delta.time, 0);
  const byRole = new Map();
  for (const delta of deltas) {
    const entry = byRole.get(delta.role) ?? { calls: 0, time: 0 };
    entry.calls += delta.calls;
    entry.time += delta.time;
    byRole.set(delta.role, entry);
  }
  console.log(
    `### Statements during ${phase.name} (${phase.count} requests; all DEV traffic in the window): ` +
      `${calls} calls, ${ms(time)} ms server time; per request ${ms(calls / phase.count)} calls, ${ms(time / phase.count)} ms`,
  );
  for (const [role, entry] of [...byRole].sort((a, b) => b[1].time - a[1].time)) {
    console.log(`  ${role}: ${entry.calls} calls (${ms(entry.calls / phase.count)}/request), ${ms(entry.time)} ms`);
  }
  for (const delta of deltas.sort((a, b) => b.time - a.time).slice(0, 20)) {
    console.log(
      `  ${ms(delta.time).padStart(9)} ms ${String(delta.calls).padStart(6)} calls ${ms(delta.time / delta.calls).padStart(7)} ms/call ` +
        `${String(delta.rows).padStart(7)} rows hit ${delta.hit} read ${delta.read} [${delta.role}] ${delta.query.slice(0, 220)}`,
    );
  }
}

// Connection activity: per sample, the busy (non-idle) connections per login; then the phase's peak and mean.
const activity = rows('activity.tsv').map(([at, role, state, waitType, waitEvent, count]) => ({
  at: Number(at),
  count: Number(count),
  role,
  state,
  wait: `${waitType}/${waitEvent}`,
}));
for (const phase of phases) {
  const inside = activity.filter((row) => row.at >= phase.start && row.at <= phase.end);
  if (inside.length === 0) continue;
  const samples = new Map();
  const waits = new Map();
  for (const row of inside) {
    const sample = samples.get(row.at) ?? new Map();
    const key = `${row.role} ${row.state}`;
    sample.set(key, (sample.get(key) ?? 0) + row.count);
    samples.set(row.at, sample);
    if (row.state === 'active') waits.set(`${row.role} ${row.wait}`, (waits.get(`${row.role} ${row.wait}`) ?? 0) + row.count);
  }
  const keys = new Set([...samples.values()].flatMap((sample) => [...sample.keys()]));
  console.log(`### Connections during ${phase.name} (${samples.size} samples): peak / mean per login and state`);
  for (const key of [...keys].sort()) {
    const values = [...samples.values()].map((sample) => sample.get(key) ?? 0);
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    console.log(`  ${key}: ${Math.max(...values)} / ${mean.toFixed(2)}`);
  }
  for (const [key, count] of [...waits].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
    console.log(`  active wait ${key}: ${(count / samples.size).toFixed(2)} per sample`);
  }
}
