// The AKROS search rules: synonyms, and misspellings with their correction. Every change is saved by itself and is what
// both AKROS e-shops search by, so there is no draft of the list to activate.
import { EmptyState, SectionCard } from '@app/admin-ui';
import { FormInput, FormTextarea, RadioGroup } from '@app/admin-ui/form-controls';
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import { akrosSearchRulesOf } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { StorefrontCatalogSettings } from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  isUsableSearchRule,
  MAX_SEARCH_ALIASES,
  MAX_SEARCH_RULES,
  SearchRuleSchema,
  searchRulesProblem,
} from '@app/merchandise-storefront-contracts/search-rules';
import type { SearchRule } from '@app/merchandise-storefront-contracts/search-rules';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { useToast } from '@techsio/ui-kit/molecules/toast';
import { Effect, Equal, Option, Schema } from 'effect';
import { useState } from 'react';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { DialogFrame } from './dialog-frame.tsx';
import { useMarketText } from './market-ui.tsx';
import { refreshAll, saveSearchRules } from './page-data.ts';
import type { WriteFailure } from './page-data.ts';

const kinds = ['EQUIVALENT', 'ONE_WAY'] as const;
const isKind = Schema.is(Schema.Literals(kinds));

interface RuleForm {
  readonly from: string;
  readonly kind: (typeof kinds)[number];
  /** One term per line: a comma belongs to a size such as „4,5“. */
  readonly terms: string;
  readonly to: string;
}
const emptyForm: RuleForm = { from: '', kind: 'EQUIVALENT', terms: '', to: '' };
const formOf = (rule: SearchRule): RuleForm =>
  rule.kind === 'EQUIVALENT'
    ? { ...emptyForm, terms: rule.terms.join('\n') }
    : { ...emptyForm, from: rule.from, kind: rule.kind, to: rule.to };
const decodeRule = Schema.decodeUnknownOption(SearchRuleSchema);
const ruleOf = ({ from, kind, terms, to }: RuleForm) =>
  decodeRule(
    kind === 'EQUIVALENT'
      ? { kind, terms: terms.split('\n').filter((term) => term.trim() !== '') }
      : { from, kind, to },
  ).pipe(Option.filter(isUsableSearchRule));

const describeRule = (rule: SearchRule) =>
  rule.kind === 'EQUIVALENT' ? rule.terms.join(' = ') : `${rule.from} → ${rule.to}`;

const LIMITS = { aliases: MAX_SEARCH_ALIASES, rules: MAX_SEARCH_RULES } as const;

/** Why the form cannot be saved: the rule itself, or the list it would make. */
type Problem = 'rule' | NonNullable<ReturnType<typeof searchRulesProblem>>;

/** The open dialog; `rule` is the rule it changes, absent for a new one. */
type Opened =
  | { readonly form: RuleForm; readonly kind: 'edit'; readonly rule?: SearchRule }
  | { readonly kind: 'remove'; readonly rule: SearchRule };

const RuleFields = ({
  busy,
  form,
  onChange,
  problem,
}: {
  readonly busy: boolean;
  readonly form: RuleForm;
  readonly onChange: (form: RuleForm) => void;
  readonly problem: Problem | null;
}) => {
  const { text } = useMarketText();
  const status = problem === null ? 'default' : 'error';
  const help = (ruleHelp: string, ruleError: string) => {
    if (problem === null) {
      return text(ruleHelp);
    }
    return problem === 'rule' ? text(ruleError) : text(`searchRules.problems.${problem}`, LIMITS);
  };
  return (
    <>
      <RadioGroup
        disabled={busy}
        name="search-rule-kind"
        onValueChange={(kind) => {
          if (isKind(kind)) {
            onChange({ ...form, kind });
          }
        }}
        value={form.kind}
      >
        <RadioGroup.Label>{text('searchRules.kind')}</RadioGroup.Label>
        <RadioGroup.ItemGroup>
          {kinds.map((kind) => (
            <RadioGroup.Item key={kind} value={kind}>
              <RadioGroup.ItemHiddenInput />
              <RadioGroup.ItemControl />
              <RadioGroup.ItemText>{text(`searchRules.kinds.${kind}`)}</RadioGroup.ItemText>
            </RadioGroup.Item>
          ))}
        </RadioGroup.ItemGroup>
      </RadioGroup>
      {form.kind === 'EQUIVALENT' ? (
        <FormTextarea
          disabled={busy}
          helpText={help('searchRules.termsHelp', 'searchRules.termsError')}
          id="search-rule-terms"
          label={text('searchRules.terms')}
          name="search-rule-terms"
          onChange={(event) => onChange({ ...form, terms: event.currentTarget.value })}
          required
          validateStatus={status}
          value={form.terms}
        />
      ) : (
        <>
          <FormInput
            disabled={busy}
            id="search-rule-from"
            label={text('searchRules.from')}
            name="search-rule-from"
            onChange={(event) => onChange({ ...form, from: event.currentTarget.value })}
            required
            validateStatus={status}
            value={form.from}
          />
          <FormInput
            disabled={busy}
            helpText={help('searchRules.correctionHelp', 'searchRules.correctionError')}
            id="search-rule-to"
            label={text('searchRules.to')}
            name="search-rule-to"
            onChange={(event) => onChange({ ...form, to: event.currentTarget.value })}
            required
            validateStatus={status}
            value={form.to}
          />
        </>
      )}
    </>
  );
};

