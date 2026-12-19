import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/*
 * The official sitemap schemas for tests (#1728). The repository vendors no schema: the two XSDs are fetched from
 * sitemaps.org when a test module loads, are pinned by the SHA-256 of the files read on 2026-12-12, and are checked by
 * libxml2's `xmllint`. A file that does not match its pin is a failure with a message, never a validation against
 * whatever the server sent. Both tools are looked up in fixed system directories only.
 *
 * Where a tool or the network is missing, CI included, the validating tests are NOT_RUN: they are skipped and the reason
 * is written to standard error. An unreachable server or a runner image without `xmllint` is no defect of the code, so it
 * fails nothing; a schema that does not match its pin and an invalid document fail everywhere. A skip is never a pass.
 */

export const SCHEMA_LOCATION = 'https://www.sitemaps.org/schemas/sitemap/0.9';

/** SHA-256 of `sitemap.xsd` and `siteindex.xsd` as served by sitemaps.org and read on 2026-12-12. */
export const PINNED_SCHEMAS = {
  'siteindex.xsd': '68d166ae92a07d5e8dbb0290d28c74aba24d896b721c0d3b1cee78c6aee9781e',
  'sitemap.xsd': 'fbec77e84467050d5667394a57cc5cdfe1239d80aca1d61e9e0827173c3d9df9',
} as const satisfies Record<'siteindex.xsd' | 'sitemap.xsd', string>;

const SCHEMA_NAMES = ['siteindex.xsd', 'sitemap.xsd'] as const;

const find = (locations: readonly string[]) => locations.find((location) => existsSync(location));
const xmllint = find(['/usr/bin/xmllint', '/usr/local/bin/xmllint', '/opt/homebrew/bin/xmllint']);
const curl = find(['/usr/bin/curl', '/usr/local/bin/curl', '/opt/homebrew/bin/curl']);

const sha256Of = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

/** The directory that holds the pinned schemas, or the reason there is none (and whether the reason is a broken pin). */
interface Fetched {
  /** Empty when the schemas cannot be used. */
  readonly directory: string;
  readonly pinBroken: boolean;
  /** Empty when the schemas can be used. */
  readonly problem: string;
}

const unusable = (problem: string, pinBroken = false): Fetched => ({ directory: '', pinBroken, problem });

const fetchSchemas = (): Fetched => {
  if (xmllint === undefined || curl === undefined) {
    return unusable('xmllint or curl is not installed in a fixed system directory');
  }
  const directory = mkdtempSync(path.join(tmpdir(), 'd27-sitemap-xsd-'));
  const unreached = SCHEMA_NAMES.filter(
    (name) =>
      spawnSync(
        curl,
        ['--silent', '--show-error', '--fail', '--max-time', '10', '--output', name, `${SCHEMA_LOCATION}/${name}`],
        { cwd: directory },
      ).status !== 0,
  );
  if (unreached.length > 0) {
    return unusable(`${unreached.join(' and ')} at ${SCHEMA_LOCATION} could not be fetched`);
  }
  const changed = SCHEMA_NAMES.filter((name) => sha256Of(path.join(directory, name)) !== PINNED_SCHEMAS[name]);
  return changed.length === 0
    ? { directory, pinBroken: false, problem: '' }
    : unusable(
        `${changed.join(' and ')} at ${SCHEMA_LOCATION} no longer match the pinned SHA-256: read the new schema, re-verify the writer against it and update PINNED_SCHEMAS`,
        true,
      );
};

const fetched = fetchSchemas();

/** Whether the schema tests can run on this machine. */
export const schemasAvailable = fetched.directory !== '';

/** Whether the schemas are there but are not the ones the tests are pinned to. That fails everywhere, CI or not. */
export const schemaPinBroken = fetched.pinBroken;

/** Why the schemas cannot be used; empty exactly when they can. A test asserts it empty, so the reason is its message. */
export const schemaProblem = fetched.problem === '' ? '' : `XSD validation cannot run: ${fetched.problem}`;

if (!schemasAvailable) {
  process.stderr.write(`NOT_RUN (sitemap XSD validation): ${fetched.problem}\n`);
}

export interface SchemaVerdict {
  readonly ok: boolean;
  readonly report: string;
}

/** The document on standard input against the urlset or the sitemapindex schema, which is in the working directory. */
export const validateAgainstSchema = (kind: 'siteindex' | 'sitemap', bytes: Uint8Array): SchemaVerdict => {
  if (xmllint === undefined || !schemasAvailable) {
    return { ok: false, report: 'the schemas are not available' };
  }
  const run = spawnSync(xmllint, ['--noout', '--schema', `${kind}.xsd`, '-'], {
    cwd: fetched.directory,
    input: bytes,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { ok: run.status === 0, report: `${run.stdout.toString()}${run.stderr.toString()}` };
};
