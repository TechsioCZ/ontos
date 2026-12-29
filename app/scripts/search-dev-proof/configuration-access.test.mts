import { Layer, Effect, Option, Predicate, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { ConfigurationViewSchema } from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import {
  BUSINESS_DEFAULTS_VERSION,
  discoveryDefaultsV1,
} from '../../verticals/commerce-search/src/configuration/policy/defaults.ts';
import { runConfigurationAccess } from './configuration-access.mts';
import type { StorefrontWriter } from './configuration-access.mts';
import type { ConfigurationOwner } from './configuration.mts';
import type { ProofAccountKey } from './config.mts';
import { ProofRecorder, proofRecorder } from './report.mts';
import type { StaffBrowser } from './staff.mts';

/*
 * The per-shop Search configuration permissions and the Full access release follow (#1771, #1599) against a scripted
 * Shell (access explanations, Novinky, gateway context) and a scripted Commerce Search owner. demo-owner's Full access
 * role must hold every split key through the release step alone; demo-sales must be refused a Storefront draft and
 * its validation with 403 action_permission_denied and leave the draft head; demo-norole must get no gateway context.
 */

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const storefrontAppId = 'ontos-demo-search';
const revision = 'a'.repeat(64);
const RELEASE = '6f1d3c2a-8b4e-4f7a-9c1d-2e3f4a5b6c7d';
const FULL_ACCESS = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const FULL_ACCESS_NAME = 'Plný přístup';
const ROLE_REVISION = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const DECISION = '3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f';
const ACTIVE_REVISION = '4d5e6f7a-8b9c-4d0e-8f1a-2b3c4d5e6f7a';
const ACTIVATION = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';
const SHELL_API = '/shell-super-app-api';
const SPLIT_KEYS = [
  'commerce.search.storefront-search-configuration-draft.save',
  'commerce.search.storefront-search-lexicon-draft.save',
  'commerce.search.storefront-search-merchandising-draft.save',
  'commerce.search.storefront-search-configuration.validate',
  'commerce.search.tenant-search-configuration-draft.save',
  'commerce.search.tenant-search-lexicon-draft.save',
  'commerce.search.tenant-search-merchandising-draft.save',
  'commerce.search.tenant-search-configuration.validate',
] as const;
const SALES = 'sales@example.invalid';
const SALES_ACCESS = `Search configuration access of ${SALES}`;
const SALES_SAVE = `${SALES} is refused a Storefront configuration draft`;
const SALES_VALIDATE = `${SALES} is refused a Storefront configuration validation`;
const DRAFT_STEP = 'refused writes leave the Storefront configuration draft head as it was';
const NOROLE_STEP = 'norole@example.invalid gets no Commerce Search gateway context';
const PERMISSION_DENIED = { code: 'action_permission_denied', status: 403 };
const decodeView = Schema.decodeUnknownSync(ConfigurationViewSchema);
const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));
const unused = () => Effect.die('demo-owner writes nothing in the access checks');

interface Scenario {
  /**
   * How a role holds the split keys: the Tenant Full access template by the release step alone (`automatic`) or by
   * Adoption, a Company-scoped or another template role by the release step, the Tenant Full access template while
   * demo-owner's own answer is NEEDS_APPROVAL (`needsApproval`), or no release brought them.
   */
  readonly follow: 'adopted' | 'automatic' | 'company' | 'needsApproval' | 'otherTemplate' | 'unreleased';
  /** What demo-owner's explanation of demo-sales answers for every split key. */
  readonly sales: 'ALLOWED' | 'DENIED' | 'UNDECLARED';
  /** Whether Search wrongly admits demo-sales' draft and writes it. */
  readonly saveAdmitted: boolean;
}

const session = (key: ProofAccountKey, client: HttpClient.HttpClient): StaffBrowser => ({
  account: {
    email: `${key}@example.invalid`,
    expectedState: key === 'norole' ? 'access_blocked' : 'authenticated',
    password: Redacted.make('unused'),
    principalId: key,
    tenantId,
  },
  browser: { client, origin: 'https://shell.invalid' },
  compositionRevision: key === 'norole' ? Option.none() : Option.some(revision),
  legalEntityId: Option.none(),
});

