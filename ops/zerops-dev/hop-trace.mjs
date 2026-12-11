// Times every governed hop of a storefront request on the DEV app container (diagnose-storefront.sh, request line
// `storefront hops`). Usage, inside the container: node hop-trace.mjs <seconds> <out file> <pid>...
// For each process it opens the local inspector (SIGUSR1, 127.0.0.1 only) just long enough to install a recorder and
// closes it again. The recorder subscribes to Node's own diagnostics channels (inbound HTTP requests, outbound HTTP and
// fetch requests) and wraps net.Socket writes and reads to PostgreSQL (statement text from Parse/Query, never
// parameters; ReadyForQuery as the end of a round trip). After <seconds> it uninstalls itself and writes its records
// to /tmp/ontos-hops-<pid>.json. Workflow logs are public: paths, statement shapes, counts and timings only.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const [secondsArgument, outFile, ...pids] = process.argv.slice(2);
const seconds = Number(secondsArgument);
if (!(seconds > 0) || !outFile || pids.length === 0) throw new Error('usage: hop-trace.mjs <seconds> <out> <pid>...');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const recorder = (pid, ms) => `(() => {
  if (globalThis.__ontosHops) return 'already';
  const dc = process.getBuiltinModule('node:diagnostics_channel');
  const { AsyncLocalStorage } = process.getBuiltinModule('node:async_hooks');
  const net = process.getBuiltinModule('node:net');
  const fs = process.getBuiltinModule('node:fs');
  const als = new AsyncLocalStorage();
  const now = () => performance.timeOrigin + performance.now();
  const records = [];
  let seq = 0;
  const subscriptions = [];
  const on = (name, handler) => {
    const wrapped = (message) => { try { handler(message); } catch {} };
    dc.subscribe(name, wrapped);
    subscriptions.push([name, wrapped]);
  };
  const path = (value) => String(value ?? '').split('?')[0].slice(0, 160);
  const header = (headers, name) => {
    if (!headers) return undefined;
    if (Array.isArray(headers)) { for (let i = 0; i < headers.length; i += 2) if (String(headers[i]).toLowerCase() === name) return String(headers[i + 1]); return undefined; }
    if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
    return headers[name];
  };
  const inbound = new WeakMap();
  on('http.server.request.start', ({ request, response }) => {
    const record = { k: 'in', id: ++seq, parent: als.getStore(), s: now(), m: request.method, u: path(request.url), c: header(request.headers, 'x-correlation-id') };
    records.push(record);
    inbound.set(response, record);
    als.enterWith(record.id);
  });
  on('http.server.response.finish', ({ response }) => { const r = inbound.get(response); if (r) { r.e = now(); r.st = response.statusCode; } });
  const outbound = new WeakMap();
  const start = (request, origin, target) => {
    const record = { k: 'out', id: ++seq, parent: als.getStore(), s: now(), m: request.method, o: String(origin ?? ''), u: path(target), c: header(request.headers, 'x-correlation-id') };
    records.push(record);
    outbound.set(request, record);
  };
  on('undici:request:create', ({ request }) => start(request, request.origin, request.path));
  on('undici:request:headers', ({ request, response }) => { const r = outbound.get(request); if (r) { r.h = now(); r.st = response.statusCode; } });
  on('undici:request:trailers', ({ request }) => { const r = outbound.get(request); if (r) r.e = now(); });
  on('undici:request:error', ({ request }) => { const r = outbound.get(request); if (r) { r.e = now(); r.err = 1; } });
  on('http.client.request.start', ({ request }) => start(request, request.host, request.path));
  on('http.client.response.finish', ({ request, response }) => { const r = outbound.get(request); if (r) { r.e = now(); r.st = response.statusCode; } });
  const proto = net.Socket.prototype;
  const originalWrite = proto.write;
  const originalEmit = proto.emit;
  const names = new Map();
  const cstring = (buffer, at) => { const end = buffer.indexOf(0, at); return [buffer.toString('utf8', at, end), end + 1]; };
  const shape = (sql) => sql.replace(/\\s+/g, ' ').trim().slice(0, 140);
  proto.write = function hopWrite(chunk, ...rest) {
    try {
      if (this.remotePort === 5432 && records.length < 300000 && chunk && chunk.byteLength !== undefined && typeof chunk !== 'string') {
        const buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        const at = now();
        const parent = als.getStore();
        let offset = 0;
        let pendingParse;
        while (offset + 5 <= buffer.length) {
          const kind = String.fromCharCode(buffer[offset]);
          const length = buffer.readInt32BE(offset + 1);
          const body = offset + 5;
          if (kind === 'Q') records.push({ k: 'sql', s: at, parent, p: this.localPort, q: shape(cstring(buffer, body)[0]) });
          else if (kind === 'P') {
            const [name, next] = cstring(buffer, body);
            pendingParse = shape(cstring(buffer, next)[0]);
            if (name !== '') names.set(name, pendingParse);
          } else if (kind === 'B') {
            const [, next] = cstring(buffer, body);
            const statement = cstring(buffer, next)[0];
            records.push({ k: 'sql', s: at, parent, p: this.localPort, q: statement === '' ? (pendingParse ?? '(unnamed)') : (names.get(statement) ?? '#' + statement) });
          }
          offset += 1 + length;
        }
      }
    } catch {}
    return originalWrite.call(this, chunk, ...rest);
  };
  proto.emit = function hopEmit(event, chunk, ...rest) {
    try {
      if (event === 'data' && this.remotePort === 5432 && chunk && chunk.byteLength !== undefined) {
        // ReadyForQuery: 'Z', length 5, transaction status I/T/E. The end of one round trip.
        for (let at = chunk.indexOf(90); at !== -1 && at + 5 < chunk.length; at = chunk.indexOf(90, at + 1)) {
          if (chunk[at + 1] === 0 && chunk[at + 2] === 0 && chunk[at + 3] === 0 && chunk[at + 4] === 5 && (chunk[at + 5] === 73 || chunk[at + 5] === 84 || chunk[at + 5] === 69)) {
            records.push({ k: 'rfq', s: now(), p: this.localPort });
          }
        }
      }
    } catch {}
    return originalEmit.call(this, event, chunk, ...rest);
  };
  const stop = () => {
    for (const [name, handler] of subscriptions) dc.unsubscribe(name, handler);
    proto.write = originalWrite;
    proto.emit = originalEmit;
    delete globalThis.__ontosHops;
    fs.writeFileSync('/tmp/ontos-hops-${pid}.json', JSON.stringify(records));
  };
  globalThis.__ontosHops = { stop };
  setTimeout(stop, ${ms}).unref();
  return 'installed';
})()`;

