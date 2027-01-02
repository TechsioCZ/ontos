import { NodeCrypto } from '@effect/platform-node';
import { Context, Effect, Layer, Schema, Option, Predicate, Result, Stream } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ActionMandateDispatcher,
  makeOwnerActionApprovalsLive,
  OwnerActionApprovals,
} from '../../packages/core-runtime/src/access/approvals/owner-runtime.ts';
import { OwnerActionApprovalRequestSchema } from '../../packages/core-runtime/src/access/approvals/owner-api.ts';
import { AccessIntent } from '../../packages/core-runtime/src/access/decision/authority.ts';
import { DecisionCheck } from '../../packages/core-runtime/src/access/decision/engine.ts';
import { AccessPrincipalKindSource } from '../../packages/core-runtime/src/access/enforcement/actor.ts';
import { AccessDecisionLog } from '../../packages/core-runtime/src/access/enforcement/decision-log.ts';
import { LegalEntityCandidates } from '../../packages/core-runtime/src/access/enforcement/legal-entities.ts';
import { AccessDecisionLive } from '../../packages/core-runtime/src/access/enforcement/service.ts';
import {
  AccessScopeIdSchema,
  ModuleKeySchema,
  LegalEntityIdSchema,
} from '../../packages/core-runtime/src/access/ids.ts';
import {
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '../../packages/core-runtime/src/auth/system-principal-context-provenance.ts';
import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../packages/core-runtime/src/db/database-identities.ts';
import { ActiveApplicationCompositionService } from '../../packages/core-runtime/src/modules/active-application-composition.ts';
import { OperationalScopeResolver } from '../../packages/core-runtime/src/operations/context.ts';
import { principal } from '../../packages/core-runtime/tests/support/action-command-v2.ts';
import {
  makeTestOperationOwner,
  openActionRuntimeOptions,
} from '../../packages/core-runtime/tests/support/action-runtime-options.ts';
import { makeTestDatabase } from '../../packages/core-runtime/tests/support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../../packages/core-runtime/tests/support/database-identities.ts';

import { SecureRandom } from 'effect/crypto';
import { TestClock } from 'effect/testing';
import { SqlError, ConnectionError } from 'effect/sql/SqlError';
import { AccessDecisionGate } from '../../packages/core-runtime/src/access/enforcement/contract.ts';
import { allowOwnerAuthorizationOverlay } from '../../packages/core-runtime/src/access/enforcement/owner-overlay.ts';
import { makeAccessAuthorityCurrentness } from '../../packages/core-runtime/src/access/enforcement/currentness.ts';
import { bindAccessGate } from '../../packages/core-runtime/src/operations/access-gate.ts';
import { makeActionTestAccessFences } from '../../packages/core-runtime/src/testing/action-access-fences.ts';
import { makeActionRepository } from '../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../packages/core-runtime/src/actions/runtime.ts';
import { ActionProposalAcceptedSchema } from '../../packages/core-runtime/src/actions/proposal-accepted.ts';
import { OpenDatabaseTransaction } from '../../packages/core-runtime/src/db/transaction-io-guard.ts';
import { projectPublishedCatalog } from '../../packages/core-runtime/src/access/changes/publication.ts';
import {
  resolveActionCommandV2,
  decodeActionCommandV2,
} from '../../packages/core-runtime/src/access/approvals/action-command-v2.ts';
import {
  ImageObjectStorage,
  ObjectStorage,
  ObjectStorageObjectExists,
  ObjectStorageTimeout,
  ObjectStorageObjectMissing,
  unconfiguredObjectStorage,
} from '../../packages/core-runtime/src/media/object-storage.ts';
import { MediaRestoreHold, makeMediaRestoreHold } from '../../packages/core-runtime/src/media/restore-hold.ts';
import {
  at,
  cell,
  makeAuthority,
  makeCheck,
  scopeId,
  otherPerson,
} from '../../packages/core-runtime/tests/unit/access-decision-support.ts';
import type { AuthoritySpec } from '../../packages/core-runtime/tests/unit/access-decision-support.ts';
import { assignCatalogMediaAction } from '../../verticals/catalog/src/actions/assign-catalog-media.action.ts';
import { deriveMediaRenditionKey } from '../../packages/core-runtime/src/media/storage-key.ts';
import { decodeActionPayload } from '../../packages/core-runtime/src/actions/definition.ts';

const scope = { ...principal, correlationId: 'proposal-reference' };
const proposalInvocationId = '00000000-0000-4000-8000-000000000022';
const assetId = '00000000-0000-4000-8000-000000000023';
const product = '00000000-0000-4000-8000-000000000024';
const upload = {
  filename: 'proposal.jpg',
  full: { contentBase64: '/9j/AQ==', height: 25, width: 20 },
  thumbnail: { contentBase64: '/9j/Ag==' },
};
const catalogPayload = {
  assignmentId: '00000000-0000-4000-8000-000000000025',
  evidenceRefs: ['document-review:1'],
  expectedSetRevision: 0,
  order: 1,
  purpose: 'PHOTO',
  reason: 'Synthetic registration proof',
  resourceKind: 'MEDIA',
  resourceRef: {
    moduleId: 'core.media',
    resourceId: assetId,
    resourceType: 'core.media.asset',
    tenantId: scope.tenantId,
  },
  subjectRef: {
    moduleId: 'commerce.catalog',
    resourceId: product,
    resourceType: 'commerce.catalog.product',
    tenantId: scope.tenantId,
  },
};
const provider = 'r2-image:0123456789abcdef';
const full = {
  byteSize: 4,
  height: 25,
  mimeType: 'image/jpeg',
  sha256: '2501302c0464719ae433103d7f70c01350d8dceee909f52197fe284905e20a96',
  width: 20,
} as const;
const thumbnail = {
  byteSize: 4,
  mimeType: 'image/jpeg',
  sha256: 'e5e81de05171c7a1cfcaf20763c22c006f68dd669ffc31ea1c903b9475af7665',
} as const;
const now = at('2026-11-07T10:00:00Z');
const ownerKey = 'commerce.catalog';
const executionId = '00000000-0000-4000-8000-000000000033';
const companyScope = AccessScopeIdSchema.make('00000000-0000-4000-8000-000000000101');
const registration = assignCatalogMediaAction;
const payload = { ...catalogPayload, upload };
const approver = { ...principal, principalId: otherPerson };
const json = Schema.fromJsonString(Schema.Json);
const text = Schema.decodeUnknownSync(Schema.String);
const Cell = Schema.Union([Schema.Json, Schema.Date, Schema.BigInt]);
const readCell = Schema.decodeUnknownSync(Cell);
type Row = Record<string, typeof Cell.Type>;
const rawImage = /contentBase64|\/9j\/AQ==|\/9j\/Ag==/u;
const join = 'inner join';
const revokeAfterRead = 'revoke-after-read';
const abortReader = 'abort-reader';
const lostExecution = 'execute-ack';
const FaultSchema = Schema.Literals([
  'park',
  'owner',
  'put',
  'get',
  'park-ack',
  lostExecution,
  revokeAfterRead,
  'revoke',
  'reserve',
  'conflict',
]);
type Fault = typeof FaultSchema.Type;
const timeout = () => new ObjectStorageTimeout({ code: 'object_storage_timeout', reason: 'No acknowledgement' });
// Only the driver is scripted: preserve Drizzle parameter order, JSON serialization and
// transaction boundaries. Rehydrate commands and witnesses from the INSERTs, never the request.
const inserted = (sql: string, params: readonly unknown[]) => {
  const [, fields, data] = sql.split('(');
  const [columns] = text(fields).split(')');
  const [values] = text(data).split(')');
  const args = text(values).split(', ');
  return Object.fromEntries(
    text(columns)
      .replaceAll('"', '')
      .split(', ')
      .map((name, i) => {
        const token = args[i];
        const value = token === 'default' ? null : params[Number(token?.slice(1)) - 1];
        return [
          name,
          name.endsWith('_json') && Predicate.isString(value) ? Schema.decodeSync(json)(value) : readCell(value),
        ] as const;
      }),
  );
};
// The one-statement repository binds each INSERT ... SELECT value under its column name.
// Read the actual bindings: the lookup parameters precede the insert, and are not its values.
const selectedInvocation = (sql: string, params: readonly unknown[]) => {
  const { columns, values } =
    /insert into "core"\."action_invocations" \((?<columns>[^)]*)\) select (?<values>.*?) from \(select 1\)/u.exec(sql)
      ?.groups ?? {};
  const fields = text(columns).replaceAll('"', '').split(', ');
  return Object.fromEntries(
    text(values)
      .split(', ')
      .map((expression, index) => {
        const { column, position } =
          /^\$(?<position>\d+)::(?:text|uuid|jsonb) as "(?<column>\w+)"$/u.exec(expression)?.groups ?? {};
        expect(column).toBe(fields[index]);
        return [text(column), readCell(params[Number(position) - 1])] as const;
      }),
  );
};
const project = (sql: string, row: Row) => [
  Object.fromEntries(
    text(sql.split(' from ')[0])
      .slice(7)
      .replaceAll('"', '')
      .split(', ')
      .map((name) => [name, row[name.replace('::text', '')] ?? null]),
  ),
];
// Native Catalog Action, dispatch, inspection and approval services. Synthetic object storage,
// authority cells/checks and PostgreSQL rows; no evidence of deployed grants, triggers or RLS.
const fixture = Effect.fn('Test.imageExecution')(function* fixture(sealed: boolean) {
  yield* TestClock.setTime(now.getTime());
  const owner = makeTestOperationOwner({ actions: [registration], moduleId: ownerKey });
  const { revision } = owner.composition;
  const command = yield* resolveActionCommandV2({
    payload: yield* decodeActionPayload(registration.descriptor.payloadSchema, payload),
    registration,
    scope,
  });
  const capability = command.declaration.key;
  const catalog = Result.getOrThrow(
    projectPublishedCatalog([{ declaration: command.declaration, moduleId: ownerKey, published: true }]),
  );
  const spec: AuthoritySpec = {
    cells: [
      cell({ capability, mode: 'propose' }),
      cell({
        assignment: 17,
        capability,
        grant: 18,
        holder: { _tag: 'Principal', principalId: otherPerson },
        mode: 'approve',
      }),
    ],
    resolvedScopeId: scopeId,
  };
  const authority = makeAuthority(spec).port;
  const ports = {
    candidates: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) },
    check: makeCheck({ authority: spec }).port,
    decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
    intent: { authorityFor: () => authority, joined: () => ({ authorityFor: () => authority }) },
    principalKinds: { readKind: () => Effect.succeed(Option.some('human' as const)) },
  };
  const fences = yield* makeActionTestAccessFences([
    { revision: 3, scopeId, state: 'Ready', tenantId: scope.tenantId },
    {
      legalEntityId: LegalEntityIdSchema.make(scope.legalEntityId ?? ''),
      revision: 5,
      scopeId: companyScope,
      state: 'Ready',
      tenantId: scope.tenantId,
    },
  ]);
  const log: string[] = [];
  const reads: string[] = [];
  const objects = new Map<string, Uint8Array>();
  const parts = (['full', 'thumbnail'] as const).map((rendition) => {
    const key = deriveMediaRenditionKey({ mediaAssetId: assetId, rendition, tenantId: scope.tenantId });
    const part = rendition === 'full' ? full : thumbnail;
    if (sealed) {
      objects.set(key, Uint8Array.of(255, 216, 255, rendition === 'full' ? 1 : 2));
    }
    return {
      byteSize: part.byteSize,
      contentSha256: part.sha256,
      height: rendition === 'full' ? full.height : null,
      mimeType: part.mimeType,
      object: true,
      rendition,
      storageKey: key,
      width: rendition === 'full' ? full.width : null,
    };
  });
  let fault: Fault | null = null;
  const failOnce = (point: Fault) => {
    if (fault !== point) {
      return false;
    }
    fault = null;
    return true;
  };
  const storage: typeof ObjectStorage.Service = {
    ...unconfiguredObjectStorage,
    conditionalCreate: true,
    get: (key) =>
      Effect.gen(function* read() {
        expect(Option.isNone(yield* OpenDatabaseTransaction)).toBe(true);
        const bytes = objects.get(key);
        if (bytes === undefined) {
          return yield* new ObjectStorageObjectMissing({ code: 'object_storage_object_missing', reason: 'Missing' });
        }
        log.push('get');
        reads.push(key);
        if (failOnce(revokeAfterRead)) {
          fault = 'revoke';
        }
        if (failOnce('get')) {
          return yield* timeout();
        }
        return { body: Stream.make(bytes), stat: { byteSize: bytes.byteLength } };
      }),
    providerId: provider,
    put: ({ body, key }) =>
      Effect.gen(function* put() {
        expect(Option.isNone(yield* OpenDatabaseTransaction)).toBe(true);
        if (objects.has(key)) {
          log.push('exists');
          return yield* new ObjectStorageObjectExists({
            code: 'object_storage_object_exists',
            reason: 'Already created',
          });
        }
        log.push('put');
        const bytes = Uint8Array.from((yield* Stream.runCollect(body)).flatMap((chunk) => [...chunk]));
        objects.set(key, bytes);
        if (failOnce('put')) {
          return yield* timeout();
        }
        return { byteSize: bytes.byteLength };
      }),
    stat: (key) =>
      Effect.suspend(() => {
        const bytes = objects.get(key);
        return bytes === undefined
          ? Effect.fail(new ObjectStorageObjectMissing({ code: 'object_storage_object_missing', reason: 'Missing' }))
          : Effect.succeed({ byteSize: bytes.byteLength });
      }),
  };
  const role = {
    legal_entity_id: scope.legalEntityId ?? '',
    operation_at: now,
    role: 'ontos_runtime',
    tenant_id: scope.tenantId,
  };
  let proposal: Row = {};
  let frozen: Row = {};
  let mandate: Row = {};
  let stage: Row = {};
  const recordings: string[] = [];
  let invocations = new Map<string, { readonly identity: readonly string[]; readonly row: Row }>();
  let claim: Row = {};
  let linked = false;
  const state = () => ({ claim, frozen, invocations, linked, mandate, proposal, stage });
  let previous = state();
  let txStart = 0;

  const lookup = (identity: readonly unknown[]) => {
    const existing = [...invocations.values()].find((entry) =>
      entry.identity.every((field, i) => field === identity[i]),
    );
    if (existing === undefined) {
      return [];
    }
    recordings.push('found');
    return [existing.row];
  };
  const invocationIdentity = (input: Row) => [
    text(input['tenant_id']),
    text(input['action_key']),
    text(input['principal_id']),
    text(input['idempotency_key']),
  ];
  const record = (input: Row) => {
    const identity = invocationIdentity(input);
    const id = input['principal_id'] === otherPerson ? executionId : proposalInvocationId;
    expect(input['status']).toBe('received');
    const row = {
      action_invocation_id: id,
      completed_at: null,
      request_hash: text(input['request_hash']),
      status: 'received',
      target_module_key: input['target_module_key'] ?? null,
      target_resource_id: input['target_resource_id'] ?? null,
      target_resource_type: input['target_resource_type'] ?? null,
    };
    expect(invocations.has(id)).toBe(false);
    invocations.set(id, { identity, row });
    // A competing commit is visible only to the next statement. ON CONFLICT returned no row.
    if (failOnce('conflict')) {
      recordings.push('conflict');
      return [];
    }
    recordings.push('created');
    return [row];
  };
  const recordingRows = (sql: string, params: readonly unknown[]) => {
    if (sql.startsWith('with "existing" as (select') && sql.includes('insert into "core"."action_invocations"')) {
      const input = selectedInvocation(sql, params);
      expect(params.slice(0, 4)).toEqual(invocationIdentity(input));
      expect(sql).toContain('where not exists (select 1 from "existing") on conflict do nothing');
      const existing = lookup(params);
      return existing.length === 0 ? record(input) : existing;
    }
    if (sql.startsWith('insert into "core"."action_invocations"')) {
      return record(inserted(sql, params));
    }
    return null;
  };
  const invocationRows = (sql: string, params: readonly unknown[]) => {
    const recorded = recordingRows(sql, params);
    if (recorded !== null) {
      return recorded;
    }
    if (sql.startsWith('update "core"."action_invocations"')) {
      const id = params.includes(executionId) ? executionId : proposalInvocationId;
      const row = Option.getOrThrow(Option.fromNullishOr(invocations.get(id)?.row));
      const status = params.find((p) => ['running', 'rejected', 'proposed', 'succeeded'].includes(String(p)));
      Object.assign(row, { completed_at: status === 'running' ? null : now, status });
      log.push(String(status));
      return status === 'running' ? [row] : [{ id }];
    }
    if (sql.includes('from "core"."action_invocations"')) {
      const id = params.includes(executionId) || params.includes(otherPerson) ? executionId : proposalInvocationId;
      if (sql.includes('"idempotency_key" =') && !sql.includes(join) && !sql.includes('"request_hash" =')) {
        return lookup(params);
      }
      const row = invocations.get(id)?.row;
      if (row === undefined) {
        return [];
      }
      if (sql.includes('"request_hash" =')) {
        expect(params).toContain(row['request_hash']);
        expect(params).toContain(row['status']);
        if (sql.includes('not exists')) {
          expect(proposal['proposal_id']).toBeUndefined();
        } else {
          expect(params).toContain(mandate['mandate_id']);
          expect(params).toContain(proposal['command_digest']);
        }
        return [{ id }];
      }
      if (sql.includes(join)) {
        if (sql.includes('access_frozen_commands')) {
          return row['status'] === 'proposed'
            ? [
                [
                  capability,
                  proposal['command_digest'],
                  now,
                  proposal['expires_at'],
                  proposal['proposal_id'],
                  scopeId,
                  row['status'],
                  null,
                ],
              ]
            : [];
        }
        return [{ id, status: row['status'] }];
      }
      return [row];
    }

    return null;
  };
  const approvalRows = (sql: string, params: readonly unknown[]) => {
    if (sql.startsWith('insert into "core"."access_proposals"')) {
      proposal = inserted(sql, params);
      return [{ id: proposal['proposal_id'] }];
    }
    if (sql.startsWith('insert into "core"."access_frozen_commands"')) {
      frozen = inserted(sql, params);
      frozen['created_at'] = now;
      log.push('freeze');
      return [];
    }
    if (sql.includes('from "core"."access_frozen_commands"')) {
      return project(sql, frozen);
    }
    if (sql.startsWith('insert into "core"."access_mandates"')) {
      mandate = inserted(sql, params);
      return [];
    }
    if (sql.includes('from "core"."access_mandate_grants"')) {
      return [];
    }
    if (sql.includes('from "core"."access_mandates"')) {
      if (!Predicate.isString(mandate['mandate_id'])) {
        return [];
      }
      if (!sql.includes(join)) {
        return project(sql, mandate);
      }
      return [
        {
          approvalExpiresAt: mandate['approval_expires_at'],
          approverId: otherPerson,
          commandDigest: mandate['command_digest'],
          legalEntityId: null,
          proposalDigest: proposal['command_digest'],
          proposalExpiresAt: proposal['expires_at'],
          proposalId: proposal['proposal_id'],
          scopeId: proposal['scope_id'],
          status: proposal['status'],
          target: null,
        },
      ];
    }
    if (sql.startsWith('update "core"."access_proposals"')) {
      proposal['status'] = params.includes('executed') ? 'executed' : 'approved';
      if (proposal['status'] === 'executed') {
        proposal['execution_operation_id'] = executionId;
      }
      log.push(proposal['status']);
      return [{ id: proposal['proposal_id'] }];
    }
    if (sql.includes('from "core"."access_proposals"')) {
      if (sql.includes('access_mandates')) {
        return [
          {
            approverId: otherPerson,
            digest: proposal['command_digest'],
            proposalId: proposal['proposal_id'],
            scopeId: proposal['scope_id'],
            status: proposal['status'],
            target: null,
          },
        ];
      }
      if (sql.includes(join)) {
        return [{ execution: proposal['execution_operation_id'], status: proposal['status'] }];
      }
      return project(sql, proposal);
    }

    return null;
  };
  const assetRows = (sql: string, params: readonly unknown[]) => {
    if (sql.startsWith('insert into "core"."media_assets"')) {
      if (failOnce('reserve')) {
        return [];
      }
      stage = inserted(sql, params);
      return [{ id: assetId }];
    }
    if (sql.includes('from "core"."media_assets"')) {
      if (sql.includes('no key update')) {
        return [
          [
            full.sha256,
            null,
            stage['image_stage_owner'],
            provider,
            thumbnail.sha256,
            scope.legalEntityId,
            sealed ? 'ready' : 'uploaded',
            sealed ? now : null,
          ],
        ];
      }
      return sealed || stage['media_asset_id'] === assetId ? [{ sealedAt: sealed ? now : null, valid: true }] : [];
    }
    if (sql.includes('from "core"."media_asset_renditions"')) {
      return sql.includes('for share')
        ? parts
        : parts.map(({ byteSize, contentSha256, mimeType, rendition }) => ({
            byteSize,
            contentSha256,
            mimeType,
            rendition,
          }));
    }

    return null;
  };
  const claimRows = (sql: string, params: readonly unknown[]) => {
    if (sql.includes('from "core"."media_proposal_images"')) {
      expect(sql).toContain('for update');
      return Predicate.isString(claim['writer_id'])
        ? [{ hash: claim['settled_writer_hash'] ?? null, id: claim['writer_id'] }]
        : [];
    }
    if (sql.startsWith('insert into "core"."media_proposal_images"')) {
      log.push('writer');
      claim = inserted(sql, params);
      return [];
    }
    if (sql.startsWith('update "core"."media_proposal_images"')) {
      expect(params).toContain(claim['binding_hash']);
      if (sql.includes('set "protection_hash"')) {
        if (failOnce('park')) {
          return [];
        }
        expect(params).toContain(claim['writer_id']);
        claim['proposal_id'] = text(proposal['proposal_id']);
        expect(params[0]).toMatch(/^[a-f0-9]{64}$/u);
        log.push('protect');
      } else if (sql.includes('set "execution_invocation_id"')) {
        if (sql.includes('"released_at" =')) {
          expect(params).toContain(executionId);
          expect(params).toContain(claim['reader_id']);
          log.push(sql.includes('clock_timestamp()') ? 'adopt' : abortReader);
          claim['reader_id'] = null;
        } else {
          log.push('reader');
          claim['reader_id'] = text(params[1]);
        }
      } else if (sql.includes('clock_timestamp()')) {
        expect(params).toContain(claim['writer_id']);
        claim['settled_writer_hash'] = text(params[0]);
        log.push('abort-writer');
      } else {
        expect(params).toContain(claim['writer_id']);
        expect(params).toContain(claim['settled_writer_hash']);
        expect(params[1]).not.toBe(claim['writer_id']);
        claim['writer_id'] = text(params[1]);
        claim['settled_writer_hash'] = null;
        log.push('writer');
      }
      return [{ id: assetId }];
    }

    return null;
  };
  const ownerRows = (sql: string, params: readonly unknown[]) => {
    if (sql.startsWith('update "core"."media_assets"')) {
      return [{ id: assetId }];
    }
    if (sql.includes('from "core"."media_links"')) {
      return [];
    }
    if (sql.startsWith('insert into "core"."media_links"')) {
      log.push('link');
      linked = true;
      expect(params).toEqual(expect.arrayContaining([executionId, assetId, product]));
      return [];
    }
    if (sql.startsWith('insert into "core"."media_asset_renditions"')) {
      return [];
    }
    if (
      sql.startsWith('insert into "core"."audit_events"') ||
      sql.startsWith('insert into "core"."data_access_events"')
    ) {
      return [];
    }
    if (sql.includes('from "catalog"."products"')) {
      return [{ product }];
    }
    if (sql.includes('from "catalog"."catalog_media_')) {
      return [];
    }
    if (sql.startsWith('insert into "catalog"."catalog_media_')) {
      if (!sql.includes(' returning ')) {
        return [];
      }
      const row = inserted(sql, params);
      if (sql.includes('assignment_sets')) {
        row['assignment_set_id'] = '00000000-0000-4000-8000-000000000060';
      }
      return project(`select ${sql.split(' returning ')[1]}`, row);
    }
    if (sql.startsWith('insert into "catalog"."catalog_result_snapshots"')) {
      if (failOnce('owner')) {
        return [];
      }
      const row = inserted(sql, params);
      return [
        {
          ...row,
          encoded_result: Schema.decodeSync(json)(text(row['encoded_result'])),
          recorded_at: now,
        },
      ];
    }

    return null;
  };
  const transaction = (sql: string) =>
    Effect.gen(function* handleTransaction() {
      if (sql === 'begin') {
        previous = structuredClone(state());
        txStart = log.length;
        return [];
      }
      if (sql === 'rollback') {
        ({ claim, frozen, invocations, linked, mandate, proposal, stage } = previous);
        log.push(sql);
        return [];
      }
      const changes = log.slice(txStart);
      if (changes.length > 0) {
        log.push(sql);
      }
      if (
        (changes.includes('proposed') && failOnce('park-ack')) ||
        (changes.includes('succeeded') && failOnce(lostExecution))
      ) {
        log.push('ack-lost');
        return yield* new SqlError({
          reason: new ConnectionError({ cause: new Error('Lost commit acknowledgement') }),
        });
      }
      return [];
    });
  const executor = yield* makeTestDatabase((statement, params) =>
    Effect.gen(function* answer() {
      const sql = statement.trim().toLowerCase().replaceAll(/\s+/gu, ' ');

      expect(statement).not.toMatch(rawImage);
      for (const param of params) {
        expect(param).not.toBeInstanceOf(Uint8Array);
        if (Predicate.isString(param)) {
          expect(param).not.toMatch(rawImage);
        } else if (Predicate.isObject(param)) {
          expect(JSON.stringify(param)).not.toMatch(rawImage);
        }
      }
      if (sql === 'begin' || sql === 'rollback' || sql === 'commit') {
        return yield* transaction(sql);
      }
      if (sql.includes('pg_advisory_xact_lock_shared')) {
        return [{ isolation: 'read committed', role: 'ontos_runtime' }];
      }
      if (sql.includes('set_config') || sql.includes('current_setting') || sql.includes('transaction_timestamp()')) {
        return [role];
      }
      if (sql.includes('application_composition_authority')) {
        return [{ phase: 'active', revision, subscriptionsJson: null, unexpired: !failOnce('revoke') }];
      }
      const fence = fences.read({
        params,
        scope: { legalEntityId: role.legal_entity_id, tenantId: scope.tenantId },
        sql,
      });
      if (Option.isSome(fence)) {
        return yield* fence.value;
      }
      if (sql.includes('from "core"."access_catalog_snapshots"')) {
        return [[assetId, 'a'.repeat(64), now, []]];
      }
      if (sql.includes('from "core"."access_catalog_entries"')) {
        return catalog.entries.map((entry) => [entry.key, entry, null]);
      }
      const rows =
        invocationRows(sql, params) ??
        approvalRows(sql, params) ??
        assetRows(sql, params) ??
        claimRows(sql, params) ??
        ownerRows(sql, params);
      if (rows !== null) {
        return rows;
      }
      return yield* Effect.die(`Unexpected SQL: ${sql}`);
    }),
  );
  const resolver = OperationalScopeResolver.of({
    resolve: ({ correlationId, principal: actor }) =>
      Effect.succeed(preserveSystemPrincipalContextTrust(actor, { ...actor, correlationId })),
  });
  const gate = AccessDecisionLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(AccessIntent, ports.intent),
        Layer.succeed(DecisionCheck, ports.check),
        Layer.succeed(AccessPrincipalKindSource, ports.principalKinds),
        Layer.succeed(AccessDecisionLog, ports.decisionLog),
        Layer.succeed(LegalEntityCandidates, ports.candidates),
      ),
    ),
  );
  const layer = makeOwnerActionApprovalsLive(owner.expectedDeployment, owner.ownerRegistration).pipe(
    Layer.provideMerge(gate),
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.succeed(CoreDatabase, { executor }),
        Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
        Layer.succeed(ActiveApplicationCompositionService, owner.applicationComposition),
        Layer.succeed(OperationalScopeResolver, resolver),
      ),
    ),
  );
  const context = yield* Layer.build(layer);
  const approvals = Context.get(context, OwnerActionApprovals);
  const accessDecision = bindAccessGate(Context.get(context, AccessDecisionGate), {
    ...ports,
    currentness: makeAccessAuthorityCurrentness({ enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT, executor }),
  });
  const runtime = makeActionRuntime(
    { executor },
    makeActionRepository(yield* SecureRandom.SecureRandom),
    { checkActionPermission: () => Effect.die('Unexpected legacy permission') },
    resolver,
    {
      ...openActionRuntimeOptions,
      ...owner,
      accessDecision,
      mandateDispatch: Context.get(context, ActionMandateDispatcher),
      ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
    },
  );
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(ImageObjectStorage, storage),
      Effect.provideService(ObjectStorage, storage),
      Effect.provideService(MediaRestoreHold, makeMediaRestoreHold()),
    );
  const propose = (reason = payload.reason) =>
    provide(
      runtime.runAction({
        payload: { ...payload, reason },
        principal,
        registration,
        successContract: 'result-or-proposal',
        transport: { correlationId: scope.correlationId, idempotencyKey: scope.correlationId, intent: 'propose' },
      }),
    );
  const approve = Effect.gen(function* approve() {
    const request = yield* Schema.decodeUnknownEffect(OwnerActionApprovalRequestSchema)({
      compositionRevision: revision,
      expectedCommandDigest: proposal['command_digest'],
      expectedOwner: { deployment: owner.expectedDeployment, moduleKey: ModuleKeySchema.make(ownerKey) },
      expectedStatus: 'pending',
      proposalId: proposal['proposal_id'],
      scopeId: proposal['scope_id'],
    });
    const input = () => ({
      principal: trustVerifiedGatewayPrincipalContext(approver, revision),
      request,
      requestHeaders: { 'x-correlation-id': 'image-approval' },
    });
    expect((yield* approvals.inspect(input())).canApprove).toBe(true);
    expect((yield* approvals.approve(input())).status).toBe('approved');
  });
  const execute = () =>
    provide(
      runtime.runAction({
        payload: null,
        principal: approver,
        registration,
        transport: { correlationId: 'execute-image', mandateId: text(mandate['mandate_id']) },
      }),
    );
  const direct = (body: Schema.Json) =>
    provide(
      runtime.runAction({
        payload: body,
        principal,
        registration,
        transport: { correlationId: 'direct', idempotencyKey: 'direct' },
      }),
    );
  return {
    approve,
    direct,
    execute,
    fail: (point: Fault) => {
      fault = point;
    },
    log,
    propose,
    reads,
    recordings,
    state,
  };
});
it.layer(NodeCrypto.layer)('Stored proposal image', (suite) => {
  for (const sealed of [false, true]) {
    const mode = sealed ? 'sealed reuse' : 'new upload';
    suite.effect(`${mode}: parks reference only, inspects, approves and adopts with no re-upload`, () =>
      Effect.gen(function* test() {
        const f = yield* fixture(sealed);
        const result = yield* f.propose();
        expect(Schema.is(ActionProposalAcceptedSchema)(result)).toBe(true);
        expect(f.log).toEqual([
          'writer',
          'commit',
          ...(sealed ? ['get', 'get'] : ['put', 'get', 'put', 'get']),
          'freeze',
          'protect',
          'proposed',
          'commit',
        ]);
        const frozen = yield* Schema.decodeUnknownEffect(Schema.Struct({ payload: Schema.Json }))(
          f.state().frozen['command_json'],
        );
        const command = yield* decodeActionCommandV2(frozen.payload);
        expect(command.payload).toMatchObject({
          ...catalogPayload,
          upload: {
            binding: { full, mediaAssetId: assetId, proposalInvocationId, provider, thumbnail },
            format: 'core.image-proposal/1',
          },
        });
        expect((yield* Effect.flip(f.direct(command.payload))).code).toBe('action_payload_invalid');
        yield* f.approve;
        expect(f.log.slice(-2)).toEqual(['approved', 'commit']);
        const atExecution = f.log.length;
        expect(yield* f.execute()).toEqual({ assignmentId: catalogPayload.assignmentId, setRevision: 1 });
        expect(f.log.slice(atExecution)).toEqual([
          'reader',
          'commit',
          'get',
          'get',
          'executed',
          'running',
          'adopt',
          'link',
          'succeeded',
          'commit',
        ]);
      }),
    );
    suite.effect(`${mode}: rolled-back park closes that writer and retries the same invocation`, () =>
      Effect.gen(function* retry() {
        const f = yield* fixture(sealed);
        for (const attempt of [1, 2]) {
          f.fail('park');
          yield* Effect.flip(f.propose());
          expect(f.state().frozen).toEqual({});
          expect(f.log.slice(-3)).toEqual(['rollback', 'abort-writer', 'commit']);
          expect(f.log.filter((item) => item === 'get')).toHaveLength(2 * attempt);
        }
        expect(Schema.is(ActionProposalAcceptedSchema)(yield* f.propose())).toBe(true);
        const keys = (['full', 'thumbnail'] as const).map((rendition) =>
          deriveMediaRenditionKey({ mediaAssetId: assetId, rendition, tenantId: scope.tenantId }),
        );
        expect(f.reads).toEqual([...keys, ...keys, ...keys]);
        expect(f.log).not.toContain('exists');
        expect(f.log.filter((item) => item === 'put')).toHaveLength(sealed ? 0 : 2);
        expect(f.log.filter((item) => item === 'writer')).toHaveLength(3);
      }),
    );
  }
  suite.effect('a concurrent same-key insert requires a new lookup; a different request cannot reuse the receipt', () =>
    Effect.gen(function* conflict() {
      const f = yield* fixture(false);
      f.fail('conflict');
      const parked = yield* f.propose();
      expect(Schema.is(ActionProposalAcceptedSchema)(parked)).toBe(true);
      expect(f.recordings).toEqual(['conflict', 'found']);
      expect(yield* f.propose()).toEqual(parked);
      expect((yield* Effect.flip(f.propose('Different request'))).code).toBe('action_request_hash_conflict');
      expect(f.recordings).toEqual(['conflict', 'found', 'found', 'found']);
      expect(f.state().invocations.size).toBe(1);
      expect(f.log.filter((item) => item === 'writer')).toHaveLength(1);
      expect(f.log.filter((item) => item === 'put')).toHaveLength(2);
    }),
  );
  suite.effect('a refused reservation writes no bytes; a lost PUT acknowledgement is never a settled abort', () =>
    Effect.gen(function* uncertainPut() {
      const f = yield* fixture(false);
      f.fail('reserve');
      yield* Effect.flip(f.propose());
      expect(f.log).not.toContain('put');
      f.fail('put');
      yield* Effect.flip(f.propose());
      expect(f.log.at(-1)).toBe('put');
      expect(f.state().claim['settled_writer_hash']).toBeNull();
      yield* Effect.flip(f.propose());
      expect(f.log.filter((item) => item === 'put')).toHaveLength(1);
      expect(f.log).not.toContain('exists');
      expect(f.state().frozen).toEqual({});
    }),
  );
  suite.effect('no read before current composition; a failed GET holds the reader', () =>
    Effect.gen(function* uncertainGet() {
      const f = yield* fixture(false);
      yield* f.propose();
      yield* f.approve;
      f.fail('revoke');
      yield* Effect.flip(f.execute());
      expect(f.log).not.toContain('reader');
      f.fail('get');
      yield* Effect.flip(f.execute());
      expect(f.log.slice(-3)).toEqual(['reader', 'commit', 'get']);
      expect(f.state().claim['reader_id']).toEqual(expect.any(String));
    }),
  );
  suite.effect('composition is checked again after readback and before the owner can link', () =>
    Effect.gen(function* revokeDuringRead() {
      const f = yield* fixture(false);
      yield* f.propose();
      yield* f.approve;
      f.fail(revokeAfterRead);
      yield* Effect.flip(f.execute());
      expect(f.log.filter((item) => item === 'get')).toHaveLength(4);
      expect(f.log.slice(-2)).toEqual([abortReader, 'commit']);
      expect(f.state().proposal['status']).toBe('approved');
      expect(f.state().linked).toBe(false);
    }),
  );
  suite.effect('a confirmed owner failure rolls back execution, adoption and link, then closes only that reader', () =>
    Effect.gen(function* retryExecution() {
      const f = yield* fixture(false);
      yield* f.propose();
      yield* f.approve;
      f.fail('owner');
      yield* Effect.flip(f.execute());
      expect(f.log.slice(-4)).toEqual(['link', 'rollback', abortReader, 'commit']);
      expect(f.state().proposal['status']).toBe('approved');
      expect(f.state().linked).toBe(false);
      yield* f.execute();
      expect(f.state().linked).toBe(true);
      expect(f.log.filter((item) => item === 'put')).toHaveLength(2);
    }),
  );
  suite.effect('lost commit acknowledgements never close a writer or reader or rerun the owner', () =>
    Effect.gen(function* lostAck() {
      const f = yield* fixture(false);
      f.fail('park-ack');
      expect((yield* Effect.flip(f.propose())).code).toBe('action_commit_indeterminate');
      expect(f.log.at(-1)).toBe('ack-lost');
      expect(Schema.is(ActionProposalAcceptedSchema)(yield* f.propose())).toBe(true);
      yield* f.approve;
      f.fail(lostExecution);
      expect((yield* Effect.flip(f.execute())).code).toBe('action_commit_indeterminate');
      expect(f.log.at(-1)).toBe('ack-lost');
      expect((yield* Effect.flip(f.execute())).code).toBe('action_already_committed');
      expect(f.log.filter((item) => item === 'link')).toHaveLength(1);
      expect(f.log.filter((item) => item === 'get')).toHaveLength(4);
    }),
  );
});