/** One explanation; a NEEDS_APPROVAL answer still names the Full access grant, as an approval-gated grant does. */
const explanation = (outcome: Scenario['sales'] | 'NEEDS_APPROVAL', capabilityKey: string) => ({
  authority:
    outcome === 'ALLOWED' || outcome === 'NEEDS_APPROVAL'
      ? [{ capabilityKey, mode: 'run', roleId: FULL_ACCESS, roleName: FULL_ACCESS_NAME, selector: 'all' }]
      : [],
  authorityMetadata: 'included',
  grantableBy: [],
  outcome: outcome === 'UNDECLARED' ? 'DENIED' : outcome,
  reasonCodes: [
    {
      ALLOWED: 'allow.granted',
      DENIED: 'deny.insufficient_grant',
      NEEDS_APPROVAL: 'approval.required',
      UNDECLARED: 'deny.declaration_missing',
    }[outcome],
  ],
});

const releaseItem = (capabilityKey: string, index: number, follow: Scenario['follow']) => ({
  addedCells: [],
  affectedAgentCount: 0,
  affectedHumanCount: 1,
  automaticPendingRoleIds: [],
  automaticRoleIds: follow === 'adopted' ? [] : [FULL_ACCESS],
  batchEligible: false,
  capabilityKey,
  catalogSnapshotId: RELEASE,
  declaration: {},
  history:
    follow === 'adopted'
      ? [{ decision: 'adopt', id: DECISION, roles: [{ revisionId: ROLE_REVISION, roleId: FULL_ACCESS }] }]
      : [],
  holders: [],
  id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
  kind: 'split',
  lineageFrom: [],
  removedCells: [],
  requiresIndividualDecision: false,
  risk: 'routine',
  status: follow === 'adopted' ? 'adopted' : 'pending',
  suggestedRoleIds: [],
  unchangeableRoleIds: [],
  widens: false,
});

const novinky = (follow: Scenario['follow']) => ({
  catalogSnapshotId: RELEASE,
  items: follow === 'unreleased' ? [] : SPLIT_KEYS.map((key, index) => releaseItem(key, index, follow)),
  nextCursor: null,
  roles: [
    {
      catalogSnapshotId: RELEASE,
      cells: [],
      holderCount: 1,
      id: FULL_ACCESS,
      name: FULL_ACCESS_NAME,
      provenance: follow === 'adopted' ? 'customer_changed' : 'template',
      revision: 2,
      revisionId: ROLE_REVISION,
      scope: follow === 'company' ? 'company' : 'tenant',
      templateKey: follow === 'otherTemplate' ? 'sales' : 'full_access',
    },
  ],
  writeAvailability: { available: true, reason: 'ready' },
});

/** demo-owner's Shell: Novinky, and its explanations of itself and of demo-sales. */
const ownerShell = (scenario: Scenario) =>
  HttpClient.make((request, url) => {
    const { capabilityKey, subjectPrincipalId } = decodeBody(
      Predicate.isTagged(request.body, 'Uint8Array') ? new TextDecoder().decode(request.body.body) : '{}',
    );
    const reply = (body: ReturnType<typeof novinky> | ReturnType<typeof explanation>) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
    if (url.pathname === `${SHELL_API}/shell/access/changes/list`) {
      return reply(novinky(scenario.follow));
    }
    if (url.pathname === `${SHELL_API}/shell/access/explain` && Predicate.isString(capabilityKey)) {
      const own = scenario.follow === 'needsApproval' ? 'NEEDS_APPROVAL' : 'ALLOWED';
      return reply(explanation(subjectPrincipalId === 'sales' ? scenario.sales : own, capabilityKey));
    }
    return Effect.die(`Unexpected request to ${url.pathname}`);
  });

