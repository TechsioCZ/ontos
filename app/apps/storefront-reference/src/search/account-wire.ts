import { Schema } from 'effect';
import { SearchAudienceSchema } from './search-wire.ts';

export const accountPath = '/search/account';
export const accountHeader = 'x-ontos-account';
export const AccountSchema = Schema.Struct({ audience: SearchAudienceSchema, companies: Schema.Array(Schema.String) });
export type Account = typeof AccountSchema.Type;
