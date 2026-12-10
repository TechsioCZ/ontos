import { NodeCrypto } from '@effect/platform-node';
import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import type { TemplateScope } from '../../shared/template-revision.ts';
import type { LanguageHandoffCheck } from '../../src/domain/language/handoff.ts';
import type { LanguageDecision, SelectedLanguageDecision } from '../../src/domain/language/vocabulary.ts';
import { setLanguageMode } from '../../src/services/language-policy-domain.service.ts';
import { decideMessageLanguage, verifyLanguageForHandoff } from '../../src/services/language-selection.service.ts';
import { makeInMemoryTemplatePort } from '../support/in-memory-template-port.ts';
import { makeInMemoryLanguagePolicyPort, selectedOf } from '../support/language-fixtures.ts';
import { actorFor, companyA, companyB, companyScope, domainFor, fictionalDraft } from '../support/template-fixtures.ts';

/**
 * #1796 P3, COM-05 scope matrix. Public intake and the later Current gate must answer the same question about the scope
 * of the original request (R-D7). The oracle is intake itself: for each history it is asked under mode B, and the gate
 * of a message pinned in English under mode A and then tightened to B must give the same answer.
 *
 * The selection service and the gate run here over the whole in-memory store, with a hand-built request scope. The scope
 * the worker loads and the one `decideRequest` derives are covered by `integration/handoff-request-scope.test.ts`.
 */

const TYPE = 'fixture.scope-matrix-notice';
const tenant: TemplateScope = { kind: 'tenant' };
const legalEntity = companyScope(companyA);
const otherLegalEntity = companyScope(companyB);
const policyActor = {
  actionInvocationId: '00000000-0000-4000-8000-0000000000a1',
  principalId: '00000000-0000-4000-8000-0000000000b1',
};

const SEND = 'send';
const MISSING = 'czech_revision_required_by_mode_b';
const AMBIGUOUS = 'template_revision_ambiguous';
type Answer = typeof SEND | typeof MISSING | typeof AMBIGUOUS | 'language_policy_unreadable' | 'other';

/**
 * The history of the Czech identity of one scope. Neither `never` (no Template Type) nor `draft` (a Type with only an
 * unactivated draft) takes the identity over. `ambiguous` is two open activations, which PostgreSQL forbids
 * (`communications_template_activations_open_uk`): those cells only cover the domain code's defensive branch.
 */
const CZECH_STATES = ['never', 'draft', 'active', 'ended', 'unsafe', 'ambiguous'] as const;
type CzechState = (typeof CZECH_STATES)[number];
const ANSWER_OF_STATE = {
  active: SEND,
  ambiguous: AMBIGUOUS,
  draft: MISSING,
  ended: MISSING,
  never: MISSING,
  unsafe: MISSING,
} as const satisfies Record<CzechState, Answer>;

interface Cell {
  /** Where the pinned English revision comes from: the Tenant-wide fallback, or the Legal Entity's own. */
  readonly english: 'tenant' | 'own';
  readonly legalEntityCzech: CzechState;
  readonly request: 'tenant' | 'legal-entity';
  readonly tenantCzech: CzechState;
}

/** R-D7: a Legal Entity that ever activated its own Czech answers with its own state, otherwise the Tenant's counts. */
const approvedAnswerOf = ({ legalEntityCzech, request, tenantCzech }: Cell) => {
  const neverTookOver = legalEntityCzech === 'never' || legalEntityCzech === 'draft';
  return ANSWER_OF_STATE[request === 'tenant' || neverTookOver ? tenantCzech : legalEntityCzech];
};

const nameOf = ({ english, legalEntityCzech, request, tenantCzech }: Cell) =>
  `${request} request, ${english} English, Legal Entity Czech ${legalEntityCzech}, Tenant Czech ${tenantCzech}`;

type Templates = ReturnType<typeof makeInMemoryTemplatePort>;

/** Builds one identity's history and returns its revision id, empty when there is none. */
const revisionIn = (templates: Templates, scope: TemplateScope, language: 'cs' | 'en', state: CzechState) =>
  Effect.gen(function* history() {
    if (state === 'never') {
      return '';
    }
    const t = domainFor(templates.port);
    const actor = actorFor(scope.kind === 'tenant' ? null : scope.legalEntityId);
    const { revision } = yield* t.prepare(
      fictionalDraft({
        body: '[FICTIONAL TEST COPY]',
        language,
        messageType: TYPE,
        optionalPlaceholders: [],
        requiredPlaceholders: [],
        scope,
        subject: '[FICTIONAL TEST COPY]',
      }),
      actor,
    );
    if (state === 'draft') {
      return revision.revisionId;
    }
    const { activation } = yield* t.approve(revision.revisionId, actor);
    if (state === 'ended') {
      yield* t.deactivate(revision.revisionId, 'Fictional retirement', actor);
    }
    if (state === 'unsafe') {
      yield* t.invalidate(revision.revisionId, 'Fictional unsafe wording', actor);
    }
    if (state === 'ambiguous') {
      // PostgreSQL and the in-memory port both refuse this: the fixture pushes the second row past them
      templates.state.activations.push({ ...activation });
    }
    return revision.revisionId;
  });

