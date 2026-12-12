// Merchandise reads a company's VAT rates from Tax for the caller it admitted, a registered Storefront included: a
// storefront read or order that finds the rates stale asks Tax with the Storefront as the subject. Every Tax read it
// asks must therefore admit each workload Merchandise admits a Storefront under, or Tax refuses the refresh (403) and
// the Storefront can never sync a company's rates on its own. Tax's side is read from the checked authorization
// catalog artifact, which CI keeps equal to Tax's descriptors.
import { readFileSync } from 'node:fs';

import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { placeStorefrontOrderAction } from '../../src/actions/place-storefront-order.action.ts';
import { recordsRead } from '../../src/api/records.read.ts';

const EntrypointKeySchema = Schema.String.pipe(Schema.brand('EntrypointKey'));
const ModuleIdSchema = Schema.String.pipe(Schema.brand('ModuleId'));
const CatalogSchema = Schema.Struct({
  modules: Schema.Array(
    Schema.Struct({
      descriptors: Schema.Array(
        Schema.Struct({
          actor: Schema.optionalKey(
            Schema.Struct({
              subjectWorkloadCallers: Schema.optionalKey(Schema.Array(Schema.String)),
              subjectWorkloads: Schema.optionalKey(Schema.Array(Schema.String)),
            }),
          ),
          entrypoint: Schema.Struct({ entrypointKey: EntrypointKeySchema }),
        }),
      ),
      moduleId: ModuleIdSchema,
    }),
  ),
});

/** The Tax reads Merchandise asks for a company's rates and regime (`src/services/tax-rates.ts`). */
const TAX_RATE_READS = [
  'commerce.tax.api.applicable-tax-rule-set',
  'commerce.tax.api.seller-vat-regime-at-instant',
  'commerce.tax.api.tax-rule-history',
];

it('every Tax read Merchandise asks for a Storefront admits each workload Merchandise admits that Storefront under', () => {
  const catalog = Schema.decodeUnknownSync(CatalogSchema)(
    JSON.parse(readFileSync(new URL('../../../../topology/authorization-catalog.json', import.meta.url), 'utf-8')),
  );
  const storefrontWorkloads = [
    ...new Set(
      [recordsRead.descriptor, placeStorefrontOrderAction.descriptor].flatMap((descriptor) => [
        ...(descriptor.accessActor?.subjectWorkloads ?? []),
        ...(descriptor.accessWorkload?.workloads ?? []),
      ]),
    ),
  ].toSorted();
  expect(storefrontWorkloads).toContain('commerce.storefront-client');
  const taxDescriptors = catalog.modules.find((module) => module.moduleId === 'commerce.tax')?.descriptors ?? [];
  expect(
    TAX_RATE_READS.map((key) => {
      const actor = taxDescriptors.find((descriptor) => descriptor.entrypoint.entrypointKey === key)?.actor;
      return [
        key,
        actor?.subjectWorkloadCallers,
        storefrontWorkloads.filter((workload) => actor?.subjectWorkloads?.includes(workload) !== true),
      ];
    }),
  ).toEqual(TAX_RATE_READS.map((key) => [key, ['merchandise'], []]));
});
