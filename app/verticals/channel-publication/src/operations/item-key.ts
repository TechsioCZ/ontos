import { Schema } from 'effect';

/** The identity key of one item of a target, as a builder reports it and a configuration entry names it. */
export const ItemKeySchema = Schema.String.pipe(Schema.brand('PublicationItemKey'));

/** The subject a configuration entry or an invalidation signal names, as it is stored. */
export const SubjectKeySchema = Schema.String.pipe(Schema.brand('PublicationSubjectKey'));
