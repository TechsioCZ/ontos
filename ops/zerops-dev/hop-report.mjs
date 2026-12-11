// Reads hop-trace.mjs records and prints where one storefront request spends its time, hop by hop.
// Usage: node hop-report.mjs <records file> [pid name]...   e.g. 693 relay 709 shell 715 host
// A hop is one inbound HTTP request of a process; each outbound request and each PostgreSQL statement belongs to the
// innermost hop of its process that was open when it started (requests are driven one at a time, so that is exact).
import { readFileSync } from 'node:fs';

const [file, ...nameArguments] = process.argv.slice(2);
const names = new Map();
for (let i = 0; i + 1 < nameArguments.length; i += 2) names.set(nameArguments[i], nameArguments[i + 1]);
const byPid = JSON.parse(readFileSync(file, 'utf8'));
const records = [];
for (const [pid, traced] of Object.entries(byPid)) {
  const list = Array.isArray(traced) ? traced : traced.records;
  const prepared = Array.isArray(traced) ? {} : traced.names;
  for (const record of list) {
    const q = record.q?.startsWith('#') ? (prepared[record.q.slice(1)] ?? record.q) : record.q;
    records.push({ ...record, pid: names.get(pid) ?? pid, ...(q === undefined ? {} : { q }) });
  }
}
records.sort((a, b) => a.s - b.s);
const storefront = /\/storefront\/v1\/(product-searches|searches|search-suggestions)$/u;
const inbound = records.filter((r) => r.k === 'in' && r.e !== undefined);
const routeOf = (u) => u.match(storefront)?.[1];
const within = (outer, inner) => inner.s >= outer.s && (inner.e ?? inner.s) <= outer.e;
// The innermost storefront handler: an outer storefront request (a relay) contains an inner one of another process.
const tops = inbound.filter((r) => routeOf(r.u) && !inbound.some((o) => o !== r && routeOf(o.u) && o.pid !== r.pid && within(r, o)));
const label = (r) =>
  r.u
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, ':id')
    .replace(/^\/[a-z-]+-api\/api\//u, '/')
    .slice(0, 90);
const quantile = (values, q) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length === 0 ? NaN : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
};
const fmt = (ms) => (Number.isNaN(ms) ? '-' : ms.toFixed(0)).padStart(6);
const union = (intervals) => {
  let total = 0;
  let end = -Infinity;
  for (const { s, e } of intervals.toSorted((a, b) => a.s - b.s)) {
    if (e <= end) continue;
    total += e - Math.max(s, end);
    end = e;
  }
  return total;
};

const analyse = (top) => {
  const inside = records.filter((r) => r.s >= top.s && r.s <= top.e);
  const hops = inside.filter((r) => r.k === 'in' && r.e !== undefined);
  const owner = (r) => {
    let best;
    for (const hop of hops) if (hop.pid === r.pid && hop !== r && hop.s <= r.s && hop.e >= r.s && (!best || hop.s >= best.s)) best = hop;
    return best;
  };
  const info = new Map(hops.map((hop) => [hop, { outs: [], sql: [], children: [] }]));
  const rfq = new Map();
  for (const r of inside) if (r.k === 'rfq') (rfq.get(`${r.pid}:${r.p}`) ?? rfq.set(`${r.pid}:${r.p}`, []).get(`${r.pid}:${r.p}`)).push(r.s);
  for (const r of inside) {
    if (r.k === 'out' || r.k === 'sql') {
      const hop = owner(r);
      if (!hop) continue;
      if (r.k === 'out') info.get(hop).outs.push({ ...r, e: r.e ?? r.h ?? r.s });
      else {
        const ends = rfq.get(`${r.pid}:${r.p}`) ?? [];
        const end = ends.find((t) => t >= r.s) ?? r.s;
        info.get(hop).sql.push({ ...r, e: end });
      }
    }
  }
  // An outbound request's callee: the inbound hop of another process (or a relay) that starts inside it.
  for (const hop of hops) {
    for (const out of info.get(hop).outs) {
      out.callee = hops
        .filter((h) => h !== hop && h.s >= out.s && h.e <= out.e + 1 && !(h.pid === hop.pid && h.s < hop.s))
        .sort((a, b) => a.s - b.s)[0];
    }
  }
  return { hops, info };
};

