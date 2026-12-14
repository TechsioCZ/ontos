import { isDeepStrictEqual } from 'node:util';

const nativeId = (id) => typeof id === 'string' && /^[a-zA-Z0-9]{22}$/.test(id);
export const host = 'outbox-worker-host';
export const internal = ['migrator', 'spicedb', host];

// Impact orders the pushes. Only reviewed intent units (plus the three internal services) run.
export function installationOrder(plan, placement) {
  const { setups, units, sha } = plan;
  const ids = setups.map((setup) => placement.services[setup]);
  const selected = new Set(units.map((unit) => unit.setup));
  if (
    !/^[a-f0-9]{40}$/.test(sha) ||
    placement.sha !== sha ||
    !nativeId(placement.projectId) ||
    setups[0] !== 'migrator' ||
    setups[1] !== 'spicedb' ||
    setups.at(-2) !== host ||
    setups.at(-1) !== 'shellsuperapp' ||
    units.at(-1)?.id !== 'shell-super-app' ||
    units.length !== placement.targets.length ||
    selected.size !== units.length ||
    !ids.every(nativeId) ||
    new Set(ids).size !== setups.length
  )
    throw new Error('Invalid main service plan or placement');
  for (const { id, setup, path } of units) {
    const shell = id === 'shell-super-app';
    const target = placement.targets.find((entry) => entry.setup === setup);
    if (
      !/^[a-z][a-z0-9-]*$/.test(id) ||
      setup !== (shell ? 'shellsuperapp' : id) ||
      path !== `${shell ? 'apps' : 'verticals'}/${id}` ||
      internal.includes(setup) ||
      !setups.includes(setup) ||
      !target ||
      target.serviceId !== placement.services[setup]
    )
      throw new Error('Release unit is not bound to its registered placement');
  }
  return setups.filter((setup) => internal.includes(setup) || selected.has(setup));
}

export function assertInventory(plan, placement, live, list, fresh, witnessed = {}) {
  if (
    live.sha !== placement.sha ||
    live.projectId !== placement.projectId ||
    !isDeepStrictEqual(live.services, placement.services) ||
    !isDeepStrictEqual(live.targets, placement.targets)
  ) {
    throw new Error('Main placement changed after inspection');
  }
  const order = installationOrder(plan, placement);
  for (const setup of plan.setups) {
    const stack = list.find((service) => service.id === placement.services[setup]);
    if (stack?.name !== setup.replaceAll('-', '') || stack.projectId !== placement.projectId) {
      throw new Error('Main service identity changed');
    }
    if (setup === 'migrator') {
      if (!['READY_TO_DEPLOY', 'STOPPED'].includes(stack.status)) throw new Error('Migrator is not quiescent');
      continue;
    }
    if (Object.hasOwn(witnessed, setup)) {
      const receipt = witnessed[setup];
      assertReceipt(receipt, placement, setup);
      if (
        !order.includes(setup) ||
        stack.status !== 'ACTIVE' ||
        stack.activeAppVersion?.id !== receipt.nativeVersion.id
      )
        throw new Error('Witnessed service version changed');
      continue;
    }
    if (stack.status === 'READY_TO_DEPLOY' && !stack.activeAppVersion) continue;
    // A retired module must stay inactive until a reviewed release selects it again.
    const moduleSlot = !internal.includes(setup) && setup !== 'shellsuperapp';
    if (fresh === false && moduleSlot && stack.status === 'STOPPED') continue;
    if (!fresh && order.includes(setup) && stack.status === 'ACTIVE') continue;
    throw new Error('Unaccounted executable in the isolated main project');
  }
}

// Recovery can materialize only native input documents and an ordered prefix of
// witnessed receipts. No provider configuration, arbitrary filenames or runner paths.
export function receiptName(setup) {
  return internal.includes(setup)
    ? `install-${setup}`
    : `${setup === 'shellsuperapp' ? 'shell-super-app' : setup}.receipt`;
}

export const releaseDocuments = (plan) => [
  'baseline',
  'selection',
  'candidate',
  'migration',
  ...plan.units.map((unit) => `${unit.id}.assets`),
];

