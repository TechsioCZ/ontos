import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { TaxRuleIdSchema } from '../../shared/apis/list-tax-rules.ts';
import { listTaxRulesRead } from '../../src/api/list-tax-rules.read.ts';
import { taxRuleStaffIndexEntry } from '../../src/services/tax-rule-staff-index.service.ts';
import { taxManifest } from '../../vertical.manifest.ts';

/*
 * OntOS Search adoption of the Tax Rule (F-3, F-4, F-8), from the registrations exactly as the deployment contract
 * publishes them: indexed under the legal-entity scoped staff LIST read `commerce.tax.tax-rule.list`.
 */

const registrations = projectOntosStaffSearchRegistrations(taxManifest) ?? [];

describe('Tax OntOS Search adoption', () => {
  it('indexes the Tax Rule under its legal-entity scoped staff LIST read', () => {
    const registration = registrations.find(({ unit }) => unit.resourceType === 'commerce.tax.tax-rule');
    expect(listTaxRulesRead.descriptor.accessKind).toBe('list');
    expect(registration?.declaration.legalEntityScope).toBe(listTaxRulesRead.descriptor.legalEntityScope);
    expect(registration?.listRead?.accessDeclaration.key).toBe('commerce.tax.tax-rule.list');
    expect(registration === undefined ? undefined : admitCoreSearchStaffRegistration(registration)).toStrictEqual({
      kind: 'indexed',
    });
  });

  it('indexes what the Tax Rule list shows, in the legal entity of the rule', () => {
    const shown = { display: true, match: true };
    const taxRuleId = Schema.decodeSync(TaxRuleIdSchema)('6f9619ff-8b86-4011-b42d-00c04fc964ff');
    const legalEntityId = Schema.decodeSync(LegalEntityIdSchema)('7a9619ff-8b86-4011-b42d-00c04fc964ff');
    expect(
      taxRuleStaffIndexEntry({
        jurisdiction: 'CZ_DOMESTIC',
        legalEntityId,
        meaningKind: 'VAT_RATE',
        ratePercent: '21',
        stableCode: 'cz.vat.standard',
        taxClassificationCode: 'cz-standard-goods',
        taxRuleId,
        version: '2',
      }),
    ).toStrictEqual({
      fields: {
        jurisdiction: { grants: shown, value: 'CZ_DOMESTIC' },
        ratePercent: { grants: shown, value: '21' },
        stableCode: { grants: shown, value: 'cz.vat.standard' },
        taxClassificationCode: [{ grants: shown, value: 'cz-standard-goods' }],
      },
      legalEntityId,
      listAccess: { recordKey: taxRuleId },
      resourceId: taxRuleId,
      title: 'cz.vat.standard',
      version: '2',
    });
  });
});
