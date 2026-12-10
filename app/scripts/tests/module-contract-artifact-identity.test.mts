import { Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { moduleContractArtifactBuildMarker } from '../module-contract-artifact-identity.mts';

const generationMarker = '19c1c4375b709fbd';
const compiledMarker = 'b'.repeat(64);
const workspace = {
  compiledIdentity: { buildMarker: compiledMarker, sourceRevision: 'workspace' },
  derivedBuildMarker: generationMarker,
  nodeTarget: true,
  sourceRevision: 'workspace',
};

it('validates a workspace Node contract against the same compiled identity used by its generator', () => {
  expect(moduleContractArtifactBuildMarker(workspace)).toBe(compiledMarker);
});

it('does not accept a compiled identity from a different source revision', () => {
  expect(
    moduleContractArtifactBuildMarker({
      ...workspace,
      compiledIdentity: { buildMarker: compiledMarker, sourceRevision: 'a'.repeat(40) },
    }),
  ).toBe(generationMarker);
});

it('keeps the authored release identity for clean source revisions and non-Node output', () => {
  expect(moduleContractArtifactBuildMarker({ ...workspace, sourceRevision: 'a'.repeat(40) })).toBe(generationMarker);
  expect(moduleContractArtifactBuildMarker({ ...workspace, nodeTarget: false })).toBe(generationMarker);
});

it('does not invent a compiled identity when the artifact metadata is missing', () => {
  expect(
    moduleContractArtifactBuildMarker({ ...workspace, compiledIdentity: Option.getOrUndefined(Option.none()) }),
  ).toBe(generationMarker);
});
