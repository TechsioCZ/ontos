import { Config, Effect, Layer, Schema } from 'effect';

import {
  AuthoritativePrivacyRetentionRuleVersionSchema,
  RetentionRuleAuthorityResolutionSchema,
} from '../../shared/domain/privacy-retention-rule.ts';
import { PrivacyActionRejected } from './privacy-action-rejected.ts';
import {
  RetentionRuleGovernanceAuthority,
  retentionRuleGovernanceAuthorityUnavailable,
} from './retention-rule-governance-authority.ts';
import type { RetentionRuleGovernanceAuthorityService } from './retention-rule-governance-authority.ts';

/*
 * The rule versions a Controller and its Retention Rule Authority approved, stated by the deployment's operator for the
 * exact Tenant and Legal Entity (#586, #587). It is operator data: nothing here states a period, a disposition or an
 * approval of its own, and without an entry there is no governance, so no rule can be recorded.
 */

export const RETENTION_RULE_APPROVALS_KEY = 'ONTOS_PRIVACY_RETENTION_RULE_APPROVALS';

const RetentionRuleApprovalSchema = Schema.Struct({
  legalEntityId: RetentionRuleAuthorityResolutionSchema.fields.legalEntityId,
  rule: AuthoritativePrivacyRetentionRuleVersionSchema,
  tenantId: RetentionRuleAuthorityResolutionSchema.fields.tenantId,
});

const configuredApprovals = Config.schema(
  Schema.fromJsonString(Schema.Array(RetentionRuleApprovalSchema).check(Schema.isMaxLength(4096))),
  RETENTION_RULE_APPROVALS_KEY,
).pipe(Config.withDefault([]));

const unreadable = () =>
  new PrivacyActionRejected({
    code: 'privacy_action_rejected',
    reason: 'Authoritative Retention Rule governance is unavailable',
  });

/** Retroactive approval has no source yet and stays unavailable, so only prospective rules can be recorded. */
export const retentionRuleGovernanceAuthorityFromApprovals: RetentionRuleGovernanceAuthorityService = {
  resolveRetroactiveApproval: retentionRuleGovernanceAuthorityUnavailable.resolveRetroactiveApproval,
  resolveRule: Effect.fn('RetentionRuleApprovals.resolveRule')(function* resolveApprovedRule(context) {
    const approvals = yield* configuredApprovals.pipe(Effect.catchTag('ConfigError', () => Effect.fail(unreadable())));
    const stated = approvals.filter(
      (approval) =>
        approval.tenantId === context.tenantId &&
        approval.legalEntityId === context.legalEntityId &&
        approval.rule.ruleRef === context.request.ruleRef &&
        approval.rule.ruleVersion === context.request.ruleVersion,
    );
    const [approval] = stated;
    if (approval === undefined) {
      return yield* unreadable();
    }
    return {
      asOf: context.asOf,
      legalEntityId: approval.legalEntityId,
      rule: approval.rule,
      // Two statements of one version contradict each other; the Action refuses anything but `CURRENT`.
      status: stated.length === 1 ? ('CURRENT' as const) : ('CONFLICT' as const),
      tenantId: approval.tenantId,
    };
  }),
};

export const RetentionRuleGovernanceAuthorityFromApprovalsLive = Layer.succeed(
  RetentionRuleGovernanceAuthority,
  retentionRuleGovernanceAuthorityFromApprovals,
);
