import { describe, expect, it } from 'effect-rstest';

import { PackageDefinitionActionError } from '../../shared/actions/package-definition-contract.ts';
import { mapCreatePackageDefinitionActionProblem } from '../../api/create-package-definition-action-problems.ts';
import { mapRevisePackageDefinitionActionProblem } from '../../api/revise-package-definition-action-problems.ts';
import { mapRetirePackageDefinitionActionProblem } from '../../api/retire-package-definition-action-problems.ts';

const mappers = [
  mapCreatePackageDefinitionActionProblem,
  mapRevisePackageDefinitionActionProblem,
  mapRetirePackageDefinitionActionProblem,
] as const;

describe('Package Definition HTTP Actions', () => {
  it('maps expected domain failures to redacted and distinct HTTP semantics', () => {
    for (const map of mappers) {
      for (const [code, status, retryable] of [
        ['package_definition_invalid', 422, undefined],
        ['package_definition_stale', 409, undefined],
        ['package_definition_unavailable', 503, true],
      ] as const) {
        const problem = map(
          new PackageDefinitionActionError({ code, reason: 'private persistence and identity detail' }),
        );
        expect(problem).toMatchObject({ code, status });
        if (retryable) {
          expect(problem).toMatchObject({ retryable: true });
        }
        expect(JSON.stringify(problem)).not.toContain('private persistence and identity detail');
      }
    }
  });
});