const install = async (pid) => {
  rmSync(`/tmp/ontos-hops-${pid}.json`, { force: true });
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
  if (target === undefined) throw new Error(`the inspector of ${pid} did not open`);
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
  const send = (method, params) =>
    new Promise((resolve) => {
      nextId += 1;
      pending.set(nextId, resolve);
      socket.send(JSON.stringify({ id: nextId, method, params }));
    });
  const answer = await send('Runtime.evaluate', { expression: recorder(pid, seconds * 1000), returnByValue: true });
  console.log(`hops ${pid} ${answer.result?.result?.value ?? JSON.stringify(answer.result?.exceptionDetails?.text ?? answer)}`);
  // The statements each connection prepared before the recorder: @effect/sql-pg keeps them in a Map of
  // { name: 'effect_<namespace>_<n>', key: <sql> } per connection. Found among all live Maps, names and SQL only.
  const mapPrototype = await send('Runtime.evaluate', { expression: 'Map.prototype' });
  const maps = await send('Runtime.queryObjects', { prototypeObjectId: mapPrototype.result.result.objectId });
  const prepared = await send('Runtime.callFunctionOn', {
    objectId: maps.result.objects.objectId,
    returnByValue: true,
    functionDeclaration: `function preparedNames() {
      const names = {};
      for (const map of this) {
        if (!(map instanceof Map) || map.size === 0) continue;
        const first = map.values().next().value;
        if (!first || typeof first.name !== 'string' || !first.name.startsWith('effect_') || typeof first.key !== 'string') continue;
        for (const entry of map.values()) names[entry.name] = entry.key.split('\\u0000')[0].replace(/\\s+/g, ' ').trim().slice(0, 140);
      }
      return JSON.stringify(names);
    }`,
  });
  names[pid] = JSON.parse(prepared.result?.result?.value ?? '{}');
  console.log(`prepared ${pid} ${Object.keys(names[pid]).length}`);
  socket.send(JSON.stringify({ id: 0, method: 'Runtime.evaluate', params: { expression: "process.getBuiltinModule('node:inspector').close()" } }));
  await sleep(200);
  socket.close();
  // Wait until the inspector port is free for the next process.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await fetch('http://127.0.0.1:9229/json/list');
      await sleep(100);
    } catch {
      return;
    }
  }
  throw new Error(`the inspector of ${pid} stayed open`);
};

const names = {};
const started = Date.now();
for (const pid of pids) await install(pid);
console.log('tracing');
const all = {};
for (const pid of pids) {
  const file = `/tmp/ontos-hops-${pid}.json`;
  while (!existsSync(file) && Date.now() < started + seconds * 1000 + 60_000) await sleep(250);
  await sleep(500);
  all[pid] = { names: names[pid] ?? {}, records: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [] };
  rmSync(file, { force: true });
}
writeFileSync(outFile, JSON.stringify(all));
console.log(`records ${Object.entries(all).map(([pid, { records }]) => `${pid}:${records.length}`).join(' ')}`);
