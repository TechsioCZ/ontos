import { Effect, FileSystem, Schema } from 'effect';

import { runBrowserSpec, writeBrowserInput } from './browser-spec.ts';
import type { BrowserWorld } from './browser-world.ts';
import type { JourneyRecord } from './cart-acceptance-model.mts';
import { check } from './journey-failure.ts';

/*
 * The accessibility journey of the Cart's pages (E29 #1906, #2004 B1): the spec `a11y.states` audits five states of the
 * reference Storefront with Playwright's own accessibility snapshot and DOM rules (no axe-core: the repository has none).
 * This side judges the facts it wrote. Colour contrast is not judged anywhere.
 *
 * Real: Chromium, the Storefront and its BFF, D24, the owners. Not real: nothing in this journey.
 */
export type A11yVerdict = Pick<JourneyRecord, 'blockedBy' | 'firstFailingStep' | 'observed' | 'outcome'>;

const AuditSchema = Schema.Struct({
  controls: Schema.Number,
  h1: Schema.Number,
  imagesWithoutAlt: Schema.Number,
  lang: Schema.String,
  mains: Schema.Number,
  repeated: Schema.Array(Schema.String),
  title: Schema.String,
  unnamed: Schema.Array(Schema.String),
  unreachable: Schema.Array(Schema.String),
});
const decodeAudit = Schema.decodeUnknownSync(Schema.fromJsonString(AuditSchema));

export const STATES = ['signin', 'cart-empty', 'product', 'product-added', 'cart-lines'] as const;

export const cartPagesAreAccessible = (bw: BrowserWorld) =>
  Effect.gen(function* a11y() {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    yield* writeBrowserInput(bw, directory);
    const facts = yield* runBrowserSpec(bw, directory, 'a11y.states');
    const said: string[] = [];
    const findings: string[] = [];
    for (const state of STATES) {
      const audit = decodeAudit(facts.steps[`audit.${state}`] ?? '{}');
      const rules: readonly [boolean, string][] = [
        [audit.controls > 0, 'the accessibility snapshot lists no control'],
        [audit.unnamed.length === 0, `controls without an accessible name: ${audit.unnamed.join(' | ')}`],
        [audit.lang !== '', 'the document states no language'],
        [audit.title.trim() !== '', 'the document has no title'],
        [audit.mains === 1, `${String(audit.mains)} main landmarks, not one`],
        [audit.h1 === 1, `${String(audit.h1)} top-level headings, not one`],
        [audit.repeated.length === 0, `duplicate ids ${audit.repeated.join(', ')}`],
        [audit.imagesWithoutAlt === 0, `${String(audit.imagesWithoutAlt)} images without an alt attribute`],
        [audit.unreachable.length === 0, `not reachable by the Tab key: ${audit.unreachable.join(' | ')}`],
      ];
      findings.push(...rules.filter(([holds]) => !holds).map(([, what]) => `${state}: ${what}`));
      said.push(`${state} (${String(audit.controls)} controls)`);
    }
    if (facts.steps['announced'] !== 'true') {
      findings.push('the outcome of the add is not in a status, alert or live region');
    }
    yield* check(findings.length === 0, findings.join('; '));
    const done: A11yVerdict = {
      observed: `the pages ${said.join(', ')} have a named control each, a language, a title, one main landmark and one heading, unique ids, alt on every image and every control reachable by Tab; the add outcome is announced in a live region; colour contrast was not checked`,
      outcome: 'PASSED',
    };
    return done;
  });