/** One Tenant with two Legal Entities. The other Legal Entity has both languages and must never serve anybody else. */
const worldOf = (cell: Cell) =>
  Effect.gen(function* world() {
    const templates = makeInMemoryTemplatePort();
    const policies = makeInMemoryLanguagePolicyPort();
    yield* revisionIn(templates, tenant, 'en', 'active');
    yield* revisionIn(templates, otherLegalEntity, 'en', 'active');
    yield* revisionIn(templates, otherLegalEntity, 'cs', 'active');
    if (cell.english === 'own') {
      yield* revisionIn(templates, legalEntity, 'en', 'active');
    }
    const tenantCzechId = yield* revisionIn(templates, tenant, 'cs', cell.tenantCzech);
    const legalEntityCzechId = yield* revisionIn(templates, legalEntity, 'cs', cell.legalEntityCzech);
    const requestScope = cell.request === 'tenant' ? tenant : legalEntity;
    return { legalEntityCzechId, policies, requestScope, templates, tenantCzechId };
  });
type World = Effect.Success<ReturnType<typeof worldOf>>;

const intake = (world: World) =>
  decideMessageLanguage(world.templates.port, world.policies.port, {
    base: { channel: 'email', messageType: TYPE, scope: world.requestScope },
    ownerPermittedLanguages: ['cs', 'en'],
    recipient: { kind: 'trusted', language: 'en' },
  });

const lastGate = (world: World, pinned: SelectedLanguageDecision) =>
  verifyLanguageForHandoff(world.templates.port, world.policies.port, pinned, world.requestScope);

/** The recipient is trusted `en`: any other selected language is a wrong answer. */
const ANSWER_OF_SELECTED_LANGUAGE: ReadonlyMap<string, Answer> = new Map([['en', SEND]]);

const intakeAnswerOf = (decision: LanguageDecision): Answer => {
  if (decision.outcome === 'selected') {
    return ANSWER_OF_SELECTED_LANGUAGE.get(decision.language) ?? 'other';
  }
  return decision.reason === MISSING || decision.reason === AMBIGUOUS ? decision.reason : 'other';
};
const gateAnswerOf = (check: LanguageHandoffCheck): Answer => (check.outcome === 'proceed' ? SEND : check.reason);

const setMode = (world: World, mode: 'A' | 'B') => setLanguageMode(world.policies.port, mode, policyActor);

const answersOf = (cell: Cell) =>
  Effect.gen(function* answers() {
    const world = yield* worldOf(cell);
    yield* setMode(world, 'A');
    const pinned = selectedOf(yield* intake(world));
    expect([pinned.language, pinned.pin.scope]).toEqual(['en', cell.english === 'own' ? world.requestScope : tenant]);
    yield* setMode(world, 'B');
    return {
      gate: gateAnswerOf(yield* lastGate(world, pinned)),
      intake: intakeAnswerOf(yield* intake(world)),
    };
  });

const legalEntityCells: readonly Cell[] = (['tenant', 'own'] as const).flatMap((english) =>
  CZECH_STATES.flatMap((legalEntityCzech) =>
    CZECH_STATES.map((tenantCzech): Cell => ({ english, legalEntityCzech, request: 'legal-entity', tenantCzech })),
  ),
);
/** A Tenant request next to a Legal Entity with an active Czech text of its own, which must not serve it. */
const tenantCells: readonly Cell[] = CZECH_STATES.map((tenantCzech): Cell => ({
  english: 'tenant',
  legalEntityCzech: 'active',
  request: 'tenant',
  tenantCzech,
}));
const cells = [...legalEntityCells, ...tenantCells];

describe('[#1796 P3 COM-05] the last gate answers the intake question about the original request scope', () => {
  for (const cell of cells) {
    it.effect(nameOf(cell), () =>
      Effect.gen(function* agrees() {
        const approved = approvedAnswerOf(cell);
        expect(yield* answersOf(cell)).toEqual({ gate: approved, intake: approved });
      }).pipe(Effect.provide(NodeCrypto.layer)),
    );
  }
});

/**
 * The same without any mode change: the message is decided under mode B from the Tenant-wide English revision while both
 * the Legal Entity and the Tenant have an active Czech one, and one Czech revision changes before the handoff.
 */
const afterDecisionInModeB = <Failure, Requirements>(
  change: (world: World) => Effect.Effect<unknown, Failure, Requirements>,
) =>
  Effect.gen(function* later() {
    const world = yield* worldOf({
      english: 'tenant',
      legalEntityCzech: 'active',
      request: 'legal-entity',
      tenantCzech: 'active',
    });
    const pinned = selectedOf(yield* intake(world));
    expect([pinned.language, pinned.mode, pinned.pin.scope]).toEqual(['en', 'B', tenant]);
    yield* change(world);
    return {
      gate: gateAnswerOf(yield* lastGate(world, pinned)),
      intake: intakeAnswerOf(yield* intake(world)),
    };
  });

const invalidateLegalEntityCzech = (world: World) =>
  domainFor(world.templates.port).invalidate(world.legalEntityCzechId, 'Fictional unsafe wording', actorFor(companyA));
const retireTenantCzech = (world: World) =>
  domainFor(world.templates.port).deactivate(world.tenantCzechId, 'Fictional retirement', actorFor(null));

describe('[#1796 P3 COM-05] a Czech revision that changes after a decision made in mode B', () => {
  it.effect('the gate stops after the Legal Entity Czech revision became unsafe', () =>
    Effect.gen(function* ownBecameUnsafe() {
      expect(yield* afterDecisionInModeB(invalidateLegalEntityCzech)).toEqual({ gate: MISSING, intake: MISSING });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect('the gate proceeds after the unused Tenant Czech revision was retired', () =>
    Effect.gen(function* unusedRetired() {
      expect(yield* afterDecisionInModeB(retireTenantCzech)).toEqual({ gate: SEND, intake: SEND });
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
});