/** How the Shell treats demo-norole when the check runs. */
interface NoroleSession {
  /** Whether the Shell wrongly issues demo-norole a gateway context. */
  readonly issues: boolean;
  /** The state the Shell reads demo-norole's session in: `anonymous` once the session expired. */
  readonly state: 'access_blocked' | 'anonymous';
}

const REFUSED_NOROLE: NoroleSession = { issues: false, state: 'access_blocked' };
const ISSUED_NOROLE: NoroleSession = { ...REFUSED_NOROLE, issues: true };
const EXPIRED_NOROLE: NoroleSession = { issues: false, state: 'anonymous' };
const NOROLE_IDENTITY = {
  displayName: 'Demo norole',
  email: 'norole@example.invalid',
  principalId: 'norole',
  tenantId,
};
const GATEWAY_REFUSAL = {
  _tag: 'GatewayAuthenticationRequiredProblem',
  detail: 'A valid Shell session is required.',
  status: 401,
  title: 'Gateway authentication required',
  type: 'https://ontos.dev/problems/gateway-authentication-required',
};

/** demo-norole's Shell: its session in the scripted state, and the gateway context it answers. */
const noroleShell = ({ issues, state }: NoroleSession) =>
  HttpClient.make((request, url) => {
    if (url.pathname === `${SHELL_API}/auth/session`) {
      const body = state === 'anonymous' ? { state } : { identity: NOROLE_IDENTITY, state };
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
    }
    if (url.pathname !== `${SHELL_API}/auth/gateway-context`) {
      return Effect.die(`Unexpected request to ${url.pathname}`);
    }
    const answer = issues ? Response.json({ token: 'issued' }) : Response.json(GATEWAY_REFUSAL, { status: 401 });
    return Effect.succeed(HttpClientResponse.fromWeb(request, answer));
  });

