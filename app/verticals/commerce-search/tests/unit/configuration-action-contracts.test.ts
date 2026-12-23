import { readFileSync } from 'node:fs';

import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { parseSync, Visitor } from 'oxc-parser';

import { ActivateStorefrontSearchConfigurationPayloadSchema } from '../../shared/actions/activate-storefront-search-configuration.ts';
import type { ActivateStorefrontSearchConfigurationPayload } from '../../shared/actions/activate-storefront-search-configuration.ts';
import { ActivateTenantSearchConfigurationPayloadSchema } from '../../shared/actions/activate-tenant-search-configuration.ts';
import type { ActivateTenantSearchConfigurationPayload } from '../../shared/actions/activate-tenant-search-configuration.ts';
import {
  CONFIGURATION_ACTION_PARSE_OPTIONS,
  SaveStorefrontSearchConfigurationDraftPayloadSchema,
  SaveTenantSearchConfigurationDraftPayloadSchema,
} from '../../shared/actions/save-search-configuration-draft.ts';
import type {
  SaveStorefrontSearchConfigurationDraftPayload,
  SaveTenantSearchConfigurationDraftPayload,
} from '../../shared/actions/save-search-configuration-draft.ts';
import {
  SaveStorefrontSearchLexiconDraftPayloadSchema,
  SaveTenantSearchLexiconDraftPayloadSchema,
} from '../../shared/actions/save-search-lexicon-draft.ts';
import type {
  SaveStorefrontSearchLexiconDraftPayload,
  SaveTenantSearchLexiconDraftPayload,
} from '../../shared/actions/save-search-lexicon-draft.ts';
import {
  SaveStorefrontSearchMerchandisingDraftPayloadSchema,
  SaveTenantSearchMerchandisingDraftPayloadSchema,
} from '../../shared/actions/save-search-merchandising-draft.ts';
import type {
  SaveStorefrontSearchMerchandisingDraftPayload,
  SaveTenantSearchMerchandisingDraftPayload,
} from '../../shared/actions/save-search-merchandising-draft.ts';
import {
  ValidateSearchConfigurationResultSchema,
  ValidateStorefrontSearchConfigurationPayloadSchema,
  ValidateTenantSearchConfigurationPayloadSchema,
} from '../../shared/actions/validate-search-configuration.ts';
import type {
  ValidateStorefrontSearchConfigurationPayload,
  ValidateTenantSearchConfigurationPayload,
} from '../../shared/actions/validate-search-configuration.ts';

const verticalRoot = new URL('../../', import.meta.url);
const privateRoot = new URL('src/', verticalRoot).href;
const actionRoot = new URL('shared/actions/', verticalRoot);

const isString = Schema.is(Schema.String);

const moduleRequests = (file: URL, source: string): readonly string[] => {
  const { errors, program } = parseSync(file.pathname, source);
  expect(errors, `Invalid TypeScript in ${file.href}`).toEqual([]);
  const requests: string[] = [];
  new Visitor({
    ExportAllDeclaration(node) {
      requests.push(node.source.value);
    },
    ExportNamedDeclaration(node) {
      if (node.source) {
        requests.push(node.source.value);
      }
    },
    ImportDeclaration(node) {
      requests.push(node.source.value);
    },
    ImportExpression(node) {
      if (node.source.type === 'Literal' && isString(node.source.value)) {
        requests.push(node.source.value);
      }
    },
    TSExternalModuleReference(node) {
      requests.push(node.expression.value);
    },
    TSImportType(node) {
      requests.push(node.source.value);
    },
  }).visit(program);
  return requests;
};

const privateActionDependencies = (
  entries: readonly string[],
  readSource = (file: URL) => readFileSync(file, 'utf-8'),
): readonly string[] => {
  const seen = new Set<string>();
  const privateImports = new Set<string>();
  const pending = entries.map((entry) => new URL(entry, actionRoot));
  for (const file of pending) {
    if (seen.has(file.href)) {
      continue;
    }
    seen.add(file.href);
    if (file.href.startsWith(privateRoot)) {
      privateImports.add(file.href);
    } else {
      for (const specifier of moduleRequests(file, readSource(file))) {
        if (specifier.startsWith('.')) {
          pending.push(new URL(specifier, file));
        } else if (specifier.startsWith('@app/commerce-search/')) {
          privateImports.add(specifier);
        }
      }
    }
  }
  return [...privateImports];
};