const results = tops.map((top) => ({ top, ...analyse(top) }));
console.log(`storefront requests traced: ${tops.length} (${[...new Set(tops.map((t) => routeOf(t.u)))].join(', ')})`);
for (const route of ['product-searches', 'searches', 'search-suggestions']) {
  const mine = results.filter(({ top }) => routeOf(top.u) === route);
  if (mine.length === 0) continue;
  const durations = mine.map(({ top }) => top.e - top.s);
  console.log(`\n### ${route}: ${mine.length} requests, handler p50 ${fmt(quantile(durations, 0.5))} ms, p95 ${fmt(quantile(durations, 0.95))} ms`);
  // Per hop label: count per request, wall, self (wall minus its outbound requests), statements, statement time.
  const stats = new Map();
  for (const { hops, info } of mine) {
    for (const hop of hops) {
      const { outs, sql } = info.get(hop);
      const key = `${hop.pid} ${label(hop)}`;
      const entry = stats.get(key) ?? stats.set(key, { n: 0, wall: [], self: [], sqlCount: [], sqlTime: [], firstOut: [], beforeOutSql: [], outs: [] }).get(key);
      entry.n += 1;
      const wall = hop.e - hop.s;
      entry.wall.push(wall);
      entry.self.push(wall - union(outs));
      entry.sqlCount.push(sql.length);
      entry.sqlTime.push(union(sql));
      const first = outs[0];
      entry.firstOut.push(first ? first.s - hop.s : wall);
      entry.beforeOutSql.push(sql.filter((q) => !first || q.s < first.s).length);
    }
  }
  const totals = mine.map(({ hops, info }) => {
    const count = (pid, test) => hops.filter((hop) => hop.pid === pid).flatMap((hop) => info.get(hop).sql).filter(test).length;
    return {
      hostBegins: count('host', ({ q }) => /^BEGIN/iu.test(q ?? '')),
      hostSql: count('host', () => true),
      shellBegins: count('shell', ({ q }) => /^BEGIN/iu.test(q ?? '')),
      shellSql: count('shell', () => true),
      hops: hops.filter((hop) => hop.pid === 'host').length,
    };
  });
  const median = (key) => quantile(totals.map((total) => total[key]), 0.5);
  console.log(`  per request p50: ${median('hops')} host hops, host ${median('hostSql')} statements (${median('hostBegins')} BEGIN), shell ${median('shellSql')} statements (${median('shellBegins')} BEGIN)`);
  console.log('  per request  wall p50  self p50  sql n  sql ms  to 1st out  sql before 1st out   hop');
  for (const [key, entry] of [...stats].sort((a, b) => quantile(b[1].wall, 0.5) - quantile(a[1].wall, 0.5))) {
    console.log(
      `  ${(entry.n / mine.length).toFixed(1).padStart(11)} ${fmt(quantile(entry.wall, 0.5))}    ${fmt(quantile(entry.self, 0.5))}    ${String(quantile(entry.sqlCount, 0.5)).padStart(5)} ${fmt(quantile(entry.sqlTime, 0.5))}  ${fmt(quantile(entry.firstOut, 0.5))}      ${String(quantile(entry.beforeOutSql, 0.5)).padStart(5)}             ${key}`,
    );
  }
  // The median request as a tree: each hop, its outbound requests and statements in order.
  const medianRequest = mine.toSorted((a, b) => a.top.e - a.top.s - (b.top.e - b.top.s))[Math.floor(mine.length / 2)];
  console.log(`--- the median ${route} request (${fmt(medianRequest.top.e - medianRequest.top.s)} ms), offsets from its start`);
  const t0 = medianRequest.top.s;
  const printed = new Set();
  const print = (hop, depth) => {
    if (printed.has(hop)) return;
    printed.add(hop);
    const { outs, sql } = medianRequest.info.get(hop);
    console.log(`${'  '.repeat(depth)}${fmt(hop.s - t0)} +${fmt(hop.e - hop.s)}  IN  ${hop.pid} ${label(hop)} (${sql.length} sql, ${fmt(union(sql)).trim()} ms)`);
    const events = [...outs.map((o) => ({ ...o, t: 'out' })), ...sql.map((q) => ({ ...q, t: 'sql' }))].sort((a, b) => a.s - b.s);
    let run = [];
    const flush = () => {
      if (run.length === 0) return;
      const shapes = new Map();
      for (const q of run) shapes.set(q.q.slice(0, 70), (shapes.get(q.q.slice(0, 70)) ?? 0) + 1);
      console.log(`${'  '.repeat(depth + 1)}${fmt(run[0].s - t0)} +${fmt(run.at(-1).e - run[0].s)}  ${run.length} sql: ${[...shapes].map(([s, n]) => (n > 1 ? `${n}x ` : '') + s).join(' | ').slice(0, 400)}`);
      run = [];
    };
    for (const event of events) {
      if (event.t === 'sql') {
        run.push(event);
        continue;
      }
      flush();
      console.log(`${'  '.repeat(depth + 1)}${fmt(event.s - t0)} +${fmt(event.e - event.s)}  OUT ${event.m} ${event.o.replace(/^https?:\/\//u, '')}${label(event)}${event.st ? ` ${event.st}` : ''}`);
      if (event.callee) print(event.callee, depth + 2);
    }
    flush();
  };
  print(medianRequest.top, 0);
  for (const hop of medianRequest.hops) if (!printed.has(hop)) print(hop, 1);
  // Every statement, in order, of the first hop of each kind HOP_DETAIL names: what one hop or one mint sends.
  const detail = new RegExp(process.env.HOP_DETAIL ?? 'verify-guest-discovery-coverage|delegated/gateway-context|guest-storefront-discovery-context|storefront/v1/');
  const detailed = new Set();
  for (const hop of medianRequest.hops.toSorted((a, b) => a.s - b.s)) {
    const kind = `${hop.pid} ${label(hop)}`;
    if (!detail.test(kind) || detailed.has(kind)) continue;
    detailed.add(kind);
    const { sql } = medianRequest.info.get(hop);
    console.log(`--- statements of ${kind} (${sql.length}, in order; ms from the hop's start, round trip ms)`);
    for (const q of sql.toSorted((a, b) => a.s - b.s)) {
      console.log(`  ${fmt(q.s - hop.s)} ${fmt(q.e - q.s)}  ${q.q.replace(/\s+/gu, ' ').slice(0, 150)}`);
    }
  }
}
