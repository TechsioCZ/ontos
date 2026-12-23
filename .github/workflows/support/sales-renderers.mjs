// Run from the unpacked STABLE workspace. Importing an owner does not load its lazy page chunks:
// a missing shared component fails on the first request and Modern.js still answers 200.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  readOwnerPage,
  readRendererBuild,
  withOptionalOwnerPage,
} from '../../../app/apps/shell-super-app/api/modules/module-document.ts';

const { Effect } = createRequire(new URL('../../../app/package.json', import.meta.url))('effect');

for (const [owner, route, expose] of [
  ['party-registry', '/cs/prodej/zakaznici', './PageCustomers'],
  ['symmy-integration', '/cs/prodej/importy-symmy', './PageImports'],
]) {
  let server;
  try {
    const dist = resolve('verticals', owner, 'dist');
    const { start } = await import(pathToFileURL(resolve(dist, 'zerops-entry.mjs')).href);
    await start(0, (listening) => {
      server = listening;
      return server;
    });
    const { address, port } = server.address();
    assert.equal(address, '127.0.0.1');
    const url = new URL(route, `http://${address}:${port}`);
    url.searchParams.set('__mf_expose', expose);
    const response = await fetch(url, {
      headers: { accept: 'text/html', 'accept-language': 'cs' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
    const served = await fetch(new URL('/mf-manifest.json', url), {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(served.status, 200);
    const manifest = new Uint8Array(await served.arrayBuffer());
    const digest = createHash('sha256').update(await readFile(resolve(dist, 'mf-manifest.json'))).digest('hex');
    const build = await Effect.runPromise(readRendererBuild(manifest, owner, digest));
    const page = readOwnerPage(await response.text(), owner, build, expose);
    await Effect.runPromise(withOptionalOwnerPage(page, owner));
    console.log(`Shell accepted ${route} from ${owner}`);
  } catch (cause) {
    throw new Error(`STABLE owner ${owner} did not render ${route} for Shell`, { cause });
  } finally {
    server?.close();
  }
}
