import { OntosModuleDeploymentContractSchema, validateActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import {
  compositionFixtureContentDigest,
  makeOwnerApplicationCompositionFixture,
  sealApplicationCompositionFixture,
} from '@app/core-runtime/testing/module-contract';
import { Effect, Schema } from 'effect';

import { ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { taxStaffSearchDeployment } from '../../src/staff-search.registrations.ts';
import { taxManifest } from '../../vertical.manifest.ts';
import { taxRegistration } from '../../vertical.registration.ts';

/**
 * Original Tax operation contracts at the receiving deployment's actual identity. Core's public
 * fixture validates the content-addressed TEST composition and supplies its native-runtime Shell
 * contract; no generated deployment artifact or deployed Shell is claimed by this fixture.
 */
export const publishedTaxComposition = Effect.gen(function* publishedTaxComposition() {
  const { expectedDeployment, snapshot } = yield* makeOwnerApplicationCompositionFixture({
    appId: ultramodernDeliveryUnit.appId,
    buildMarker: ultramodernDeliveryUnit.buildMarker,
    ownerRegistration: taxRegistration,
  });
  // The operation fixture omits staff search. Activation needs the same units the Tax writer binds.
  const schema = Schema.fromJsonString(OntosModuleDeploymentContractSchema);
  const modules = yield* Effect.forEach((module: (typeof snapshot.composition.modules)[number]) =>
    Effect.gen(function* publish() {
      const contract = yield* Schema.decodeEffect(schema)(module.contractDocument);
      const contractDocument = yield* Schema.encodeEffect(schema)({
        ...contract,
        manifest: {
          ...contract.manifest,
          publicSurface: {
            ...contract.manifest.publicSurface,
            resourceTypes: taxManifest.publicSurface.resourceTypes,
            staffSearch: taxStaffSearchDeployment,
          },
        },
      });
      const sha256 = compositionFixtureContentDigest(contractDocument);
      return {
        ...module,
        contract: { ...module.contract, sha256 },
        contractDocument,
        publicContract: { ...module.publicContract, sha256 },
      };
    }),
  )(snapshot.composition.modules);
  return {
    deployment: expectedDeployment,
    snapshot: yield* validateActiveApplicationCompositionSnapshot({
      ...snapshot,
      composition: sealApplicationCompositionFixture({ ...snapshot.composition, modules }),
    }),
  };
});
