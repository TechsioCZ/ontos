import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'effect-rstest';

import { channelIngressViolations, hasChannelIngress } from '../channel-ingress-boundary.mts';
import { renderChannelEdgeServerGuard } from '../channel-edge-server-guard.mts';

/*
 * The channel seam is recognised from the Storefront API definition: the real edge and its contract package pass, and
 * each way around the definition, the gateway forms or the isolation of the edge fails with its own violation.
 */

const appRoot = path.resolve(import.meta.dirname, '../..');
const appId = 'commerce-storefront-api';
const verticalPath = `verticals/${appId}`;
const contractsPath = `packages/${appId}-contracts`;

const sourcesUnder = (directory: string): readonly (readonly [string, string])[] =>
  readdirSync(path.join(appRoot, directory), { recursive: true, withFileTypes: true }).flatMap((entry) => {
    const file = path.relative(appRoot, path.join(entry.parentPath, entry.name));
    return entry.isFile() && /\.m?tsx?$/u.test(entry.name) && !file.includes('node_modules')
      ? [[file, readFileSync(path.join(appRoot, file), 'utf-8')] as const]
      : [];
  });

const realSources: ReadonlyMap<string, string> = new Map([
  ...sourcesUnder(verticalPath),
  ...sourcesUnder(`${contractsPath}/src`),
]);

const violationsWith = (file: string, change: (source: string) => string) => {
  const source = realSources.get(file);
  expect(source, file).toBeDefined();
  const changed = change(source ?? '');
  expect(changed, `${file} must change`).not.toBe(source);
  return channelIngressViolations(new Map([...realSources, [file, changed]]), verticalPath, appId);
};

const contextContract = `${contractsPath}/src/context.ts`;
const contextIngress = `${verticalPath}/api/ingress/context-ingress.ts`;

describe('channel ingress boundary', () => {
  it('accepts the Storefront API edge as its definition states it', () => {
    expect(hasChannelIngress(realSources, verticalPath)).toBe(true);
    expect(channelIngressViolations(realSources, verticalPath, appId)).toStrictEqual([]);
  });

  it('pins the server guard to its template', () => {
    expect(realSources.get(`${verticalPath}/server/modern.server.ts`)).toBe(renderChannelEdgeServerGuard(appId));
    expect(
      violationsWith(`${verticalPath}/server/modern.server.ts`, (source) =>
        source.replace('storefrontMethodCarriesBody(method)', 'true'),
      ),
    ).toContainEqual(expect.stringContaining('server/modern.server.ts must be the only server file'));
  });

  it('refuses an endpoint its group states no facts for', () => {
    const unstated =
      "must be one of the group's endpoints, stated with .annotateMerge(storefrontEndpoints(<endpoints>, {...}))";
    expect(
      violationsWith(contextContract, (source) => source.replace('.annotateMerge(\n', '.annotate(\n')),
    ).toContainEqual(expect.stringContaining(unstated));
    expect(
      violationsWith(contextContract, (source) =>
        source.replace(
          '.add(...contextEndpoints)',
          ".add(...contextEndpoints)\n    .add(HttpApiEndpoint.get('extra', '/storefront/v1/extra'))",
        ),
      ),
    ).toContainEqual(`${contextContract}: GET 'extra' ${unstated}`);
  });

  it('refuses an endpoint outside a versioned /storefront/v<n>/ path', () => {
    expect(
      violationsWith(contextContract, (source) => source.replace("'/storefront/v1/context'", "'/storefront/context'")),
    ).toContainEqual(expect.stringContaining('must have a literal /storefront/v<n>/ path'));
  });

  it('refuses a change method on a read entrypoint', () => {
    expect(
      violationsWith(contextContract, (source) => source.replace('HttpApiEndpoint.get(', 'HttpApiEndpoint.delete(')),
    ).toContainEqual(expect.stringContaining('is a change, so api/ingress/context-ingress.ts must declare a write'));
  });

  it('refuses a handler outside the gateway forms', () => {
    expect(
      violationsWith(contextIngress, (source) =>
        source.replace(/\.handle\('(?<name>[^']+)', publicRead\(/u, ".handle('$<name>', ownRead("),
      ),
    ).toContainEqual(expect.stringContaining('handlers must be publicRead, customerRead or customerAction'));
  });

  it('refuses a database or owner-private import in the edge', () => {
    expect(violationsWith(contextIngress, (source) => `import { Pool } from 'pg';\n${source}`)).toContainEqual(
      expect.stringContaining('api/ingress/context-ingress.ts imports pg;'),
    );
    expect(
      violationsWith(
        contextIngress,
        (source) => `import { owner } from '@app/commerce-customer-context/api';\n${source}`,
      ),
    ).toContainEqual(expect.stringContaining('imports @app/commerce-customer-context/api;'));
  });

  it('refuses a route outside the definition', () => {
    expect(
      violationsWith(
        `${verticalPath}/api/ingress/context-projection.ts`,
        (source) => `${source}\nexport const extra = HttpRouter.add('GET', '/storefront/v1/extra', handler);\n`,
      ),
    ).toContainEqual(
      "api/ingress/context-projection.ts declares a route outside the unit's HttpApi definition in its contract package",
    );
  });

  it('does not treat another vertical as a channel edge', () => {
    expect(hasChannelIngress(realSources, 'verticals/commerce-customer-context')).toBe(false);
  });
});
