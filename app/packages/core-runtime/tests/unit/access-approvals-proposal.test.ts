import { Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { lapseProposal } from '../../src/access/approvals/lapse.ts';
import { propose, withdraw } from '../../src/access/approvals/proposal.ts';
import { ACCESS_MODEL_PARSE_OPTIONS, ProposalSchema } from '../../src/access/model.ts';
import {
  APPROVER_HOLDER,
  AT,
  BYSTANDER,
  DAY_MS,
  OTHER_SCOPE,
  REQUESTER,
  SCOPE,
  TENANT,
  agentId,
  agentOf,
  at,
  boundWitness,
  capabilityKey,
  commandDigest,
  criticalCapability,
  mandateOf,
  person,
  proposalId,
  proposalOf,
  proposeResult,
  requesterWitness,
  sensitiveCapability,
} from './access-approvals-fixtures.ts';

const refusalOf = (result: Result.Result<unknown, { readonly code: string }>): string =>
  Result.isFailure(result) ? result.failure.code : expect.unreachable('expected a refusal');

const accepted = <Value>(result: Result.Result<Value, { readonly code: string }>): Value =>
  Result.isFailure(result) ? expect.unreachable(`unexpected refusal: ${result.failure.code}`) : result.success;

it('proposes a pending command bound to the requester authority and the catalog tier', () => {
  const sensitive = proposalOf();
  expect(sensitive.status).toBe('pending');
  expect(sensitive.approval).toBeUndefined();
  expect(sensitive.commandDigest).toBe(commandDigest('1'.repeat(64)));
  // An unapproved proposal waits for a person on its own deadline, not the approval lifetime (R2-L7).
  expect(sensitive.expiresAt.getTime() - AT.getTime()).toBe(7 * DAY_MS);
  expect(sensitive.witnesses.map(({ holderId, purpose }) => ({ holderId, purpose }))).toStrictEqual([
    { holderId: REQUESTER, purpose: 'requester' },
    { holderId: REQUESTER, purpose: 'requester' },
  ]);
  const decoded = Schema.decodeUnknownResult(ProposalSchema, ACCESS_MODEL_PARSE_OPTIONS)(sensitive);
  expect(Result.isFailure(decoded) ? decoded.failure.message : 'accepted').toBe('accepted');

  // A critical proposal is not approved yet, so the one-hour approval clock has not started (R2-L7).
  const critical = proposalOf({ capability: criticalCapability() });
  expect(critical.expiresAt.getTime() - AT.getTime()).toBe(7 * DAY_MS);
});

it('distinguishes an ephemeral command from a declaration missing the propose mode', () => {
  expect(refusalOf(proposeResult({ capability: sensitiveCapability({ ephemeral: true }) }))).toBe(
    'ephemeral_not_proposable',
  );
  expect(refusalOf(proposeResult({ capability: sensitiveCapability({ modes: ['run'] }) }))).toBe(
    'capability_not_proposable',
  );
});

it('refuses an agent proposing an administrative command and accepts it from a person', () => {
  const administrative = sensitiveCapability({
    capabilityKey: capabilityKey('core.role.grant'),
    kind: 'admin',
  });
  expect(refusalOf(proposeResult({ capability: administrative, requester: agentOf(1, 4, 5) }))).toBe(
    'agent_cannot_propose',
  );
  expect(Result.isSuccess(proposeResult({ capability: administrative, requester: REQUESTER }))).toBe(true);
  const requester = agentOf(1, 4, 5);
  const agentProposal = proposalOf({ requester });
  expect(agentProposal.requester).toEqual(requester);
  expect(agentProposal.status).toBe('pending');
  // An agent's grants belong to the agent, not the person it represents.
  const holder = { _tag: 'Agent', agentId: agentId(4) };
  expect(agentProposal.witnesses.map(({ holderId }) => holderId)).toStrictEqual([holder, holder]);
});

it('requires the requester’s own authority in this scope and capability, collapsing duplicate witnesses', () => {
  const capability = sensitiveCapability();
  const offer = (requesterAuthority: readonly ReturnType<typeof requesterWitness>[]) =>
    propose({
      capability,
      commandDigest: commandDigest('1'.repeat(64)),
      now: AT,
      proposalId: proposalId(102),
      requester: REQUESTER,
      requesterAuthority,
      scopeId: SCOPE,
      tenantId: TENANT,
    });
  expect(refusalOf(offer([requesterWitness(11, 21, capabilityKey('finance.invoice.issue'))]))).toBe(
    'authority_witness_mismatch',
  );
  expect(refusalOf(offer([]))).toBe('requester_authority_missing');
  expect(refusalOf(offer([boundWitness({ assignment: 11, grant: 21, holderId: APPROVER_HOLDER })]))).toBe(
    'authority_witness_mismatch',
  );
  expect(refusalOf(offer([boundWitness({ assignment: 11, grant: 21, scopeId: OTHER_SCOPE })]))).toBe(
    'authority_witness_mismatch',
  );
  const own = requesterWitness(11, 21);
  const single = accepted(offer([own]));
  expect(single.witnesses).toHaveLength(1);
  expect(accepted(offer([own, own])).witnesses).toEqual(single.witnesses);
});

it('withdraws a pending proposal as rejected and an approved mandate as lapsed, keeping the approval', () => {
  const pending = proposalOf();
  const withdrawn = accepted(withdraw({ actor: REQUESTER, eligibility: 'requester', now: at(10), proposal: pending }));
  expect(withdrawn.status).toBe('rejected');
  expect(withdrawn.rejectedBy).toBe(person(1).principalId);
  expect(withdrawn.endedAt?.getTime()).toBe(at(10).getTime());
  expect(withdrawn.approval).toBeUndefined();

  const mandate = mandateOf();
  const withdrawnMandate = accepted(
    withdraw({ actor: REQUESTER, eligibility: 'requester', now: at(10, 30), proposal: mandate }),
  );
  // The model and the SQL trigger both refuse `approved → rejected`, so withdrawal lapses instead (O57).
  expect(withdrawnMandate.status).toBe('lapsed');
  expect(withdrawnMandate.approval).toStrictEqual(mandate.approval);
  expect(withdrawnMandate.endedAt?.getTime()).toBe(at(10, 30).getTime());
  const decoded = Schema.decodeUnknownResult(ProposalSchema, ACCESS_MODEL_PARSE_OPTIONS)(withdrawnMandate);
  expect(Result.isFailure(decoded) ? decoded.failure.message : 'accepted').toBe('accepted');

  // Only the holder withdraws as the requester; Core resolves the other grounds, never the caller.
  expect(refusalOf(withdraw({ actor: BYSTANDER, eligibility: 'requester', now: at(10), proposal: pending }))).toBe(
    'withdrawal_not_permitted',
  );
  expect(
    Result.isSuccess(withdraw({ actor: BYSTANDER, eligibility: 'administrator', now: at(10), proposal: pending })),
  ).toBe(true);
  // An agent never ends another holder's proposal, whatever ground it is offered.
  expect(
    refusalOf(withdraw({ actor: agentOf(1, 4, 5), eligibility: 'approver', now: at(10), proposal: pending })),
  ).toBe('withdrawal_by_agent_forbidden');
  expect(
    refusalOf(withdraw({ actor: agentOf(1, 4, 5), eligibility: 'administrator', now: at(10), proposal: pending })),
  ).toBe('withdrawal_by_agent_forbidden');
  // The requester's own agent withdraws the request it made itself (O35).
  const agentRequest = proposalOf({ requester: agentOf(1, 4, 5) });
  expect(
    accepted(withdraw({ actor: agentOf(1, 4, 5), eligibility: 'requester', now: at(10), proposal: agentRequest }))
      .status,
  ).toBe('rejected');

  const lapsed = lapseProposal({ now: at(11), proposal: mandate });
  expect(refusalOf(withdraw({ actor: REQUESTER, eligibility: 'administrator', now: at(12), proposal: lapsed }))).toBe(
    'proposal_not_withdrawable',
  );
});
