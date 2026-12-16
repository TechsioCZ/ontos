import { Schema } from 'effect';

/*
 * What the harness hands the composed browser project: the deployments that are up, the addresses it published for
 * them and the values no browser may ever be sent. The file is written to a temporary directory for one run and holds
 * the run's secrets, so it is never part of the evidence.
 */

export const BrowserInputSchema = Schema.Struct({
  canaries: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
  deployments: Schema.Array(Schema.Struct({ hosts: Schema.Array(Schema.String), id: Schema.String, port: Schema.Int })),
  pages: Schema.Array(
    Schema.Struct({
      deployment: Schema.String,
      host: Schema.String,
      language: Schema.String,
      path: Schema.String,
      state: Schema.String,
    }),
  ),
  textPages: Schema.Array(
    Schema.Struct({
      deployment: Schema.String,
      host: Schema.String,
      key: Schema.String,
      language: Schema.String,
      path: Schema.String,
    }),
  ),
});
export type BrowserInput = typeof BrowserInputSchema.Type;

export const BrowserInputJson = Schema.fromJsonString(BrowserInputSchema);

/** The environment variable that names the input file. */
export const BROWSER_INPUT_VARIABLE = 'ONTOS_STOREFRONT_COMPOSED_INPUT';
