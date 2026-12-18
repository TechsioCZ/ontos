import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'effect-rstest';

import { MATRIX_CHECKED, OWNER_CONTRACT_MATRIX } from '../../../src/owners/contract-matrix.ts';
import { matrixCells, parseMarkdownTable } from '../../support/contract-matrix-table.ts';

/*
 * The owner contract matrix (#1722) is data, and the table in the architecture document is checked against it, so the
 * published statement of what each owner delivers cannot drift from the code that fails closed on it.
 */

const verticalRoot = fileURLToPath(new URL('../../../', import.meta.url));
const documentPath = path.join(verticalRoot, '../../docs/architecture/CHANNEL_PUBLICATION_GAPS.md');

const portsDirectory = path.join(verticalRoot, 'src/ports');
const portSources = readdirSync(portsDirectory)
  .filter((name) => name.endsWith('.ts'))
  .map((name) => [name, readFileSync(path.join(portsDirectory, name), 'utf-8')] as const);

const PORT_CLASS = /export class (?<name>\w+Port) extends Context\.Service/gu;
const MISSING_CALL = /capabilityMissing\('(?<port>\w+)\.\w+'\)/gu;

const declaredPorts = portSources.flatMap(([, source]) =>
  [...source.matchAll(PORT_CLASS)].map((match) => match.groups?.['name'] ?? ''),
);
const unavailablePorts = [
  ...new Set(
    portSources.flatMap(([, source]) =>
      [...source.matchAll(MISSING_CALL)].map((match) => match.groups?.['port'] ?? ''),
    ),
  ),
];
/** The storefront context port answers two rows (registry and market catalog), so ports are compared as a set. */
const matrixPorts = [...new Set(OWNER_CONTRACT_MATRIX.flatMap((row) => row.ports))];

const matrixSection = (): string => {
  const document = readFileSync(documentPath, 'utf-8');
  const start = document.indexOf('## Owner contract matrix (#1722)');
  expect(start).toBeGreaterThan(-1);
  return document.slice(start);
};

const rowsIn = (adapter: (typeof OWNER_CONTRACT_MATRIX)[number]['adapter']) =>
  OWNER_CONTRACT_MATRIX.filter((row) => row.adapter === adapter).map((row) => row.key);

describe('Owner contract matrix (#1722)', () => {
  it('has one row per input with a unique key, an owner issue and a version or the statement that there is none', () => {
    expect(new Set(OWNER_CONTRACT_MATRIX.map((row) => row.key)).size).toBe(OWNER_CONTRACT_MATRIX.length);
    for (const row of OWNER_CONTRACT_MATRIX) {
      for (const field of [
        row.operation,
        row.version,
        row.caller,
        row.completeness,
        row.invalidation,
        row.missingContract,
        row.ownerIssue,
      ]) {
        expect(field.trim()).not.toBe('');
      }
      expect(row.outputsBlocked.length).toBeGreaterThan(0);
    }
    expect(MATRIX_CHECKED.on).toBe('2026-12-17');
  });

  it('covers every owner port of src/ports exactly, so no input is read without its row', () => {
    expect(declaredPorts.length).toBeGreaterThanOrEqual(10);
    expect(matrixPorts.toSorted()).toEqual([...declaredPorts].toSorted());
  });

  it('maps every unavailable answer of production to a port that has an owner and an issue in the matrix', () => {
    expect(unavailablePorts.toSorted()).toEqual([...declaredPorts].toSorted());
    for (const port of unavailablePorts) {
      const row = OWNER_CONTRACT_MATRIX.find((candidate) => candidate.ports.includes(port));
      expect(row?.owner).toBeDefined();
      expect(row?.ownerIssue.trim()).not.toBe('');
    }
  });

  it('claims a bound adapter only where one exists, and a caller only for a bound one', () => {
    expect(rowsIn('GOVERNED_ADAPTER_BOUND')).toEqual([
      'SITE_SCOPES_ADDRESSES',
      'STOREFRONT_REGISTRY',
      'MARKET_CATALOG',
      'CATALOG_OFFERS',
      'CONTENT',
      'DISCLOSURE',
      'PUBLIC_MEDIA',
      'MINIMUM_QUANTITY',
      'PUBLIC_PRICE',
      'AVAILABILITY',
      'DISPATCH',
      'RETENTION_RULES',
    ]);
    // Exact offer URLs remain separate from the delivered Registry address-fact reads.
    expect(rowsIn('UNAVAILABLE_NAMING_OWNER')).toEqual(['EXACT_OFFER_ADDRESS']);
    for (const row of OWNER_CONTRACT_MATRIX) {
      expect(/\bchannel-publication\b(?! is not)/u.test(row.caller)).toBe(row.adapter === 'GOVERNED_ADAPTER_BOUND');
    }
  });

  it('is the table of the architecture document, cell for cell', () => {
    const table = matrixSection()
      .split('\n')
      .filter((line) => line.startsWith('|'))
      .join('\n');
    expect(parseMarkdownTable(table)).toEqual(OWNER_CONTRACT_MATRIX.map((row) => matrixCells(row)));
  });
});