const strict = CONFIGURATION_ACTION_PARSE_OPTIONS;
const saveTenantOptions = Schema.decodeUnknownResult(SaveTenantSearchConfigurationDraftPayloadSchema, strict);
const saveStorefrontOptions = Schema.decodeUnknownResult(SaveStorefrontSearchConfigurationDraftPayloadSchema, strict);
const saveTenantLexicon = Schema.decodeUnknownResult(SaveTenantSearchLexiconDraftPayloadSchema, strict);
const saveStorefrontLexicon = Schema.decodeUnknownResult(SaveStorefrontSearchLexiconDraftPayloadSchema, strict);
const saveTenantMerchandising = Schema.decodeUnknownResult(SaveTenantSearchMerchandisingDraftPayloadSchema, strict);
const saveStorefrontMerchandising = Schema.decodeUnknownResult(
  SaveStorefrontSearchMerchandisingDraftPayloadSchema,
  strict,
);
const validateTenant = Schema.decodeUnknownResult(ValidateTenantSearchConfigurationPayloadSchema, strict);
const validateStorefront = Schema.decodeUnknownResult(ValidateStorefrontSearchConfigurationPayloadSchema, strict);
const activateTenant = Schema.decodeUnknownResult(ActivateTenantSearchConfigurationPayloadSchema, strict);
const activateStorefront = Schema.decodeUnknownResult(ActivateStorefrontSearchConfigurationPayloadSchema, strict);
const tenant = { kind: 'TENANT' };
const storefront = { kind: 'STOREFRONT', storefrontAppId: 'web-cz' };
const revisionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const validationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const activationId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const reset = { kind: 'RESET' };

const change = (index: number) => ({
  kind: 'ADD',
  rule: {
    from: `čelovka ${index}`,
    kind: 'ONE_WAY',
    languageTag: 'cs',
    revision: '1',
    ruleId: `headlamp-${index}`,
    to: [`svítilna ${index}`],
  },
});
const rule = (index: number) => ({
  amount: 100,
  id: `headlamp-boost-${index}`,
  kind: 'BOOST',
  priority: index,
  revision: '1',
  selector: {
    kind: 'PRODUCT',
    ref: {
      moduleId: 'commerce.catalog',
      resourceId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      resourceType: 'commerce.catalog.product',
      tenantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    },
  },
});

type Equal<A, B> = [A, B] extends [B, A] ? true : false;

