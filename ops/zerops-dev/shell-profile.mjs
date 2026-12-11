// Samples the Shell process's CPU on the DEV app container (zerops-dev.yml mode=diagnose-search).
// Usage, inside the container: node shell-profile.mjs <shell pid> <stop file> <profile file>
// Opens the process's local inspector (SIGUSR1, 127.0.0.1 only), profiles until the stop file exists, closes the
// inspector again and prints where the samples went. Workflow logs are public: function names and code locations only.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const [pid, stopFile, profileFile] = process.argv.slice(2);
if (!pid || !stopFile || !profileFile) throw new Error('usage: shell-profile.mjs <pid> <stop file> <profile file>');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

process.kill(Number(pid), 'SIGUSR1');
let target;
for (let attempt = 0; attempt < 50 && target === undefined; attempt += 1) {
  try {
    const targets = await (await fetch('http://127.0.0.1:9229/json/list')).json();
    if (targets.length !== 1) throw new Error(`expected one inspector target, found ${targets.length}`);
    target = targets[0].webSocketDebuggerUrl;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('expected one')) throw error;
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
const send = (method, params = {}) =>
  new Promise((resolve) => {
    nextId += 1;
    pending.set(nextId, resolve);
    socket.send(JSON.stringify({ id: nextId, method, params }));
  });

await send('Profiler.enable');
await send('Profiler.setSamplingInterval', { interval: 500 });
await send('Profiler.start');
console.log('profiling');
const deadline = Date.now() + 600_000;
while (!existsSync(stopFile) && Date.now() < deadline) await sleep(100);
const { result } = await send('Profiler.stop');
// Close the inspector the signal opened; inspector.close() blocks the Shell until this session leaves, so leave now.
socket.send(JSON.stringify({ id: 0, method: 'Runtime.evaluate', params: { expression: "process.getBuiltinModule('node:inspector').close()" } }));
await sleep(300);
socket.close();

const { profile } = result;
writeFileSync(profileFile, JSON.stringify(profile));
const byId = new Map(profile.nodes.map((node) => [node.id, node]));
const parent = new Map();
for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
const where = (url) =>
  url
    .replace(/^file:\/\/\/.*?\/app\//u, '')
    .replace(/^.*\/node_modules\/\.pnpm\/[^/]+\/node_modules\//u, 'npm:');
const keyOf = ({ callFrame }) =>
  `${callFrame.functionName || '(anonymous)'} ${where(callFrame.url)}:${callFrame.lineNumber + 1}`;
const areaOf = ({ callFrame }) => {
  const url = where(callFrame.url);
  if (url === '') return callFrame.functionName.startsWith('(') ? callFrame.functionName : '(native)';
  if (url.startsWith('npm:')) return url.split('/').slice(0, url.startsWith('npm:@') ? 2 : 1).join('/');
  if (url.startsWith('node:')) return 'node:*';
  return url.split('/').slice(0, 4).join('/');
};

const self = new Map();
const inclusive = new Map();
const areas = new Map();
let total = 0;
for (let index = 0; index < profile.samples.length; index += 1) {
  const delta = (profile.timeDeltas[index] ?? 0) / 1000;
  total += delta;
  let node = byId.get(profile.samples[index]);
  self.set(keyOf(node), (self.get(keyOf(node)) ?? 0) + delta);
  areas.set(areaOf(node), (areas.get(areaOf(node)) ?? 0) + delta);
  const seen = new Set();
  while (node !== undefined) {
    const key = keyOf(node);
    if (!seen.has(key)) {
      seen.add(key);
      inclusive.set(key, (inclusive.get(key) ?? 0) + delta);
    }
    node = byId.get(parent.get(node.id));
  }
}
const idle = [...self].filter(([key]) => key.startsWith('(idle)')).reduce((sum, [, ms]) => sum + ms, 0);
const top = (map, count) =>
  [...map]
    .sort((a, b) => b[1] - a[1])
    .slice(0, count)
    .map(([key, ms]) => `${ms.toFixed(1).padStart(9)} ms  ${key}`)
    .join('\n');
console.log(`profile ${total.toFixed(0)} ms, idle ${idle.toFixed(0)} ms, busy ${(total - idle).toFixed(0)} ms`);
console.log(`--- busy by area\n${top(areas, 30)}`);
console.log(`--- self time\n${top(self, 50)}`);
console.log(`--- inclusive time\n${top(inclusive, 90)}`);
// The source behind the busiest frames of the application's own bundles: the line each frame starts at, and the module
// the bundler named above it, so an anonymous frame of a bundle can be found in the repository.
const sources = new Map();
const linesOf = (url) => {
  if (!sources.has(url)) {
    try {
      sources.set(url, readFileSync(new URL(url), 'utf8').split('\n'));
    } catch {
      sources.set(url, []);
    }
  }
  return sources.get(url);
};
const frames = new Map();
for (const node of profile.nodes) {
  const { url } = node.callFrame;
  if (url.startsWith('file://') && !url.includes('/node_modules/')) frames.set(keyOf(node), node.callFrame);
}
console.log('--- source of the busiest application frames');
for (const [key, ms] of [...inclusive].filter(([key]) => frames.has(key)).sort((a, b) => b[1] - a[1]).slice(0, 30)) {
  const { lineNumber, url } = frames.get(key);
  const lines = linesOf(url);
  let module = '';
  for (let index = lineNumber; index >= Math.max(0, lineNumber - 3000); index -= 1) {
    const match = /^\s*\/\/ ([^\s]+\.m?[jt]sx?)\s*$/u.exec(lines[index] ?? '');
    if (match) {
      module = match[1];
      break;
    }
  }
  console.log(`${ms.toFixed(1).padStart(9)} ms  ${key}  [${module}]\n             ${(lines[lineNumber] ?? '').trim().slice(0, 160)}`);
}
