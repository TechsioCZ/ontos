import { Option, Schema } from 'effect';

const TenantLevelContractSchema = Schema.fromJsonString(
  Schema.Struct({
    manifest: Schema.Struct({
      publicSurface: Schema.Struct({
        actions: Schema.Array(
          Schema.Struct({ legalEntityScope: Schema.Literals(['forbidden', 'optional', 'required']) }),
        ),
      }),
    }),
  }),
);
const decodeTenantLevelContract = Schema.decodeUnknownOption(TenantLevelContractSchema);

/**
 * A tenant-level module publishes Actions and none of them takes a company: every one declares `forbidden`. Its
 * gateway assertion names no company, so a browser session of that module is not refused for the company it has
 * selected. A company-level module, or an audience that is not an installed module, is left exactly as it is.
 */
export const isTenantLevelAudience = (
  modules: readonly { readonly contractDocument: string; readonly deployment: { readonly appId: string } }[],
  audience: string,
): boolean => {
  const module = modules.find((entry) => entry.deployment.appId === audience);
  if (module === undefined) {
    return false;
  }
  return Option.match(decodeTenantLevelContract(module.contractDocument), {
    onNone: () => false,
    onSome: ({ manifest }) => {
      const { actions } = manifest.publicSurface;
      return actions.length > 0 && actions.every((action) => action.legalEntityScope === 'forbidden');
    },
  });
};