describe('configuration action contracts', () => {
  it('distinguishes real module requests from import-like text', () => {
    const fixture = ['dependency-fixture.ts'];
    const privateModule = '@app/commerce-search/module';
    expect(privateActionDependencies(fixture, () => `import /* registration */ '${privateModule}';`)).toEqual([
      privateModule,
    ]);
    expect(
      privateActionDependencies(
        fixture,
        () => `
          // import '@app/commerce-search/comment';
          const example = "import '@app/commerce-search/string';";
          import type { A } from '@app/commerce-search/types';
          export type { B } from '@app/commerce-search/re-export';
          const lazy = () => import('@app/commerce-search/lazy');
        `,
      ),
    ).toEqual(['@app/commerce-search/types', '@app/commerce-search/re-export', '@app/commerce-search/lazy']);
  });

  it('keeps all six public entrypoints out of private Commerce Search source transitively', () => {
    expect(
      privateActionDependencies([
        'activate-storefront-search-configuration.ts',
        'activate-tenant-search-configuration.ts',
        'save-search-configuration-draft.ts',
        'save-search-lexicon-draft.ts',
        'save-search-merchandising-draft.ts',
        'validate-search-configuration.ts',
      ]),
    ).toEqual([]);
  });

  it('exports the decoded payload types for generated clients', () => {
    const matching: [
      Equal<
        ActivateStorefrontSearchConfigurationPayload,
        typeof ActivateStorefrontSearchConfigurationPayloadSchema.Type
      >,
      Equal<ActivateTenantSearchConfigurationPayload, typeof ActivateTenantSearchConfigurationPayloadSchema.Type>,
      Equal<SaveTenantSearchConfigurationDraftPayload, typeof SaveTenantSearchConfigurationDraftPayloadSchema.Type>,
      Equal<
        SaveStorefrontSearchConfigurationDraftPayload,
        typeof SaveStorefrontSearchConfigurationDraftPayloadSchema.Type
      >,
      Equal<SaveTenantSearchLexiconDraftPayload, typeof SaveTenantSearchLexiconDraftPayloadSchema.Type>,
      Equal<SaveStorefrontSearchLexiconDraftPayload, typeof SaveStorefrontSearchLexiconDraftPayloadSchema.Type>,
      Equal<SaveTenantSearchMerchandisingDraftPayload, typeof SaveTenantSearchMerchandisingDraftPayloadSchema.Type>,
      Equal<
        SaveStorefrontSearchMerchandisingDraftPayload,
        typeof SaveStorefrontSearchMerchandisingDraftPayloadSchema.Type
      >,
      Equal<ValidateTenantSearchConfigurationPayload, typeof ValidateTenantSearchConfigurationPayloadSchema.Type>,
      Equal<
        ValidateStorefrontSearchConfigurationPayload,
        typeof ValidateStorefrontSearchConfigurationPayloadSchema.Type
      >,
    ] = [true, true, true, true, true, true, true, true, true, true];
    expect(matching.every(Boolean)).toBe(true);
  });

  it('accepts only the matching Tenant or named Storefront target on each save draft and validation', () => {
    const draft = { expectedDraftVersion: 0, options: [{ kind: 'TENANT', options: {} }] };
    const lexiconDraft = { changes: [], expectedDraftVersion: 0 };
    const merchandisingDraft = { expectedDraftVersion: 0, rules: [] };
    const adoption = { adoptDefaults: 'ontos-commerce-search-defaults-v2', expectedDraftVersion: 1, target: tenant };
    expect(Result.isSuccess(saveTenantOptions(adoption))).toBe(true);
    expect(Result.isFailure(saveTenantOptions({ ...adoption, options: [] }))).toBe(true);
    expect(Result.isFailure(saveTenantOptions({ ...adoption, target: storefront }))).toBe(true);
    expect(Result.isSuccess(saveTenantOptions({ ...draft, target: tenant }))).toBe(true);
    expect(Result.isFailure(saveTenantOptions({ ...draft, target: storefront }))).toBe(true);
    expect(
      Result.isFailure(saveTenantOptions({ ...draft, options: [...draft.options, ...draft.options], target: tenant })),
    ).toBe(true);
    expect(
      Result.isFailure(
        saveTenantOptions({
          ...draft,
          options: [{ ...storefront, options: {} }],
          target: { ...storefront, storefrontAppId: 'web-en' },
        }),
      ),
    ).toBe(true);
    expect(
      Result.isSuccess(
        saveStorefrontOptions({
          ...draft,
          options: [{ ...storefront, options: {} }],
          target: storefront,
        }),
      ),
    ).toBe(true);
    expect(Result.isFailure(saveStorefrontOptions({ ...draft, target: tenant }))).toBe(true);
    expect(
      Result.isFailure(
        saveStorefrontOptions({
          ...draft,
          options: [{ ...storefront, options: {} }],
          target: { ...storefront, storefrontAppId: 'web-en' },
        }),
      ),
    ).toBe(true);
    expect(Result.isFailure(saveStorefrontOptions({ ...draft, target: { kind: 'STOREFRONT' } }))).toBe(true);
    expect(Result.isFailure(saveTenantOptions({ ...draft, target: { ...tenant, storefrontAppId: 'web-cz' } }))).toBe(
      true,
    );
    expect(Result.isFailure(saveTenantOptions({ ...draft, target: { kind: 'LEGAL_ENTITY' } }))).toBe(true);
    expect(Result.isFailure(saveStorefrontOptions({ ...draft, target: { kind: 'LEGAL_ENTITY' } }))).toBe(true);
    expect(Result.isSuccess(saveTenantLexicon({ ...lexiconDraft, target: tenant }))).toBe(true);
    expect(Result.isFailure(saveTenantLexicon({ ...lexiconDraft, target: storefront }))).toBe(true);
    expect(Result.isSuccess(saveStorefrontLexicon({ ...lexiconDraft, target: storefront }))).toBe(true);
    expect(Result.isFailure(saveStorefrontLexicon({ ...lexiconDraft, target: tenant }))).toBe(true);
    expect(Result.isSuccess(saveTenantMerchandising({ ...merchandisingDraft, target: tenant }))).toBe(true);
    expect(Result.isFailure(saveTenantMerchandising({ ...merchandisingDraft, target: storefront }))).toBe(true);
    expect(Result.isSuccess(saveStorefrontMerchandising({ ...merchandisingDraft, target: storefront }))).toBe(true);
    expect(Result.isFailure(saveStorefrontMerchandising({ ...merchandisingDraft, target: tenant }))).toBe(true);
    const validation = { expectedGeneration: 0, revisionId };
    expect(Result.isSuccess(validateTenant({ ...validation, target: tenant }))).toBe(true);
    expect(Result.isFailure(validateTenant({ ...validation, target: storefront }))).toBe(true);
    expect(Result.isSuccess(validateStorefront({ ...validation, target: storefront }))).toBe(true);
    expect(Result.isFailure(validateStorefront({ ...validation, target: tenant }))).toBe(true);
  });

  it('requires optimistic concurrency counters on every write', () => {
    expect(Result.isFailure(saveTenantOptions({ options: [], target: tenant }))).toBe(true);
    expect(Result.isFailure(saveStorefrontOptions({ options: [], target: storefront }))).toBe(true);
    expect(Result.isFailure(saveTenantLexicon({ changes: [], target: tenant }))).toBe(true);
    expect(Result.isFailure(saveStorefrontLexicon({ changes: [], target: storefront }))).toBe(true);
    expect(Result.isFailure(saveTenantMerchandising({ rules: [], target: tenant }))).toBe(true);
    expect(Result.isFailure(saveStorefrontMerchandising({ rules: [], target: storefront }))).toBe(true);
    expect(Result.isFailure(validateTenant({ revisionId, target: tenant }))).toBe(true);
    expect(Result.isFailure(validateStorefront({ revisionId, target: storefront }))).toBe(true);
    expect(Result.isFailure(activateTenant({ operation: reset }))).toBe(true);
    expect(Result.isFailure(activateStorefront({ operation: reset, storefrontAppId: 'web-cz' }))).toBe(true);
    expect(Result.isSuccess(validateTenant({ expectedGeneration: 0, revisionId, target: tenant }))).toBe(true);
    expect(Result.isSuccess(validateStorefront({ expectedGeneration: 0, revisionId, target: storefront }))).toBe(true);
    expect(Result.isFailure(validateTenant({ expectedGeneration: -1, revisionId, target: tenant }))).toBe(true);
    expect(
      Result.isFailure(validateTenant({ expectedGeneration: 0, revisionId: revisionId.toUpperCase(), target: tenant })),
    ).toBe(true);
  });

  it('admits 200 real changes or rules but not 201', () => {
    const draft = { expectedDraftVersion: 5, target: storefront };
    const atLimit = { length: 200 };
    const overLimit = { length: 201 };
    const changes = Array.from(atLimit, (_, index) => change(index));
    const rules = Array.from(atLimit, (_, index) => rule(index));
    expect(Result.isSuccess(saveStorefrontLexicon({ ...draft, changes }))).toBe(true);
    expect(Result.isSuccess(saveStorefrontMerchandising({ ...draft, rules }))).toBe(true);
    expect(
      Result.isFailure(
        saveStorefrontLexicon({ ...draft, changes: Array.from(overLimit, (_, index) => change(index)) }),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        saveStorefrontMerchandising({ ...draft, rules: Array.from(overLimit, (_, index) => rule(index)) }),
      ),
    ).toBe(true);
  });

  it('rejects conflicting lexicon edits and duplicate merchandising IDs', () => {
    const draft = { expectedDraftVersion: 5, target: storefront };
    const add = change(0);
    const { ruleId } = add.rule;
    const retire = { kind: 'RETIRE', ruleId };
    const suppress = { kind: 'SUPPRESS', ruleId };
    expect(Result.isFailure(saveStorefrontLexicon({ ...draft, changes: [add, add] }))).toBe(true);
    expect(Result.isFailure(saveStorefrontLexicon({ ...draft, changes: [add, suppress] }))).toBe(true);
    expect(Result.isSuccess(saveStorefrontLexicon({ ...draft, changes: [add, retire] }))).toBe(true);
    expect(Result.isSuccess(saveStorefrontLexicon({ ...draft, changes: [retire, add] }))).toBe(true);
    const boost = rule(0);
    expect(Result.isFailure(saveStorefrontMerchandising({ ...draft, rules: [boost, { ...boost, priority: 1 }] }))).toBe(
      true,
    );
  });

  it('rejects authored IDs that JSONB cannot store', () => {
    const draft = { expectedDraftVersion: 5, target: storefront };
    const add = change(0);
    const boost = rule(0);
    for (const id of ['rule\u0000id', 'rule\uD800id']) {
      expect(
        Result.isFailure(saveStorefrontLexicon({ ...draft, changes: [{ ...add, rule: { ...add.rule, ruleId: id } }] })),
      ).toBe(true);
      expect(Result.isFailure(saveStorefrontMerchandising({ ...draft, rules: [{ ...boost, id }] }))).toBe(true);
    }
  });

  it('shares three activation intents but reserves defaults adoption for the Tenant', () => {
    const operations = [
      { kind: 'ACTIVATE', revisionId, validationId },
      { activationId, kind: 'ROLLBACK', validationId },
      reset,
    ];
    for (const operation of operations) {
      const payload = { expectedGeneration: 3, operation };
      expect(Result.isSuccess(activateTenant(payload))).toBe(true);
      expect(Result.isSuccess(activateStorefront({ ...payload, storefrontAppId: 'web-cz' }))).toBe(true);
    }
    const adoption = {
      expectedGeneration: 3,
      operation: { kind: 'ADOPT_DEFAULTS', validationId, version: 'ontos-commerce-search-defaults-v1' },
    };
    expect(Result.isSuccess(activateTenant(adoption))).toBe(true);
    expect(Result.isFailure(activateStorefront({ ...adoption, storefrontAppId: 'web-cz' }))).toBe(true);
    expect(Result.isFailure(activateStorefront({ expectedGeneration: 3, operation: reset }))).toBe(true);
    expect(Result.isFailure(activateTenant({ expectedGeneration: 3, operation: { kind: 'PUBLISH' } }))).toBe(true);
    expect(
      Result.isFailure(activateTenant({ expectedGeneration: 3, operation: { kind: 'ACTIVATE', revisionId } })),
    ).toBe(true);
    for (const extra of [{ revisionId }, { validationId }]) {
      const payload = { expectedGeneration: 3, operation: { ...reset, ...extra } };
      expect(Result.isFailure(activateTenant(payload))).toBe(true);
      expect(Result.isFailure(activateStorefront({ ...payload, storefrontAppId: 'web-cz' }))).toBe(true);
    }
    for (const version of ['', ' padded ', 'v'.repeat(201), 'v\u0000', 'v\uD800']) {
      expect(Result.isFailure(activateTenant({ ...adoption, operation: { ...adoption.operation, version } }))).toBe(
        true,
      );
    }
  });

  it('reports blocked validations with the recorded revision and generation', () => {
    const decode = Schema.decodeUnknownResult(ValidateSearchConfigurationResultSchema, strict);
    const prose = 'Required language analyzer is not ready';
    const unknownCode = 'NOT_A_VALIDATION_CODE';
    const result = {
      observedGeneration: 3,
      outcome: 'BLOCKED',
      problems: ['PROFILE_GENERATION_REQUIRED'],
      revisionId,
      validationId,
      warnings: [],
    };
    const ready = { ...result, outcome: 'READY', problems: [] };
    for (const problem of ['CAPABILITY_NOT_INSTALLED', 'PROFILE_GENERATION_REQUIRED', 'UNSUPPORTED_SORT']) {
      const blocked = { ...result, problems: [problem] };
      expect(decode(blocked)).toEqual(Result.succeed(blocked));
      expect(Result.isFailure(decode({ ...ready, warnings: [problem] }))).toBe(true);
    }
    expect(decode(ready)).toEqual(Result.succeed(ready));
    expect(Result.isFailure(decode({ ...result, outcome: 'READY' }))).toBe(true);
    expect(Result.isFailure(decode({ ...result, problems: [] }))).toBe(true);
    expect(Result.isFailure(decode({ ...result, outcome: 'ACTIVE' }))).toBe(true);
    for (const invalid of [prose, unknownCode]) {
      expect(Result.isFailure(decode({ ...result, problems: [invalid] }))).toBe(true);
      expect(Result.isFailure(decode({ ...result, warnings: [invalid] }))).toBe(true);
      expect(Result.isFailure(decode({ ...ready, warnings: [invalid] }))).toBe(true);
    }
  });
});
