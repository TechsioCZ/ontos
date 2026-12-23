import { Effect, Option, Redacted, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import {
  ExplainAccessResponseSchema,
  ListAccessChangesResponseSchema,
} from '../../apps/shell-super-app/shared/access-admin-api.ts';
import type { ListAccessChangesResponse } from '../../apps/shell-super-app/shared/access-admin-api.ts';
import {
  CurrentSessionSchema,
  ShellAuthenticationApi,
  shellAuthenticationApiContract,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import { GatewayAuthenticationRequiredProblemSchema } from '../../packages/shared-contracts/src/gateway-context.ts';
import { SaveStorefrontSearchConfigurationDraftPayloadSchema } from '../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import { ValidateStorefrontSearchConfigurationPayloadSchema } from '../../verticals/commerce-search/shared/actions/validate-search-configuration.ts';
import type { ConfigurationView } from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import { executeSaveStorefrontSearchConfigurationDraftWithAuthorization } from '../../verticals/commerce-search/src/api/save-storefront-search-configuration-draft-action-client.ts';
import { executeValidateStorefrontSearchConfigurationWithAuthorization } from '../../verticals/commerce-search/src/api/validate-storefront-search-configuration-action-client.ts';
import { describeFailure } from '../search-local/outcomes.mts';
import type { HarnessPhase } from '../search-local/outcomes.mts';
import type { GovernedAction } from '../search-local/owner-call.mts';
import { decodePayload, ownerCallContext } from '../search-local/session.mts';
import type { StaffSession } from '../search-local/session.mts';
import type { DevProofConfig, ProofAccountKey } from './config.mts';
import { liveConfigurationOwner } from './configuration.mts';
import type { ConfigurationOwner, SaveCandidate, ValidateCandidate } from './configuration.mts';
import { decodeAnswer, httpStatusField, problemOf, shellGet, shellPost, statusField } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { check, record } from './report.mts';
import type { ProofFields, ProofVerdict } from './report.mts';
import { idempotencyKey } from './seed.mts';
import type { StaffBrowser } from './staff.mts';

/*
 * Per-shop Search configuration permissions and the Full access release follow (#1599, #1771), right after the
 * configuration lifecycle left the Demo storefront as found. The split Search configuration capabilities are decided
 * on one Storefront (four keys, asked on the Storefront Client's storefront) or on the Tenant (four keys).
 * demo-owner's own explanation of each must be ALLOWED through an unchanged Full access role that Core's Novinky list
 * names as holding the key's release item by the release step alone (`automaticRoleIds`), with no Adoption of it.
 * demo-owner's explanation of demo-sales must be DENIED for each published key; demo-sales then saves and validates a
 * Storefront draft and must be refused with HTTP 403 `action_permission_denied`, and demo-owner must then read the
 * draft head as it was. demo-norole's access-blocked session must get no gateway context: it reaches no owner Action.
 */

const ACCESS_PHASE = 'access';
const PHASE = 'configuration';
const OWNER_PHASE: HarnessPhase = 'storefront';
const AUDIENCE = 'commerce-search';
const MODULE_KEY = 'commerce.search';
const STOREFRONT = 'STOREFRONT';
const TEMPLATE = 'template';
const FULL_ACCESS_TEMPLATE = 'full_access';
const TENANT = 'tenant';
const ADOPT = 'adopt';
const ALLOWED = 'ALLOWED';
const DENIED = 'DENIED';
const DECLARATION_MISSING = 'deny.declaration_missing';
const PERMISSION_DENIED = 'action_permission_denied';
const FORBIDDEN = 403;
const UNAUTHENTICATED = 401;
const PAGE_SIZE = 100;
const EXPLAIN = '/shell/access/explain';
const NOVINKY = '/shell/access/changes/list';
const GATEWAY_CONTEXT = '/auth/gateway-context';
const SESSION = '/auth/session';
const ACCESS_BLOCKED = 'access_blocked';
const NOROLE_EXPECTED = 'demo-norole signed in, its session still read as access_blocked';

/** The split Search configuration keys (#1771): a Storefront key is decided on one shop, a Tenant key on none. */
const STOREFRONT_KEYS = [
  'commerce.search.storefront-search-configuration-draft.save',
  'commerce.search.storefront-search-lexicon-draft.save',
  'commerce.search.storefront-search-merchandising-draft.save',
  'commerce.search.storefront-search-configuration.validate',
] as const;
const TENANT_KEYS = [
  'commerce.search.tenant-search-configuration-draft.save',
  'commerce.search.tenant-search-lexicon-draft.save',
  'commerce.search.tenant-search-merchandising-draft.save',
  'commerce.search.tenant-search-configuration.validate',
] as const;
const SPLIT_KEYS: readonly string[] = [...STOREFRONT_KEYS, ...TENANT_KEYS];

const FOLLOW_STEP = 'Full access follows the access release';
const FOLLOW_EXPECTED =
  'ALLOWED to demo-owner through the unchanged Tenant Full access role (template full_access) that Novinky lists ' +
  'as holding the release item automatically (automaticRoleIds, not pending, no Adoption)';
const NOVINKY_EXPECTED = 'demo-owner reads Novinky of a published access release';
const ACCESS_EXPECTED = 'every split Search configuration capability published and explained DENIED';
const DRAFT_STEP = 'refused writes leave the Storefront configuration draft head as it was';
const DRAFT_EXPECTED = 'the same draft version and no revision after it, read as demo-owner';

type ActiveView = Extract<ConfigurationView, { readonly activationId: string }>;
type Novinky = Pick<ListAccessChangesResponse, 'catalogSnapshotId' | 'items' | 'roles'>;
type NovinkyItem = ListAccessChangesResponse['items'][number];

/** What a write answered: the status and code of its Problem Details, or no status when no answer arrived. */
interface WriteAnswer {
  readonly code: string;
  readonly status: number | null;
}
type WriteCall = Effect.Effect<WriteAnswer, never, HttpClient.HttpClient | SecureRandom.SecureRandom>;

/** The Storefront configuration writes one signed-in person sends to Commerce Search. */
export interface StorefrontWriter {
  readonly save: (candidate: SaveCandidate) => WriteCall;
  readonly validate: (candidate: ValidateCandidate) => WriteCall;
}

interface SignedInWriter {
  readonly browser: StaffBrowser;
  readonly writer: StorefrontWriter;
}

interface ConfigurationAccessInput {
  /** demo-owner's reads of the storefront's configuration and its revisions. */
  readonly configuration: ConfigurationOwner;
  readonly norole: Option.Option<StaffBrowser>;
  /** demo-owner's Shell browser: the access explanations and Novinky. */
  readonly owner: StaffBrowser;
  readonly ownerRevision: string;
  readonly sales: Option.Option<SignedInWriter>;
  readonly storefrontAppId: string;
}

interface Judgement {
  readonly fields: ProofFields;
  readonly verdict: ProofVerdict;
}

const ACCEPTED: WriteAnswer = { code: 'accepted', status: 200 };
const RefusalSchema = Schema.Struct({ code: Schema.optionalKey(Schema.String), status: Schema.Int });

/** The status and code of an owner's Problem Details; a failure without them (transport, schema) has no status. */
const answerOf = <Failure,>(failure: Failure): WriteAnswer =>
  Option.match(Schema.decodeUnknownOption(RefusalSchema)(failure), {
    onNone: () => ({ code: describeFailure(failure), status: null }),
    onSome: ({ code = 'none', status }) => ({ code, status }),
  });

/** One write as the generated client sends it, keeping the owner's status and code instead of a readable reason. */
const send = <Payload, DecodingServices, Success, Failure, Requirements>(
  session: StaffSession,
  write: {
    readonly candidate: object;
    readonly execute: GovernedAction<Payload, Success, Failure, Requirements>;
    readonly runId: string;
    readonly schema: Schema.Decoder<Payload, DecodingServices>;
    readonly step: string;
  },
) =>
  Effect.gen(function* sendWrite() {
    const payload = yield* decodePayload(OWNER_PHASE, write.step, AUDIENCE, write.schema, write.candidate);
    const context = yield* ownerCallContext(session, OWNER_PHASE, write.step, AUDIENCE);
    const key = idempotencyKey({ runId: write.runId }, `configuration access ${write.step}`);
    const sent = write.execute(payload, Redacted.value(context.credential), key, {
      baseUrl: context.baseUrl,
      compositionRevision: context.compositionRevision,
      idempotencyKey: key,
    });
    return yield* Effect.match(sent, { onFailure: answerOf, onSuccess: (): WriteAnswer => ACCEPTED });
  }).pipe(
    Effect.match({
      onFailure: ({ outcome }): WriteAnswer => ({ code: describeFailure(outcome), status: null }),
      onSuccess: (answer) => answer,
    }),
  );

const liveStorefrontWriter = (session: StaffSession, runId: string): StorefrontWriter => ({
  save: (candidate) =>
    send(session, {
      candidate,
      execute: executeSaveStorefrontSearchConfigurationDraftWithAuthorization,
      runId,
      schema: SaveStorefrontSearchConfigurationDraftPayloadSchema,
      step: 'refused storefront draft save',
    }),
  validate: (candidate) =>
    send(session, {
      candidate,
      execute: executeValidateStorefrontSearchConfigurationWithAuthorization,
      runId,
      schema: ValidateStorefrontSearchConfigurationPayloadSchema,
      step: 'refused storefront validation',
    }),
});

/** One signed-in browser as a governed-Action session, built as the staff phase builds demo-owner's. */
const sessionOf = (staff: StaffBrowser, compositionRevision: string) =>
  Effect.gen(function* signedInSession() {
    const session: StaffSession = {
      client: yield* HttpApiClient.makeWith(ShellAuthenticationApi, {
        baseUrl: `${staff.browser.origin}${shellAuthenticationApiContract.apiPrefix}`,
        httpClient: staff.browser.client,
      }),
      compositionRevision,
      email: staff.account.email,
      principalId: staff.account.principalId,
      shellOrigin: staff.browser.origin,
      tenantId: staff.account.tenantId,
    };
    return session;
  });

/** One access question in the Tenant context; a Storefront key names the proof storefront as its record. */
const explainBody = (capabilityKey: string, storefrontAppId: string, subject: Option.Option<string>): JsonBody => {
  const capability = { capabilityKey, mode: 'run', scope: { kind: TENANT } };
  const question = STOREFRONT_KEYS.some((key) => key === capabilityKey)
    ? { ...capability, target: { moduleKey: MODULE_KEY, recordKey: storefrontAppId } }
    : capability;
  return Option.match(subject, {
    onNone: () => question,
    onSome: (subjectPrincipalId) => ({ ...question, subjectPrincipalId }),
  });
};

/** Every page of the tenant's Novinky as demo-owner reads them; none when a page is not a decodable 200. */
const readNovinky = (owner: StaffBrowser) =>
  Effect.gen(function* novinkyPages() {
    const items: NovinkyItem[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const answer = yield* shellPost(
        owner.browser,
        NOVINKY,
        cursor === undefined ? { limit: PAGE_SIZE } : { cursor, limit: PAGE_SIZE },
      );
      const page = decodeAnswer(ListAccessChangesResponseSchema, answer);
      if (Option.isNone(page)) {
        return { answer, novinky: Option.none<Novinky>() };
      }
      const { catalogSnapshotId, nextCursor, roles } = page.value;
      items.push(...page.value.items);
      if (nextCursor === null || seen.has(nextCursor)) {
        return { answer, novinky: Option.some<Novinky>({ catalogSnapshotId, items, roles }) };
      }
      seen.add(nextCursor);
      cursor = nextCursor;
    }
  });

/** Core's facts on one release item: the role holds it through the release step, not pending and never adopted. */
const followedAutomatically = (item: NovinkyItem, roleId: string) =>
  (item.automaticRoleIds ?? []).some((id) => id === roleId) &&
  !(item.automaticPendingRoleIds ?? []).some((id) => id === roleId) &&
  !(item.history ?? []).some(
    ({ decision, roles }) => decision === ADOPT && roles.some((role) => role.roleId === roleId),
  );

const judgeFollow = (novinky: Novinky, capabilityKey: string, answer: Exchange): Judgement => {
  const release = novinky.catalogSnapshotId;
  const explained = decodeAnswer(ExplainAccessResponseSchema, answer);
  if (Option.isNone(explained)) {
    return { fields: { problem: problemOf(answer), release }, verdict: 'FAIL' };
  }
  const { authority, authorityMetadata, outcome } = explained.value;
  const roleIds = authority.flatMap((grant) => (grant.capabilityKey === capabilityKey ? [grant.roleId] : []));
  const items = novinky.items.filter(
    (item) => item.capabilityKey === capabilityKey && item.supersededByCatalogSnapshotId === undefined,
  );
  const followed = novinky.roles.find(
    (role) =>
      role.scope === TENANT &&
      role.provenance === TEMPLATE &&
      role.templateKey === FULL_ACCESS_TEMPLATE &&
      roleIds.some((id) => id === role.id) &&
      items.some((item) => followedAutomatically(item, role.id)),
  );
  const fields = {
    authorityMetadata,
    items: items.map(({ kind, status }) => `${kind}:${status}`).join(',') || 'none',
    outcome,
    release,
    role: followed?.name ?? null,
    roleRelease: followed?.catalogSnapshotId ?? null,
  };
  if (outcome !== ALLOWED) {
    return { fields, verdict: 'FAIL' };
  }
  // Roles withheld from the answer, or a key no release brought (it came with the tenant): nothing to judge.
  if (authorityMetadata === 'withheld' || items.length === 0) {
    return { fields, verdict: 'BLOCKED' };
  }
  return { fields, verdict: followed === undefined ? 'FAIL' : 'PASS' };
};

const fullAccessFollow = (input: ConfigurationAccessInput) =>
  Effect.gen(function* follow() {
    const read = yield* readNovinky(input.owner);
    if (Option.isNone(read.novinky)) {
      yield* record(
        check(ACCESS_PHASE, FOLLOW_STEP, 'BLOCKED', {
          expected: NOVINKY_EXPECTED,
          fields: { problem: problemOf(read.answer) },
          ...statusField(read.answer),
        }),
      );
      return;
    }
    const novinky = read.novinky.value;
    if (novinky.catalogSnapshotId === null) {
      yield* record(
        check(ACCESS_PHASE, FOLLOW_STEP, 'BLOCKED', {
          expected: NOVINKY_EXPECTED,
          fields: { release: null },
          ...statusField(read.answer),
        }),
      );
      return;
    }
    for (const capabilityKey of SPLIT_KEYS) {
      const answer = yield* shellPost(
        input.owner.browser,
        EXPLAIN,
        explainBody(capabilityKey, input.storefrontAppId, Option.none()),
      );
      const { fields, verdict } = judgeFollow(novinky, capabilityKey, answer);
      yield* record(
        check(ACCESS_PHASE, `${FOLLOW_STEP}: ${capabilityKey}`, verdict, {
          expected: FOLLOW_EXPECTED,
          fields,
          ...statusField(answer),
        }),
      );
    }
  });

/** demo-owner's explanation of one person for every split key; true only when each is DENIED by a published key. */
const salesAccess = (input: ConfigurationAccessInput, sales: StaffBrowser) =>
  Effect.gen(function* explainSales() {
    const fields: Record<string, string> = {};
    let verdict: ProofVerdict = 'PASS';
    let worstStatus: number | null = 200;
    for (const capabilityKey of SPLIT_KEYS) {
      const answer = yield* shellPost(
        input.owner.browser,
        EXPLAIN,
        explainBody(capabilityKey, input.storefrontAppId, Option.some(sales.account.principalId)),
      );
      const explained = decodeAnswer(ExplainAccessResponseSchema, answer);
      if (Option.isNone(explained)) {
        fields[capabilityKey] = `unknown (${problemOf(answer)})`;
        worstStatus = answer.status;
        verdict = 'FAIL';
        continue;
      }
      const { outcome, reasonCodes } = explained.value;
      fields[capabilityKey] = `${outcome} ${reasonCodes.join(',')}`;
      if (reasonCodes.some((code) => code === DECLARATION_MISSING)) {
        verdict = 'FAIL';
      } else if (outcome !== DENIED && verdict === 'PASS') {
        // demo-sales holds a Search configuration permission on DEV: its refusal cannot be shown with this account.
        verdict = 'BLOCKED';
      }
    }
    yield* record(
      check(ACCESS_PHASE, `Search configuration access of ${sales.account.email}`, verdict, {
        expected: ACCESS_EXPECTED,
        fields,
        ...httpStatusField(worstStatus),
      }),
    );
    return verdict === 'PASS';
  });

const refusal = (step: string, answer: WriteAnswer) =>
  record(
    check(PHASE, step, answer.status === FORBIDDEN && answer.code === PERMISSION_DENIED ? 'PASS' : 'FAIL', {
      expected: `HTTP ${String(FORBIDDEN)} ${PERMISSION_DENIED}`,
      fields: { code: answer.code },
      ...httpStatusField(answer.status),
    }),
  );

const draftHeadKept = (input: ConfigurationAccessInput, active: ActiveView) =>
  Effect.gen(function* draftHead() {
    const after = yield* Effect.option(input.configuration.current);
    const next = yield* Effect.option(input.configuration.revision(active.draftVersion + 1));
    if (Option.isNone(after) || Option.isNone(next)) {
      yield* record(check(PHASE, DRAFT_STEP, 'BLOCKED', { expected: DRAFT_EXPECTED }));
      return;
    }
    const kept = after.value.draftVersion === active.draftVersion && Option.isNone(next.value);
    yield* record(
      check(PHASE, DRAFT_STEP, kept ? 'PASS' : 'FAIL', {
        expected: DRAFT_EXPECTED,
        fields: { draftVersion: after.value.draftVersion, nextRevision: Option.isSome(next.value) },
      }),
    );
  });

const refusedWrites = (input: ConfigurationAccessInput) =>
  Effect.gen(function* refusedSales() {
    if (Option.isNone(input.sales)) {
      yield* record(
        check(ACCESS_PHASE, 'Search configuration access of demo-sales', 'BLOCKED', {
          expected: 'demo-sales signed in with a Shell composition',
        }),
      );
      return;
    }
    const { browser, writer } = input.sales.value;
    if (!(yield* salesAccess(input, browser))) {
      return;
    }
    const active = Option.getOrUndefined(yield* Effect.option(input.configuration.current));
    if (active === undefined || !('activationId' in active)) {
      yield* record(check(PHASE, DRAFT_STEP, 'BLOCKED', { expected: 'an active Storefront configuration' }));
      return;
    }
    const target = { kind: STOREFRONT, storefrontAppId: input.storefrontAppId } as const;
    const who = browser.account.email;
    // It names the version after the draft head: a save Search wrongly admitted is still refused as stale, unwritten.
    const saved = yield* writer.save({ expectedDraftVersion: active.draftVersion + 1, options: [], target });
    yield* refusal(`${who} is refused a Storefront configuration draft`, saved);
    const validated = yield* writer.validate({
      expectedGeneration: active.generation,
      revisionId: active.revisionId,
      target,
    });
    yield* refusal(`${who} is refused a Storefront configuration validation`, validated);
    yield* draftHeadKept(input, active);
  });

/** The check name for one access-blocked person: no Commerce Search gateway context. */
const noContextStep = (who: string) => `${who} gets no Commerce Search gateway context`;

const decodeGatewayRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(GatewayAuthenticationRequiredProblemSchema),
);

/** demo-norole's session is access_blocked: the Shell must issue it no Commerce Search gateway context at all. */
const noroleRefused = (input: ConfigurationAccessInput) =>
  Effect.gen(function* noroleContext() {
    if (Option.isNone(input.norole)) {
      yield* record(check(PHASE, noContextStep('demo-norole'), 'BLOCKED', { expected: NOROLE_EXPECTED }));
      return;
    }
    const { value: norole } = input.norole;
    // An expired session gets the same 401: only a session the Shell still reads as access_blocked proves it.
    const sessionAnswer = yield* shellGet(norole.browser, SESSION);
    const state = Option.match(decodeAnswer(CurrentSessionSchema, sessionAnswer), {
      onNone: () => 'undecodable',
      onSome: ({ state: current }) => current,
    });
    if (state !== ACCESS_BLOCKED) {
      yield* record(
        check(PHASE, noContextStep(norole.account.email), 'BLOCKED', {
          expected: NOROLE_EXPECTED,
          fields: { state },
          ...statusField(sessionAnswer),
        }),
      );
      return;
    }
    const answer = yield* shellPost(norole.browser, GATEWAY_CONTEXT, {
      audience: AUDIENCE,
      compositionRevision: input.ownerRevision,
    });
    const refused = answer.status === UNAUTHENTICATED && Option.isSome(decodeGatewayRefusal(answer.body));
    yield* record(
      check(PHASE, noContextStep(norole.account.email), refused ? 'PASS' : 'FAIL', {
        expected: `HTTP ${String(UNAUTHENTICATED)} GatewayAuthenticationRequiredProblem`,
        fields: { problem: problemOf(answer) },
        ...statusField(answer),
      }),
    );
  });

/** The Full access follow, demo-sales' refused writes and demo-norole's refused gateway context, in that order. */
export const runConfigurationAccess = (input: ConfigurationAccessInput) =>
  Effect.gen(function* configurationAccess() {
    yield* fullAccessFollow(input);
    yield* refusedWrites(input);
    yield* noroleRefused(input);
  });

interface ConfigurationAccessProofInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: DevProofConfig;
  readonly ownerRevision: Option.Option<string>;
  readonly runId: string;
  readonly signedIn: Partial<Record<ProofAccountKey, StaffBrowser>>;
}

