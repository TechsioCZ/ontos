// Records the SQL the Shell process sends to PostgreSQL on the DEV app container (diagnose-search.sh).
// Usage, inside the container: node shell-sql-trace.mjs <shell pid> <stop file>
// Over the process's local inspector (SIGUSR1, 127.0.0.1 only) it wraps net.Socket#write for connections to port 5432,
// decodes the frontend messages (Query, Parse, Bind, Execute, Sync), keeps the time and statement shape of each, and
// unwraps when the stop file exists. Bursts of writes separated by a quiet gap are one request each. Workflow logs are
// public: statement shapes (parameters are never on the wire in Parse), counts and timings only.
import { existsSync } from 'node:fs';

const [pid, stopFile] = process.argv.slice(2);
if (!pid || !stopFile) throw new Error('usage: shell-sql-trace.mjs <pid> <stop file>');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

process.kill(Number(pid), 'SIGUSR1');
let target;
for (let attempt = 0; attempt < 50 && target === undefined; attempt += 1) {
  try {
    const targets = await (await fetch('http://127.0.0.1:9229/json/list')).json();
    target = targets.length === 1 ? targets[0].webSocketDebuggerUrl : undefined;
  } catch {
    await sleep(200);
  }
}
if (target === undefined) throw new Error('the Shell inspector did not open');
const socket = new WebSocket(target);
await new Promise((resolve, reject) => {
  socket.onopen = resolve;
  socket.onerror = reject;
});
let nextId = 0;
const pending = new Map();
socket.onmessage = (event) => {
  const message = JSON.parse(event.data);
  pending.get(message.id)?.(message);
  pending.delete(message.id);
};
const evaluate = (expression) =>
  new Promise((resolve) => {
    nextId += 1;
    pending.set(nextId, resolve);
    socket.send(JSON.stringify({ id: nextId, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
  });

// Runs inside the Shell: wrap, record, and later unwrap. Each record is [ms, local port, kind, text].
const install = `(() => {
  const net = process.getBuiltinModule('node:net');
  const proto = net.Socket.prototype;
  if (globalThis.__ontosSqlTrace) return 'already';
  const original = proto.write;
  const records = [];
  const names = new Map();
  const cstring = (buffer, at) => { const end = buffer.indexOf(0, at); return [buffer.toString('utf8', at, end), end + 1]; };
  const shape = (sql) => sql.replace(/\\s+/g, ' ').trim().slice(0, 160);
  proto.write = function tracedWrite(chunk, ...rest) {
    try {
      if (this.remotePort === 5432 && records.length < 200000 && (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array)) {
        const buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        const at = performance.now();
        let offset = 0;
        while (offset + 5 <= buffer.length) {
          const kind = String.fromCharCode(buffer[offset]);
          const length = buffer.readInt32BE(offset + 1);
          const body = offset + 5;
          if (kind === 'Q') records.push([at, this.localPort, 'Q', shape(cstring(buffer, body)[0])]);
          else if (kind === 'P') {
            const [name, next] = cstring(buffer, body);
            const sql = shape(cstring(buffer, next)[0]);
            if (name !== '') names.set(name, sql);
            records.push([at, this.localPort, 'P', sql]);
          } else if (kind === 'B') {
            const [, next] = cstring(buffer, body);
            const statement = cstring(buffer, next)[0];
            records.push([at, this.localPort, 'B', statement === '' ? '' : (names.get(statement) ?? '#' + statement)]);
          }
          offset += 1 + length;
        }
      }
    } catch {}
    return original.call(this, chunk, ...rest);
  };
  globalThis.__ontosSqlTrace = { original, proto, records };
  return 'installed';
})()`;
const collect = `(() => {
  const trace = globalThis.__ontosSqlTrace;
  if (!trace) return null;
  trace.proto.write = trace.original;
  delete globalThis.__ontosSqlTrace;
  return JSON.stringify(trace.records);
})()`;

console.log(`trace ${(await evaluate(install)).result?.result?.value}`);
console.log('tracing');
const deadline = Date.now() + 600_000;
while (!existsSync(stopFile) && Date.now() < deadline) await sleep(100);
const records = JSON.parse((await evaluate(collect)).result?.result?.value ?? '[]');
socket.send(JSON.stringify({ id: 0, method: 'Runtime.evaluate', params: { expression: "process.getBuiltinModule('node:inspector').close()" } }));
await sleep(300);
socket.close();

// A statement is a Query, or a Bind (whose Parse, when sent, carries the text just before it).
const statements = [];
for (const [index, [at, port, kind, text]] of records.entries()) {
  if (kind === 'Q') statements.push({ at, port, text });
  if (kind === 'B') {
    const previous = records[index - 1];
    statements.push({ at, port, text: text !== '' ? text : previous?.[2] === 'P' ? previous[3] : '(unnamed)' });
  }
}
const bursts = [];
for (const statement of statements) {
  const last = bursts.at(-1);
  if (last !== undefined && statement.at - last.at(-1).at < 250) last.push(statement);
  else bursts.push([statement]);
}
const sizes = bursts.map((burst) => burst.length).toSorted((a, b) => a - b);
const quantile = (values, q) => values[Math.min(values.length - 1, Math.floor(values.length * q))];
console.log(`statements ${statements.length}, bursts ${bursts.length}, burst sizes p50 ${quantile(sizes, 0.5)} max ${sizes.at(-1)}`);
const typical = bursts.filter((burst) => burst.length >= quantile(sizes, 0.5)).sort((a, b) => a.length - b.length)[0] ?? [];
if (typical.length > 0) {
  const span = typical.at(-1).at - typical[0].at;
  const ports = new Set(typical.map(({ port }) => port));
  console.log(`--- a median burst: ${typical.length} statements over ${span.toFixed(1)} ms on ${ports.size} connections, ${(span / Math.max(typical.length - 1, 1)).toFixed(2)} ms between statements`);
  const counts = new Map();
  for (const { text } of typical) counts.set(text, (counts.get(text) ?? 0) + 1);
  for (const [text, count] of [...counts].sort((a, b) => b[1] - a[1])) console.log(`${String(count).padStart(5)}  ${text}`);
  console.log('--- its sequence');
  for (const { at, port, text } of typical) console.log(`${(at - typical[0].at).toFixed(1).padStart(8)} ms  ${port}  ${text.slice(0, 120)}`);
}
