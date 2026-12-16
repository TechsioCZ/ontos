import { Effect } from 'effect';

import {
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
  WithdrawPublicationResultSchema,
} from '../../../../../../verticals/content/shared/action-contracts.ts';
import { plainDocument } from '../content-documents.ts';
import { headerValue } from '../raw-http.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import { staffWriter } from '../world.ts';
import type { AcceptanceRunner } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { textPageOf } from './e1-content.ts';
import { ownerName } from './e1-pages.ts';
import { holdsNone, neverStored, statusIs, threeWays } from './observe.ts';
import { publishedPage } from './published.ts';

/*
 * E1-19: HEAD and a conditional GET are decided as GET is, from the owners as they are now. After a publication change
 * made through Content's own Actions, and after a VISIBILITY revoke, nothing answers 304 or keeps the former page.
 */

const MULTI = 'dep-multi';
const FORMER_TITLE = 'Měnící se text (cs)';
const NEW_TITLE = 'Nové vydání textu';

const headAndConditional: AcceptanceRunner = {
  id: 'E1-19',
  run: Effect.fn('E1.E1-19')(function* sameGateAfterChange(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const deployment = yield* deploymentOfRun(context, MULTI);
    const { changing, staffSecret, world } = context.acceptance;
    const writer = staffWriter(world, staffSecret);
    const refusedBy = Effect.mapError(({ reason }: { readonly reason: string }) => reason);

    const observe = Effect.fn('E1.observeThreeWays')(function* observeThreeWays(
      page: { readonly host: string; readonly path: string },
      label: string,
      expected: number,
      words: { readonly absent: readonly string[]; readonly present?: string | undefined },
    ) {
      const answers = yield* threeWays(context, 'E1-19', deployment, page, label);
      artifacts.push(...answers.artifacts);
      for (const [kind, response] of [
        ['GET', answers.get],
        ['HEAD', answers.head],
        ['conditional GET', answers.conditional],
      ] as const) {
        checks.push(statusIs(`${kind}: ${label}`, expected, response), neverStored(`${kind}: ${label}`, response));
      }
      checks.push(
        check(`HEAD carries no body: ${label}`, answers.head.body === '', 'empty', `${answers.head.body.length}`),
        holdsNone(`GET: ${label}`, answers.get, words.absent),
        holdsNone(`conditional GET: ${label}`, answers.conditional, words.absent),
      );
      const { present } = words;
      if (present !== undefined) {
        checks.push(
          check(
            `GET and conditional GET show ${present}: ${label}`,
            answers.get.body.includes(present) && answers.conditional.body.includes(present),
            present,
            answers.get.body.includes(present) && answers.conditional.body.includes(present) ? present : 'not shown',
          ),
        );
      }
    });

    const text = yield* textPageOf(context, 'changing', 'cs');
    yield* observe(text, 'the published text', 200, { absent: [NEW_TITLE], present: FORMER_TITLE });
    const identity = { contentId: changing.contentId, variantId: changing.variantId };
    const { revisionId } = yield* writer
      .act(
        'save-revision',
        { ...identity, document: plainDocument(NEW_TITLE, 'cs'), expectedHeadRevisionId: changing.revisionId },
        SaveRevisionResultSchema,
      )
      .pipe(refusedBy);
    yield* writer
      .act('publish-revision', { ...identity, expectedPublicationVersion: 1, revisionId }, PublishRevisionResultSchema)
      .pipe(refusedBy);
    yield* observe(text, 'the newly published revision', 200, { absent: [FORMER_TITLE], present: NEW_TITLE });
    yield* writer
      .act('withdraw-publication', { ...identity, expectedPublicationVersion: 2 }, WithdrawPublicationResultSchema)
      .pipe(refusedBy);
    yield* observe(text, 'the withdrawn text', 404, { absent: [FORMER_TITLE, NEW_TITLE] });

    const page = publishedPage(context, MULTI, { language: 'cs', state: 'REVOCABLE' });
    const name = yield* ownerName(context, deployment, page);
    yield* observe(page, 'a visible Product', 200, { absent: [], present: name });
    yield* context.acceptance.revocable.revoke;
    yield* observe(page, 'the Product after its VISIBILITY was revoked', 404, { absent: [name] });
    const after = yield* threeWays(context, 'E1-19', deployment, page, 'the revoked Product again');
    artifacts.push(...after.artifacts);
    checks.push(
      check(
        'the revoked Product is redirected nowhere',
        after.all.every(({ response }) => headerValue(response, 'location') === undefined),
        'no Location',
        after.all.map(({ response }) => headerValue(response, 'location') ?? 'none').join(', '),
      ),
    );
    return { artifacts, checks };
  }),
};

export const e1ChangeRunners: readonly AcceptanceRunner[] = [headAndConditional];
