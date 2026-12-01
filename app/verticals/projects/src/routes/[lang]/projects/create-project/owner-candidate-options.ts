/** Picker options for the looked-up Project Owners. */
export const ownerCandidateOptions = (
  candidates: readonly { readonly displayName?: string | undefined; readonly principalId: string }[],
) =>
  // A name the caller may not read is omitted. The person stays choosable by the opaque id: dropping
  // the row would read as if nobody existed.
  candidates.map(({ displayName, principalId }) => ({ label: displayName ?? principalId, value: principalId }));
