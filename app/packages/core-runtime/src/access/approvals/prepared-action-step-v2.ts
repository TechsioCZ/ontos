import { Schema } from 'effect';

/** Private state of an original Core-prepared continuation. Object copies have no private state. */
export class PreparedActionStepV2<Value> {
  readonly #value: Value;

  readonly #issuer: symbol | undefined;
  constructor(value: Value, issuer?: symbol) {
    this.#issuer = issuer;
    this.#value = value;
    Object.freeze(this);
  }

  static read<Value>(step: PreparedActionStepV2<Value>, issuer?: symbol): Value | undefined {
    return Schema.is(Schema.instanceOf(PreparedActionStepV2))(step) && #value in step && step.#issuer === issuer
      ? step.#value
      : undefined;
  }
}

const proposing = Symbol('ActionApproval.proposing');
const executing = Symbol('ActionApproval.executing');
export const prepareProposalStep = <Value>(state: Value) => new PreparedActionStepV2(Object.freeze(state), proposing);
export const prepareExecutionStep = <Value>(state: Value) => new PreparedActionStepV2(Object.freeze(state), executing);
export const proposalImageState = <Value>(step: PreparedActionStepV2<Value>) =>
  PreparedActionStepV2.read(step, proposing);
export const approvedImageState = <Value>(step: PreparedActionStepV2<Value>) =>
  PreparedActionStepV2.read(step, executing);
