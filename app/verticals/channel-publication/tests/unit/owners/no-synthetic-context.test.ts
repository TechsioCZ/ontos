import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'effect-rstest';

/*
 * Evidence that no purchasing context is invented (#1722 "missing trusted purchasing context", "cart-only service"): no
 * identifier of D27's domain, ports, eligibility rules, builders or owner translations names a Guest, a Cart or a Principal. A read that
 * needs one is a missing owner contract, recorded as such in the owner contract matrix, never a stand-in made up here.
 * Comments and string literals are removed before the scan, so prose that explains the absence is not a finding.
 */

const sourceRoot = path.join(fileURLToPath(new URL('../../../', import.meta.url)), 'src');
const SCANNED = ['domain', 'eligibility', 'feeds', 'offers', 'owners', 'ports', 'sitemap'] as const;

const filesIn = (directory: string): readonly string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return filesIn(full);
    }
    return full.endsWith('.ts') ? [full] : [];
  });

const codeOnly = (source: string): string =>
  source
    .replaceAll(/\/\*[\s\S]*?\*\//gu, '')
    .replaceAll(/\/\/[^\n]*/gu, '')
    .replaceAll(/'(?:[^'\\\n]|\\.)*'/gu, "''")
    .replaceAll(/"(?:[^"\\\n]|\\.)*"/gu, "''")
    .replaceAll(/`(?:[^`\\]|\\[\s\S])*`/gu, "''");

const SYNTHETIC = /\b\w*(?:guest|cart|principal)\w*\b/iu;

describe('No synthetic purchasing context (#1722)', () => {
  const files = SCANNED.flatMap((directory) => filesIn(path.join(sourceRoot, directory)));

  it('scans the sources of the domain, the ports, the eligibility rules, the builders and the owner translations', () => {
    expect(files.length).toBeGreaterThan(40);
  });

  it('names no Guest, Cart or Principal in any identifier, type or import', () => {
    const found = files.flatMap((file) => {
      const match = SYNTHETIC.exec(codeOnly(readFileSync(file, 'utf-8')));
      return match === null ? [] : [`${path.relative(sourceRoot, file)}: ${match[0]}`];
    });
    expect(found).toEqual([]);
  });

  it('would find one: the scan is not blind to an identifier or an import', () => {
    expect(SYNTHETIC.test(codeOnly("import { GuestContext } from './x.ts';"))).toBe(true);
    expect(SYNTHETIC.test(codeOnly('const cartId = 1;'))).toBe(true);
    expect(SYNTHETIC.test(codeOnly("// a Cart\nconst note = 'a Guest'"))).toBe(false);
  });
});
