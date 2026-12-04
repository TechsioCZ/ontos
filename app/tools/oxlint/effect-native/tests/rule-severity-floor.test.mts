import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import core from 'ultracite/oxlint/core';
import { selectJsPlugins } from 'ultracite/oxlint/js-plugins';
import react from 'ultracite/oxlint/react';

import plugin from '../index.ts';
import { appRoot } from './oxlint.mts';

const SeveritySchema = Schema.Literals(['allow', 'deny', 'error', 'off', 'warn', 0, 1, 2]);
const RuleSettingSchema = Schema.Union([
  SeveritySchema,
  Schema.TupleWithRest(Schema.Tuple([SeveritySchema]), [Schema.Json]),
]);
type RuleSetting = typeof RuleSettingSchema.Type;
const RuleSettingsSchema = Schema.Record(Schema.String, RuleSettingSchema);

// effective-oxlint-policy.test.mts proves this snapshot equals the resolved policy, so a lowered rule
// cannot pass by refreshing the snapshot: this floor reads the same resolved rules.
const resolvedRules = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ config: Schema.Struct({ rules: RuleSettingsSchema }) })),
)(readFileSync(path.join(appRoot, 'quality-audit/effective-oxlint-policy.json'), 'utf-8')).config.rules;

const isSeverity = Schema.is(SeveritySchema);
const strength = (setting: RuleSetting | undefined): number => {
  const value = setting === undefined || isSeverity(setting) ? setting : setting[0];
  if (value === 'error' || value === 'deny' || value === 2) {
    return 2;
  }
  return value === 'warn' || value === 1 ? 1 : 0;
};
// Oxlint prints native plugin prefixes with underscores and the ESLint core rules without a prefix.
const resolvedName = (rule: string): string =>
  rule
    .replace(/^eslint\//u, '')
    .replace(/^jsx-a11y\//u, 'jsx_a11y/')
    .replace(/^react-perf\//u, 'react_perf/');

// Each is turned off at the root of oxlint.config.ts with its reason beside it, except the two Sonar
// return and optional rules, which `semanticLintOxlintRules` replaces with its own checks.
const rootPresetExceptions = [
  'github/array-foreach',
  'require-await',
  'sonarjs/cognitive-complexity',
  'sonarjs/expression-complexity',
  'sonarjs/function-name',
  'sonarjs/max-union-size',
  'sonarjs/no-inconsistent-returns',
  'sonarjs/no-redundant-jump',
  'sonarjs/no-redundant-optional',
  'sonarjs/shorthand-property-grouping',
  'typescript/no-unnecessary-type-parameters',
  'typescript/use-unknown-in-catch-callback-variable',
  'unicorn/throw-new-error',
];

it('configures every effect-native rule at error at the root', () => {
  const weaker = Object.keys(plugin.rules)
    .map((rule) => `effect-native/${rule}`)
    .filter((rule) => strength(resolvedRules[rule]) < 2);
  expect(weaker).toEqual([]);
});

it('lowers no preset rule at the root beyond the named exceptions', () => {
  const presetRules = [core, react, selectJsPlugins(['github', 'sonarjs', 'react-doctor'])].flatMap((preset) =>
    Object.entries(Schema.decodeUnknownSync(RuleSettingsSchema)(preset.rules ?? {})),
  );
  const weaker = presetRules
    .filter(([rule, setting]) => strength(resolvedRules[resolvedName(rule)]) < strength(setting))
    .map(([rule]) => resolvedName(rule))
    .toSorted();
  expect(weaker).toEqual(rootPresetExceptions);
});
