import { RelationshipAccess } from '@app/core-runtime/search/relations/access';
import type { RelationshipInvalid, RelationshipOutcome } from '@app/core-runtime/search/relations/contract';
import { makeRelationshipTraversal } from '@app/core-runtime/search/relations/runtime';
import type { RelationshipTraversalInput } from '@app/core-runtime/search/relations/runtime';
import { Effect, Schema } from 'effect';

type OntosRelationshipOutcome = RelationshipOutcome | { readonly kind: 'unsupported' };

interface OntosRelationshipRegistry<Requirements = never> {
  readonly traverse: (
    input: RelationshipTraversalInput,
  ) => Effect.Effect<OntosRelationshipOutcome, RelationshipInvalid, Requirements>;
}

// Match Core's operation constraints so malformed selections reach its typed decoder.
const operationName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000));
const hasValidOperations = Schema.is(
  Schema.Struct({ operations: Schema.Array(operationName).check(Schema.isMaxLength(128)) }),
);
const unsupported = Object.freeze({ kind: 'unsupported' } as const);

/** No approved internal owner relationship operation is installed. */
export const ontosRelationshipRegistry: OntosRelationshipRegistry = Object.freeze({
  traverse: (_input: RelationshipTraversalInput) => Effect.succeed(unsupported),
});

/** Low-level bounded walk with caller-supplied roots, operation and budget, not a validated-plan entrypoint. */
export const makeOntosRelationshipRegistry = (): OntosRelationshipRegistry<RelationshipAccess> => {
  const traversal = makeRelationshipTraversal();
  const traverse = Effect.fn('OntosSearch.traverseRelationships')(function* traverse(
    input: RelationshipTraversalInput,
  ) {
    const access = yield* RelationshipAccess;
    if (access.context.consumer !== 'ontos-search') {
      return unsupported;
    }
    if (!hasValidOperations(input)) {
      return yield* traversal.traverse(input);
    }
    // Core tries every supplied operation at every node, not an ordered sequence of hops.
    if (
      input.operations.length === 0 ||
      new Set(input.operations).size > 1 ||
      !input.operations.every((name) =>
        access.registrations.some(
          (entry) =>
            entry.callName === name &&
            entry.consumers.includes(access.context.consumer) &&
            entry.purposes.includes(access.context.purpose),
        ),
      )
    ) {
      return unsupported;
    }
    return yield* traversal.traverse(input);
  });
  return Object.freeze({ traverse });
};
