import { Config, Option } from 'effect';

/** A variable as the deployment states it: absent, empty or a `${...}` reference the platform left counts as unset. */
export const statedConfig = (variable: string) =>
  Config.option(Config.String(variable)).pipe(
    Config.map(Option.filter((value) => value !== '' && !value.startsWith('${'))),
  );
