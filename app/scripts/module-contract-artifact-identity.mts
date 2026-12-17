/** The generator and checker share the development Node artifact identity rule. */
export const moduleContractArtifactBuildMarker = (input: {
  readonly compiledIdentity: { readonly buildMarker: string; readonly sourceRevision: string } | undefined;
  readonly derivedBuildMarker: string;
  readonly nodeTarget: boolean;
  readonly sourceRevision: string;
}): string =>
  input.nodeTarget && input.sourceRevision === 'workspace' && input.compiledIdentity?.sourceRevision === 'workspace'
    ? input.compiledIdentity.buildMarker
    : input.derivedBuildMarker;
