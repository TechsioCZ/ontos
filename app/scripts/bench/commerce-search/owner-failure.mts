import { Schema } from 'effect';

/** A governed owner call was refused, unreachable or answered outside its declared success schema. */
export class BenchmarkOwnerFailure extends Schema.TaggedError<BenchmarkOwnerFailure>()('BenchmarkOwnerFailure', {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.path}: ${this.reason}`;
  }
}
