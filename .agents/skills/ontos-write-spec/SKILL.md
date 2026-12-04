---
name: ontos-write-spec
description: Research an OntOS feature, bug, or chore and create an implementation-ready Markdown plan or ticket under app/specs/ using the matching feature, bug, or chore format. Use when the user asks to plan, specify, ticket, or decompose OntOS work without implementing it or creating a GitHub issue.
---

# Write an OntOS Plan

Classify the request as one of:

- `Feature` — net-new user or product value;
- `Bug` — incorrect behavior that requires root-cause analysis and regression protection;
- `Chore` — maintenance, refactoring, tooling, documentation, or another bounded non-feature task.

Ask a question only when its answer would materially change scope, observable behavior, or architecture. Otherwise make the smallest conservative assumption and record it in `Notes`.

## Instructions

- Research the real code, tests, scripts, and ownership before planning. Do not invent APIs, files, or validation commands that research does not support.
- Create `app/specs/<type>-<short-kebab-description>.md` from the matching format below, replacing every `<placeholder>`. Do not overwrite an existing plan.
- Write one plan by default. Split only when the pieces can be implemented and validated independently; record dependencies and intended order.
- Put tests beside the behavior they prove in `Step by Step Tasks`, not all in a final step. Make the last task run the `Validation Commands`.
- When the work creates an artifact with a Codesmith generator, make running that generator the first implementation task. If business functionality needs a file type with no generator, record a blocking developer decision instead.
- For user-facing work, plan loading, empty, error, forbidden, validation, conflict, retry, accessibility, and responsive behavior as applicable.
- Stop after writing the plan: no application code, branch, commit, push, pull request, or GitHub issue.

## Feature Plan Format

```md
---
type: feature
status: planned
created: <YYYY-MM-DD>
---

# Feature: <feature name>

## Feature Description
<Describe the feature in detail, including its purpose and value to users.>

## User Story
As a <type of user>
I want to <action or goal>
So that <benefit or value>

## Problem Statement
<Clearly define the specific problem or opportunity this feature addresses.>

## Solution Statement
<Describe the proposed solution approach and how it solves the problem.>

## Relevant Files
Use these files to implement the feature:

- `<path>` — <why it is relevant>.

### New Files
- `<path>` — <purpose>. Omit this section when no new files are required.

## Implementation Plan

### Phase 1: Foundation
<Describe the foundational work needed before implementing the main feature.>

### Phase 2: Core Implementation
<Describe the main implementation work, including tests for each changed behavior.>

### Phase 3: Integration
<Describe how the feature integrates with existing functionality and boundaries.>

## Step by Step Tasks
### 1. <Task name>
- [ ] <Concrete task, affected paths, and expected result.>

<Add as many ordered tasks as necessary. Put test creation or updates beside the behavior they prove. Make the last task execute every Validation Command.>

## Testing Strategy

### Unit Tests
<Describe focused unit or component tests.>

### Integration Tests
<Describe cross-module, contract, runtime, or browser tests. Write "Not required" with a reason when omitted.>

### Edge Cases
- <Boundary or failure case to test.>

## Acceptance Criteria
- [ ] <Specific, observable, independently checkable criterion.>

## Validation Commands
Execute every command to validate the feature with zero regressions.

- `<exact repository-supported command>` — <what it validates>.

## Review Checklist
- [ ] Every acceptance criterion is satisfied.
- [ ] Tests cover every changed behavior and important failure path.
- [ ] No unrelated changes, dead code, or accidental API expansion remain.

## Notes
<List assumptions, risks, dependencies, deliberate tradeoffs, and future considerations. Write "None" when empty.>
```

## Bug Plan Format

```md
---
type: bug
status: planned
created: <YYYY-MM-DD>
---

# Bug: <bug name>

## Bug Description
<Describe symptoms and expected versus actual behavior.>

## Problem Statement
<Clearly define the specific problem that must be solved.>

## Solution Statement
<Describe the proposed surgical solution.>

## Steps to Reproduce
1. <Exact reproduction step, or explain why reproduction is currently unavailable.>

## Root Cause Analysis
<Explain the evidenced root cause. Distinguish verified facts from hypotheses.>

## Relevant Files
Use these files to fix the bug:

- `<path>` — <why it is relevant>.

### New Files
- `<path>` — <purpose>. Omit this section when no new files are required.

## Step by Step Tasks
### 1. <Task name>
- [ ] <Concrete task, affected paths, expected result, and regression test.>

<Use the minimum changes that fix the root cause. Make the last task execute every Validation Command.>

## Testing Strategy

### Regression Tests
<Describe tests that fail before the fix and pass afterward.>

### Integration or Runtime Tests
<Describe cross-boundary or browser verification. Write "Not required" with a reason when omitted.>

### Edge Cases
- <Related boundary or failure case.>

## Acceptance Criteria
- [ ] <Observable proof that the bug and its regression are resolved.>

## Validation Commands
Execute every command to validate the bug fix with zero regressions.

- `<exact reproduction or focused test command>` — <what it validates>.

## Review Checklist
- [ ] Every acceptance criterion is satisfied.
- [ ] The root cause, not only the symptom, is addressed.
- [ ] Tests cover the regression and important failure paths.
- [ ] No unrelated changes or speculative refactoring remain.

## Notes
<List assumptions, risks, dependencies, and follow-ups. Write "None" when empty.>
```

## Chore Plan Format

```md
---
type: chore
status: planned
created: <YYYY-MM-DD>
---

# Chore: <chore name>

## Chore Description
<Describe the chore in detail and why it is needed.>

## Relevant Files
Use these files to accomplish the chore:

- `<path>` — <why it is relevant>.

### New Files
- `<path>` — <purpose>. Omit this section when no new files are required.

## Step by Step Tasks
### 1. <Task name>
- [ ] <Concrete task, affected paths, and expected result.>

<Keep the plan simple, thorough, and precise. Add tests beside behavior changes. Make the last task execute every Validation Command.>

## Testing Strategy
<Describe tests to add or update. Write "No behavioral test changes required" with a reason only when the chore cannot change behavior.>

## Acceptance Criteria
- [ ] <Specific, observable criterion for completion.>

## Validation Commands
Execute every command to validate the chore with zero regressions.

- `<exact repository-supported command>` — <what it validates>.

## Review Checklist
- [ ] Every acceptance criterion is satisfied.
- [ ] Behavioral changes have tests.
- [ ] No unrelated changes, dead code, or accidental API expansion remain.

## Notes
<List assumptions, risks, dependencies, and follow-ups. Write "None" when empty.>
```

## Report

Return the path to each created plan in implementation order and identify any unresolved decision that blocks implementation.
