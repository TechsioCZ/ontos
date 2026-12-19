import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

/*
 * An independent XML 1.0 well-formedness check by libxml2's `xmllint`, used only by tests. The reader in
 * `xml-wellformed.ts` accepts what the writer produces and so cannot prove the writer right; this one is another
 * implementation. It is looked up in fixed system directories only. A machine without it, CI included (the Ubuntu runner
 * image ships no `libxml2-utils`), leaves its checks out and says so on standard error: that is NOT_RUN, never a pass.
 * An installed `xmllint` that refuses a document fails the test.
 */

const LOCATIONS = ['/usr/bin/xmllint', '/usr/local/bin/xmllint', '/opt/homebrew/bin/xmllint'];
const xmllint = LOCATIONS.find((location) => existsSync(location));

/** Whether `xmllint` is installed in one of the fixed system directories. */
export const hasXmllint = xmllint !== undefined;

if (!hasXmllint) {
  process.stderr.write('NOT_RUN (XML check by xmllint): xmllint is not installed in a fixed system directory\n');
}

export interface XmllintVerdict {
  readonly ok: boolean;
  readonly report: string;
}

/** `xmllint --noout` of the document, read from standard input. */
export const xmllintOf = (document: string): XmllintVerdict => {
  if (xmllint === undefined) {
    return { ok: false, report: 'xmllint is not installed' };
  }
  const run = spawnSync(xmllint, ['--noout', '-'], { encoding: 'utf-8', input: document });
  return { ok: run.error === undefined && run.status === 0, report: `${run.stderr}${run.error?.message ?? ''}` };
};
