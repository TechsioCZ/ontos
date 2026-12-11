import { Schema } from 'effect';

export class RestartRequired extends Schema.TaggedError<RestartRequired>()('RestartRequired', {}) {}
