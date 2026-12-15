import { Effect, FileSystem, Option, Schema } from 'effect';

import type { Task } from '../../verticals/work-tasks/shared/apis/records.ts';

export const witnesses = ['owner', 'sales', 'warehouse', 'finance'] as const;
type Witness = (typeof witnesses)[number];
interface Decision {
  readonly email: string;
  readonly key: Witness;
  readonly legalEntityId: string;
  readonly outcome: string;
  readonly reasonCodes: readonly string[];
}

const observedVisibility = (legalEntityId: string, decisions: readonly Decision[]) => {
  if (decisions.length !== witnesses.length) {
    return Option.none();
  }
  const visibility = new Map<string, 'allow' | 'deny'>();
  for (const key of witnesses) {
    const answer = decisions.find((decision) => decision.key === key);
    if (
      !answer ||
      answer.legalEntityId !== legalEntityId ||
      visibility.has(answer.email) ||
      !answer.reasonCodes.length
    ) {
      return Option.none();
    }
    if (
      answer.outcome === 'ALLOWED' &&
      answer.reasonCodes.every((code) => code === 'allow.granted' || code === 'structural.owner')
    ) {
      visibility.set(answer.email, 'allow');
    } else if (
      key !== 'owner' &&
      answer.outcome === 'DENIED' &&
      answer.reasonCodes.every((code) => code === 'deny.insufficient_grant')
    ) {
      visibility.set(answer.email, 'deny');
    } else {
      return Option.none();
    }
  }
  return Option.some(Object.fromEntries(visibility));
};

const terms = (query: string, resourceId: string) => [
  { query, typed: query.slice(0, -2) },
  { query: resourceId, typed: null },
];

// The command creates an unassigned task. The gate decides its exact record key, not a module-wide grant.
export const taskProof = (
  { legalEntityId, tenantId }: { readonly legalEntityId: string; readonly tenantId: string },
  task: Pick<Task, 'ref' | 'title' | 'ownerPrincipalRef' | 'archivedAt'>,
  query: string,
  decisions: readonly Decision[],
  tag: { readonly decisions: readonly Decision[]; readonly query: string; readonly tagId: string },
) => {
  const { moduleId, resourceId, resourceType } = task.ref;
  if (
    task.ref.tenantId !== tenantId ||
    task.ownerPrincipalRef !== undefined ||
    task.archivedAt !== undefined ||
    task.title !== `Proof ${query}` ||
    query === tag.query ||
    witnesses.some(
      (key) => decisions.find((d) => d.key === key)?.email !== tag.decisions.find((d) => d.key === key)?.email,
    )
  ) {
    return Option.none();
  }
  const taskVisibility = observedVisibility(legalEntityId, decisions);
  const tagVisibility = observedVisibility(legalEntityId, tag.decisions);
  if (
    Option.isNone(taskVisibility) ||
    Option.isNone(tagVisibility) ||
    ![...Object.values(taskVisibility.value), ...Object.values(tagVisibility.value)].includes('deny')
  ) {
    return Option.none();
  }
  return Option.some({
    legalEntityId,
    records: [
      {
        ref: { moduleId, resourceId, resourceType },
        terms: terms(query, resourceId),
        visibility: taskVisibility.value,
      },
      {
        ref: { moduleId: 'demo.tagging', resourceId: tag.tagId, resourceType: 'demo.tagging.tag' },
        terms: terms(tag.query, tag.tagId),
        visibility: tagVisibility.value,
      },
    ] as const,
  });
};

export const writeTaskProof = (path: string, proof: Option.Option.Value<ReturnType<typeof taskProof>>) =>
  Effect.gen(function* writeFixture() {
    const fs = yield* FileSystem.FileSystem;
    const content = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(proof);
    yield* fs.writeFileString(path, content, { flag: 'wx', mode: 0o600 });
  });
