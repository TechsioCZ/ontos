import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { resolveUltramodernReleaseIdentity } from '@modern-js/app-tools-extensions/release-identity';
import { fileURLToPath } from 'node:url';
import { resolveUiKitShare, UI_KIT_PACKAGE } from '../../../../module-federation.shared.ts';
import { Effect, Layer, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CatalogSourceDeliveryUnitSchema,
  catalogSourceObservationProcess,
  deriveActualCatalogCompositionSnapshot,
} from '../support/actual-catalog-composition.fixture.ts';
import { ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import topology from '../../../../topology/reference-topology.json' with { type: 'json' };

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer), { excludeTestServices: true })(
  'native Catalog observation process',
  (suite) => {
    suite.effect('executes source larger than the Linux per-argument limit without truncation', () =>
      Effect.gen(function* largeCatalogObservation() {
        const source = `/*${'x'.repeat(256 * 1024)}*/ process.stdout.write('complete');`;
        const child = yield* catalogSourceObservationProcess(
          source,
          fileURLToPath(new URL('../../../../', import.meta.url)),
          {},
        );
        const [output, code, errors] = yield* Effect.all(
          [
            child.stdout.pipe(Stream.decodeText(), Stream.mkString),
            child.exitCode,
            child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          ],
          { concurrency: 3 },
        );
        expect(code, errors).toBe(0);
        expect(output).toBe('complete');
      }),
    );
    suite.effect(
      'derives the complete owner composition from genuine source declarations',
      () =>
        Effect.gen(function* completeSourceComposition() {
          const owner = yield* Schema.decodeUnknownEffect(
            Schema.Struct({
              deliveryUnit: CatalogSourceDeliveryUnitSchema,
            }),
          )(topology.verticals.find(({ id }) => id === ultramodernDeliveryUnit.appId));
          const sourceIdentity = resolveUltramodernReleaseIdentity({
            generationBuildMarker: owner.deliveryUnit.buildMarker,
            unitId: owner.deliveryUnit.unitId,
            workspaceRoot: fileURLToPath(new URL('../../../../', import.meta.url)),
          });
          expect(ultramodernDeliveryUnit.sourceRevision).toBe(sourceIdentity.sourceRevision);
          expect(ultramodernDeliveryUnit.buildMarker).toBe(sourceIdentity.buildMarker);
          const snapshot = yield* deriveActualCatalogCompositionSnapshot(
            fileURLToPath(new URL('../../../../', import.meta.url)),
          );
          const catalog = snapshot.composition.modules.find(
            ({ deployment }) => deployment.appId === ultramodernDeliveryUnit.appId,
          );
          expect(catalog?.deployment).toEqual({
            appId: ultramodernDeliveryUnit.appId,
            buildMarker: sourceIdentity.buildMarker,
          });
          expect(catalog?.contractDocument).toContain('commerce.catalog');
          expect(snapshot.composition.shell.sharedSingletons.length).toBeGreaterThan(0);
          const kit = resolveUiKitShare(
            new URL('../../../../apps/shell-super-app/module-federation.config.ts', import.meta.url).href,
          );
          expect(snapshot.composition.shell.sharedSingletons).toContainEqual({
            packageName: UI_KIT_PACKAGE,
            version: kit.version,
          });
        }),
      30_000,
    );
  },
);