export function restoredInputs(progress, plan, placement, run) {
  const { files, target, baselineRevision } = progress;
  const order = installationOrder(plan, placement).slice(1);
  if (
    progress.run !== run ||
    progress.sha !== plan.sha ||
    (files.baseline === null ? null : files.baseline.composition.revision) !== baselineRevision ||
    files.candidate.baseline.revision !== baselineRevision ||
    !/^[a-f0-9]{64}$/.test(target.revision)
  )
    throw new Error('Wrong MAIN recovery inputs');
  assertMigration(
    files.migration,
    { sha: plan.sha, projectId: placement.projectId, baselineRevision, targetRevision: target.revision },
    placement,
  );
  const allowed = releaseDocuments(plan);
  const witnessed = {};
  for (const setup of order) {
    const name = receiptName(setup);
    if (!Object.hasOwn(files, name)) break;
    assertReceipt(files[name], placement, setup);
    witnessed[setup] = files[name];
    allowed.push(name);
  }
  if (
    !Object.hasOwn(witnessed, 'spicedb') ||
    allowed.length !== Object.keys(files).length ||
    !allowed.every((name) => Object.hasOwn(files, name))
  )
    throw new Error('Incomplete or unexpected MAIN recovery files');
  return { documents: { ...files, 'expected-composition': target }, witnessed };
}

export function assertReceipt(receipt, placement, setup) {
  const version = receipt?.nativeVersion;
  if (
    receipt?.sourceEvidence?.kind !== 'witnessed-clean-git-push' ||
    receipt.sourceEvidence.sourceRevision !== placement.sha ||
    !nativeId(version?.id) ||
    version.projectId !== placement.projectId ||
    version.serviceStackId !== placement.services[setup] ||
    version.status !== 'ACTIVE' ||
    !Number.isSafeInteger(version.sequence)
  ) {
    throw new Error('Missing or mismatched witnessed service receipt');
  }
}

export function pushArgs(placement, setup, yamlPath) {
  if (!internal.includes(setup)) throw new Error('Public units require immutable Node deployment');
  return [
    'push',
    '--working-dir',
    '.',
    '--zerops-yaml-path',
    yamlPath,
    '--workspace-state',
    'clean',
    '--deploy-git-folder',
    '--project-id',
    placement.projectId,
    '--service-id',
    placement.services[setup],
    '--setup',
    setup,
    '--version-name',
    placement.sha,
  ];
}

export function assertMigration(record, identity, placement) {
  const { mode, migrator, ...observed } = record;
  if (!isDeepStrictEqual(observed, identity) || !['none', 'migrate', 'verify-only'].includes(mode)) {
    throw new Error('Migration is not bound to this main push, baseline and target');
  }
  if (mode === 'none') {
    if (identity.baselineRevision === null || migrator !== undefined) throw new Error('Invalid no-migration record');
  } else {
    assertReceipt(migrator, placement, 'migrator');
  }
}

export function internalRecipe(recipes, setup, sha, witness) {
  const matches = recipes.filter((recipe) => recipe.setup === setup);
  if (!internal.includes(setup) || matches.length !== 1 || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error('Expected one exact internal recipe');
  }
  const recipe = structuredClone(matches[0]);
  recipe.build.buildCommands = [`test "$(git rev-parse HEAD)" = '${sha}'`, ...(recipe.build.buildCommands ?? [])];
  if (setup === 'migrator') {
    const prefix = `sh -c 'cd app && PATH="$PWD/.zerops/node/bin:$PATH" exec node `;
    if (
      !/^[a-f0-9]{64}$/.test(witness) ||
      recipe.run.envVariables?.ONTOS_MIGRATION_VERIFY_ONLY !== 'true' ||
      recipe.run.start !== `${prefix}scripts/run-zerops-migrator.mjs'`
    ) {
      throw new Error('Expected a verification-only native migrator');
    }
    recipe.build.buildCommands.push('cp .github/scripts/zerops-main-install-lock.mjs app/scripts/');
    // Even a delayed provider start must never be able to enter the native DDL branch.
    recipe.run.start = `sh -c 'cd app && .zerops/node/bin/node scripts/zerops-main-install-lock.mjs ${witness} && PATH="$PWD/.zerops/node/bin:$PATH" exec node scripts/run-zerops-migrator.mjs --verify-only'`;
  }
  return recipe;
}