export const SearchRulesSection = ({
  refresh,
  settings,
}: {
  readonly refresh: Effect.Effect<void>;
  readonly settings: {
    readonly canManageCatalog?: boolean;
    readonly revision: number;
    readonly storefrontCatalogSettings?: StorefrontCatalogSettings;
  };
}) => {
  const { text } = useMarketText();
  const toaster = useToast();
  const [opened, setOpened] = useState<Opened | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const catalog = settings.storefrontCatalogSettings ?? {};
  const rules = akrosSearchRulesOf(catalog);
  const canManage = settings.canManageCatalog === true;
  const open = (next: Opened | null) => {
    setFailure(null);
    setProblem(null);
    setOpened(next);
  };
  const save = (next: readonly SearchRule[], saved: string) => {
    setBusy(true);
    setFailure(null);
    void browserRuntime.runPromise(
      saveSearchRules(catalog, next, settings.revision).pipe(
        Effect.tap((outcome) =>
          Effect.sync(() => {
            setBusy(false);
            // Also after a conflict: the dialog stays open, and its next save goes out over the current list.
            refreshAll(refresh);
            if (outcome.ok) {
              open(null);
              const proposed = Schema.is(ActionProposalAcceptedSchema)(outcome.value);
              toaster.create({
                title: text(proposed ? 'searchRules.proposed' : saved),
                type: proposed ? 'warning' : 'success',
              });
            } else {
              setFailure(outcome.reason);
            }
          }),
        ),
      ),
    );
  };
  const confirm = () => {
    if (opened?.kind === 'remove') {
      save(
        rules.filter((rule) => !Equal.equals(rule, opened.rule)),
        'searchRules.removed',
      );
      return;
    }
    const rule = opened === null ? Option.none() : ruleOf(opened.form);
    if (Option.isNone(rule)) {
      setProblem('rule');
      return;
    }
    const replaced = rules.findIndex((entry) => Equal.equals(entry, opened?.rule));
    const next = replaced === -1 ? [...rules, rule.value] : rules.with(replaced, rule.value);
    const refused = searchRulesProblem(next);
    if (refused !== undefined) {
      setProblem(refused);
      return;
    }
    save(next, 'searchRules.saved');
  };
  return (
    <SectionCard
      actions={
        canManage && (
          <Button onClick={() => open({ form: emptyForm, kind: 'edit' })} severity="primary" size="sm">
            {text('searchRules.add')}
          </Button>
        )
      }
      title={text('searchRules.title')}
    >
      <p className="text-fg-secondary text-sm">{text('searchRules.description')}</p>
      {rules.length === 0 ? (
        <EmptyState description={text('searchRules.emptyHelp')} title={text('searchRules.empty')} />
      ) : (
        <ul className="divide-y divide-border-primary/60">
          {rules.map((rule) => (
            <li
              className="flex flex-wrap items-center justify-between gap-150 py-100"
              key={`${rule.kind}:${describeRule(rule)}`}
            >
              <span className="flex min-w-0 flex-wrap items-center gap-100">
                <Badge severity="neutral" size="sm">
                  {text(`searchRules.kinds.${rule.kind}`)}
                </Badge>
                <span className="font-medium">{describeRule(rule)}</span>
              </span>
              {canManage && (
                <span className="flex gap-100">
                  <Button
                    appearance="outline"
                    aria-label={text('searchRules.editOne', { rule: describeRule(rule) })}
                    onClick={() => open({ form: formOf(rule), kind: 'edit', rule })}
                    severity="secondary"
                    size="sm"
                  >
                    {text('searchRules.edit')}
                  </Button>
                  <Button
                    appearance="outline"
                    aria-label={text('searchRules.removeOne', { rule: describeRule(rule) })}
                    onClick={() => open({ kind: 'remove', rule })}
                    severity="secondary"
                    size="sm"
                  >
                    {text('searchRules.remove')}
                  </Button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {opened?.kind === 'edit' && (
        <DialogFrame
          busy={busy}
          confirmLabel={text('searchRules.save')}
          confirmVariant="primary"
          failure={failure}
          onClose={() => open(null)}
          onConfirm={confirm}
          title={text(opened.rule === undefined ? 'searchRules.addTitle' : 'searchRules.editTitle')}
        >
          <RuleFields
            busy={busy}
            form={opened.form}
            onChange={(form) => {
              setProblem(null);
              setOpened({ ...opened, form });
            }}
            problem={problem}
          />
        </DialogFrame>
      )}
      {opened?.kind === 'remove' && (
        <DialogFrame
          busy={busy}
          confirmLabel={text('searchRules.removeConfirm')}
          confirmVariant="danger"
          description={text('searchRules.removeDescription', { rule: describeRule(opened.rule) })}
          failure={failure}
          onClose={() => open(null)}
          onConfirm={confirm}
          title={text('searchRules.removeTitle')}
        />
      )}
    </SectionCard>
  );
};