/** The checks on the run's Storefront Client's storefront, with the accounts the sign-in phase signed in. */
export const runConfigurationAccessProof = (input: ConfigurationAccessProofInput) =>
  Effect.gen(function* configurationAccessProof() {
    const { norole, owner, sales } = input.signedIn;
    if (
      owner === undefined ||
      Option.isNone(input.actor) ||
      Option.isNone(input.ownerRevision) ||
      Option.isNone(input.config.storefrontClient)
    ) {
      yield* record(
        check(PHASE, 'Search configuration permissions', 'BLOCKED', {
          expected: 'demo-owner signed in and the Demo Storefront Client',
        }),
      );
      return;
    }
    const { storefrontAppId } = input.config.storefrontClient.value;
    let salesWriter = Option.none<SignedInWriter>();
    if (sales !== undefined && Option.isSome(sales.compositionRevision)) {
      const session = yield* sessionOf(sales, sales.compositionRevision.value);
      salesWriter = Option.some({ browser: sales, writer: liveStorefrontWriter(session, input.runId) });
    }
    yield* runConfigurationAccess({
      configuration: liveConfigurationOwner(input.actor.value, input.runId, storefrontAppId),
      norole: Option.fromUndefinedOr(norole),
      owner,
      ownerRevision: input.ownerRevision.value,
      sales: salesWriter,
      storefrontAppId,
    });
  });