const exercise = (scenario: Scenario, norole: NoroleSession = REFUSED_NOROLE) =>
  Effect.gen(function* access() {
    const calls: string[] = [];
    const state = { draftVersion: 3 };
    const configuration: ConfigurationOwner = {
      activate: unused,
      authorizePreview: unused,
      current: Effect.sync(() =>
        decodeView({
          activationId: ACTIVATION,
          businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
          draftVersion: state.draftVersion,
          generation: 5,
          options: discoveryDefaultsV1.options,
          provenance: {},
          revisionId: ACTIVE_REVISION,
          scope: { languageTag: 'cs', storefrontAppId, tenantId },
        }),
      ),
      revision: () => Effect.succeed(Option.none()),
      save: unused,
      validate: unused,
    };
    const writer: StorefrontWriter = {
      save: (candidate) =>
        Effect.sync(() => {
          calls.push(`save at draft version ${String(candidate.expectedDraftVersion)}`);
          if (!scenario.saveAdmitted) {
            return PERMISSION_DENIED;
          }
          state.draftVersion += 1;
          return { code: 'accepted', status: 200 };
        }),
      validate: (candidate) =>
        Effect.sync(() => {
          calls.push(`validate ${candidate.revisionId}`);
          return PERMISSION_DENIED;
        }),
    };
    yield* runConfigurationAccess({
      configuration,
      norole: Option.some(session('norole', noroleShell(norole))),
      owner: session('owner', ownerShell(scenario)),
      ownerRevision: revision,
      sales: Option.some({ browser: session('sales', noHttp), writer }),
      storefrontAppId,
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    return { calls, steps: checks.map(({ step, verdict }) => [step, verdict]) };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

const followSteps = (verdict: string) =>
  SPLIT_KEYS.map((key) => [`Full access follows the access release: ${key}`, verdict]);

it.effect('passes when Full access follows the release and demo-sales is refused without a draft', () =>
  Effect.gen(function* followed() {
    const result = yield* exercise({ follow: 'automatic', sales: 'DENIED', saveAdmitted: false });
    expect(result.steps).toEqual([
      ...followSteps('PASS'),
      [SALES_ACCESS, 'PASS'],
      [SALES_SAVE, 'PASS'],
      [SALES_VALIDATE, 'PASS'],
      [DRAFT_STEP, 'PASS'],
      [NOROLE_STEP, 'PASS'],
    ]);
    expect(result.calls).toEqual(['save at draft version 4', `validate ${ACTIVE_REVISION}`]);
  }),
);

it.effect('fails a role that got the keys by Adoption and a draft Search admitted and wrote', () =>
  Effect.gen(function* adopted() {
    const result = yield* exercise({ follow: 'adopted', sales: 'DENIED', saveAdmitted: true });
    expect(result.steps).toEqual([
      ...followSteps('FAIL'),
      [SALES_ACCESS, 'PASS'],
      [SALES_SAVE, 'FAIL'],
      [SALES_VALIDATE, 'PASS'],
      [DRAFT_STEP, 'FAIL'],
      [NOROLE_STEP, 'PASS'],
    ]);
  }),
);

it.effect('fails every key demo-owner is not ALLOWED, though its answer names the Full access grant', () =>
  Effect.gen(function* needsApproval() {
    const result = yield* exercise({ follow: 'needsApproval', sales: 'DENIED', saveAdmitted: false });
    expect(result.steps).toEqual([
      ...followSteps('FAIL'),
      [SALES_ACCESS, 'PASS'],
      [SALES_SAVE, 'PASS'],
      [SALES_VALIDATE, 'PASS'],
      [DRAFT_STEP, 'PASS'],
      [NOROLE_STEP, 'PASS'],
    ]);
  }),
);

it.effect('blocks without a release item for the keys, and writes nothing while demo-sales holds them', () =>
  Effect.gen(function* unreleased() {
    const result = yield* exercise({ follow: 'unreleased', sales: 'ALLOWED', saveAdmitted: false });
    expect(result.steps).toEqual([...followSteps('BLOCKED'), [SALES_ACCESS, 'BLOCKED'], [NOROLE_STEP, 'PASS']]);
    expect(result.calls).toEqual([]);
  }),
);

it.effect('fails a role that follows the release by itself but is not the Tenant Full access template', () =>
  Effect.gen(function* notFullAccess() {
    const company = yield* exercise({ follow: 'company', sales: 'DENIED', saveAdmitted: false });
    const otherTemplate = yield* exercise({ follow: 'otherTemplate', sales: 'DENIED', saveAdmitted: false });
    const steps = [
      ...followSteps('FAIL'),
      [SALES_ACCESS, 'PASS'],
      [SALES_SAVE, 'PASS'],
      [SALES_VALIDATE, 'PASS'],
      [DRAFT_STEP, 'PASS'],
      [NOROLE_STEP, 'PASS'],
    ];
    expect(company.steps).toEqual(steps);
    expect(otherTemplate.steps).toEqual(steps);
  }),
);

it.effect('fails an undeclared key of demo-sales and a gateway context issued to demo-norole', () =>
  Effect.gen(function* undeclared() {
    const result = yield* exercise({ follow: 'automatic', sales: 'UNDECLARED', saveAdmitted: false }, ISSUED_NOROLE);
    expect(result.steps).toEqual([...followSteps('PASS'), [SALES_ACCESS, 'FAIL'], [NOROLE_STEP, 'FAIL']]);
    expect(result.calls).toEqual([]);
  }),
);

it.effect('blocks the gateway context check when the Shell no longer reads demo-norole as access_blocked', () =>
  Effect.gen(function* expired() {
    const result = yield* exercise({ follow: 'automatic', sales: 'DENIED', saveAdmitted: false }, EXPIRED_NOROLE);
    expect(result.steps).toEqual([
      ...followSteps('PASS'),
      [SALES_ACCESS, 'PASS'],
      [SALES_SAVE, 'PASS'],
      [SALES_VALIDATE, 'PASS'],
      [DRAFT_STEP, 'PASS'],
      [NOROLE_STEP, 'BLOCKED'],
    ]);
  }),
);
