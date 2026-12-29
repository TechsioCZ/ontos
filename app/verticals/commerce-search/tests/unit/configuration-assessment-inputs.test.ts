import { Layer, Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import {
  CommerceSearchCapabilities,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import { collectConfigurationAssessmentInputs } from '../../src/configuration/lifecycle/assessment-inputs.ts';
import { ConfigurationPersistenceUnavailable } from '../../src/configuration/lifecycle/errors.ts';
import {
  ConfigurationLaneInventoryRowSchema,
  configurationLaneSlices,
} from '../../src/configuration/lifecycle/lane-routines.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const english = { languageTag: 'en', storefrontAppId: 'shop-en' };
const czech = { languageTag: 'cs', storefrontAppId: 'shop-cz' };
const decode = Schema.decodeUnknownSync(ConfigurationLaneInventoryRowSchema, { onExcessProperty: 'error' });
const layout = { metricBindings: { price: 'price' }, metrics: ['price'] };
const inventoryRow = (
  scope: typeof english,
  sliceId: string,
  metricLayout: typeof layout | { readonly metricBindings: object; readonly metrics: readonly string[] },
) => ({
  attribute_role_bindings: null,
  lane_id: null,
  lane_state: null,
  language_tag: scope.languageTag,
  metric_layout: metricLayout,
  profile_fingerprint: null,
  serving_lane_id: null,
  slice_id: sliceId,
  slice_state: 'ACTIVE',
  storefront_app_id: scope.storefrontAppId,
});
const catalog = { grants: [], protectedIdentityTerms: ['SKU-42'], revision: 'catalog-1' };
const registry = commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates, [{ ...czech, catalog, tenantId }]);

it.layer(Layer.merge(registry, SecureRandom.layerWebCrypto))((suite) => {
  suite.effect(
    'indexes locked layouts by slice and resolves local language data with tenant-bound Catalog evidence',
    () =>
      Effect.gen(function* verifyScopedLayouts() {
        const capabilities = yield* CommerceSearchCapabilities;
        const random = yield* SecureRandom.SecureRandom;
        const slices = configurationLaneSlices([
          decode(inventoryRow(english, 'slice-en', { metricBindings: {}, metrics: [] })),
          decode(inventoryRow(czech, 'slice-cs', layout)),
        ]);
        const inputs = yield* collectConfigurationAssessmentInputs(tenantId, slices, capabilities, random.uuidV4());
        const en = Option.getOrUndefined(inputs.scopeFacts(english));
        const cs = Option.getOrUndefined(inputs.scopeFacts(czech));
        expect(en?.sliceLayout('slice-en')).toEqual({ metricBindings: {}, metrics: [] });
        expect(en).not.toHaveProperty('catalog');
        expect(cs?.sliceLayout('slice-cs')).toEqual(layout);
        expect(cs?.sliceLayout('slice-en')).toBeUndefined();
        expect(cs?.profileAnalyzer).toMatchObject({ kind: 'morphology' });
        expect(cs?.catalog).toEqual(catalog);
        expect(
          Option.getOrUndefined(capabilities.scopeEvidence({ ...czech, tenantId: 'other-tenant' })),
        ).not.toHaveProperty('catalog');
        expect(yield* inputs.allocateLaneId).not.toBe(yield* inputs.allocateLaneId);
      }),
  );

  suite.effect('rejects an undescribable live pair even when another pair has facts', () =>
    Effect.gen(function* rejectIncompleteInventory() {
      const capabilities = yield* CommerceSearchCapabilities;
      const random = yield* SecureRandom.SecureRandom;
      const empty = { metricBindings: {}, metrics: [] };
      const slices = configurationLaneSlices([
        decode(inventoryRow(english, 'slice-en', empty)),
        decode(inventoryRow({ ...czech, languageTag: 'de' }, 'slice-de', empty)),
      ]);
      expect(
        yield* Effect.flip(collectConfigurationAssessmentInputs(tenantId, slices, capabilities, random.uuidV4())),
      ).toBeInstanceOf(ConfigurationPersistenceUnavailable);
      const badLayout = inventoryRow(english, 'slice-en', { ...layout, metrics: [] });
      expect(Schema.decodeUnknownOption(ConfigurationLaneInventoryRowSchema)(badLayout)).toEqual(Option.none());
    }),
  );
});
