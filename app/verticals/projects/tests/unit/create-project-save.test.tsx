// @rstest-environment happy-dom
// The real create form, module copy, router guard and generated clients run against the owner's HTTP contracts.
import { requiredLabelFor, saveLabelsFor } from '@app/admin-ui';
import {
  acted,
  buttons,
  passFakeTime,
  settleOnFakeTimers,
  text,
  unmountAll,
  waitUntil,
} from '@app/admin-ui/testing/module-ui';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import type { AnyRouter } from '@modern-js/plugin-tanstack/runtime';
import { Effect, Layer, Option, Schema } from 'effect';
import { afterEach, beforeEach, expect, it, rstest } from 'effect-rstest';
import { createProjectActionSchemaErrorLive } from '../../api/create-project-action-problems.ts';
import { CreateProjectResultSchema } from '../../shared/actions/create-project.ts';
import type { CreateProjectPayloadSchema } from '../../shared/actions/create-project.ts';
import { CreateProjectActionApi } from '../../shared/apis/create-project-action.ts';
import type { CreateProjectActionCommitIndeterminateProblemSchema } from '../../shared/apis/create-project-action.ts';
import { ProjectOwnerCandidatesApi } from '../../shared/apis/project-owner-candidates.ts';
import { projectsI18nResources } from '../../src/i18n/resources.ts';
import { CreateProjectForm } from '../../src/routes/[lang]/projects/create-project/create-project-form.tsx';
import { moduleText, mountInRoute } from '../support/module-ui.ts';

const owner = { displayName: 'Jana', principalId: '00000000-0000-4000-8000-000000000021' };
const created = Schema.decodeUnknownSync(CreateProjectResultSchema)({
  createdAt: '2026-11-10T12:00:00.000Z',
  createdByPrincipalId: owner.principalId,
  lifecycleState: 'active',
  name: 'Nový web',
  ownerPrincipalId: owner.principalId,
  parentProjectId: null,
  prefix: 'WEB',
  projectId: '00000000-0000-4000-8000-000000000022',
  shortText: null,
  tenantId: '00000000-0000-4000-8000-000000000023',
});
const uncertain: typeof CreateProjectActionCommitIndeterminateProblemSchema.Type = {
  _tag: 'CreateProjectActionCommitIndeterminateProblem',
  detail: 'uncertain',
  invocationId: 'invocation-1',
  resolution: 'RESOLVE_COMMIT',
  retryCommand: false,
  status: 503,
  title: 'uncertain',
  type: 'about:blank',
};
const commands: { readonly key: string | undefined; readonly payload: typeof CreateProjectPayloadSchema.Encoded }[] =
  [];
let answer: Effect.Effect<typeof created, typeof uncertain> = Effect.succeed(created);
const OwnerActionApi = CreateProjectActionApi.prefix('/projects-api');
const OwnerCandidatesApi = ProjectOwnerCandidatesApi.prefix('/projects-api');
const network = browserNetwork(
  shellGatewayIssuer({ projects: '/projects-api' }).application,
  serveApi(
    OwnerActionApi,
    HttpApiBuilder.group(OwnerActionApi, 'createProjectAction', (group) =>
      group.handle('execute', ({ payload, request }) =>
        Effect.suspend(() => {
          commands.push({ key: request.headers['idempotency-key'], payload });
          return answer;
        }),
      ),
    ).pipe(Layer.provide(createProjectActionSchemaErrorLive)),
  ),
  serveApi(
    OwnerCandidatesApi,
    HttpApiBuilder.group(OwnerCandidatesApi, 'projectOwnerCandidates', (group) =>
      group.handle('execute', () => Effect.succeed({ candidates: [owner] })),
    ),
  ),
);

const labels = saveLabelsFor('cs');
const copy = moduleText('cs', projectsI18nResources);
const buttonNamed = (name: string): HTMLButtonElement => Option.getOrThrow(Option.fromNullishOr(buttons(name)[0]));
const field = (selector: string): HTMLInputElement =>
  Option.getOrThrow(Option.fromNullOr(document.querySelector<HTMLInputElement>(selector)));
const typeInto = (id: string, value: string) =>
  acted(() => {
    const input = field(`#${id}`);
    const prototype = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const mount = () =>
  mountInRoute(<CreateProjectForm />, {
    resources: projectsI18nResources,
    url: '/cs/projects/create-project',
  });

const expectBlocked = (router: AnyRouter) =>
  Effect.gen(function* blockedDeparture() {
    const previous = router.state.location.href;
    yield* acted(() => {
      void router.navigate({ to: '/cs/other' });
    });
    yield* waitUntil(() => buttons(labels.discard).length === 1);
    expect(router.state.location.href).toBe(previous);
    expect(buttons(labels.discard)).toHaveLength(1);
    yield* acted(() => buttonNamed(labels.stay).click());
    yield* waitUntil(() => buttons(labels.discard).length === 0);
  });
const expectAllowed = (router: AnyRouter, destination: string) =>
  Effect.gen(function* allowedDeparture() {
    yield* Effect.promise(() => router.navigate({ to: destination }));
    yield* waitUntil(() => router.state.location.href === destination);
    expect(router.state.location.href).toBe(destination);
    expect(buttons(labels.discard)).toHaveLength(0);
  });
const fill = Effect.gen(function* fillDraft() {
  yield* typeInto('project-name', 'Nový web');
  yield* typeInto('project-prefix', 'WEB');
  yield* acted(() => buttonNamed(copy('projects.pages.createProject.findOwners')).click());
  yield* waitUntil(() => document.querySelector(`input[value="${owner.principalId}"]`) !== null);
  yield* acted(() => field(`input[value="${owner.principalId}"]`).click());
});

beforeEach(() => {
  commands.length = 0;
  answer = Effect.succeed(created);
});
afterEach(unmountAll);

it.live('typing and Enter send nothing; Uložit creates once and the page can be left', () =>
  Effect.gen(function* createOnce() {
    yield* pinTestDocument;
    const { router } = yield* mount();
    yield* expectAllowed(router, '/cs/projects/create-project?clean=1');
    yield* fill;
    // Enter submits a form only through its submit button when it has several text fields: this form has none,
    // so Enter sends nothing, and only Uložit (a plain button) saves.
    const form = Option.getOrThrow(Option.fromNullOr(field('#project-name').form));
    expect(form.querySelectorAll('[type="submit"]')).toHaveLength(0);
    expect(buttonNamed(labels.save).type).toBe('button');
    yield* networkIdle;
    expect(commands).toHaveLength(0);
    yield* expectBlocked(router);
    yield* acted(() => buttonNamed(labels.save).click());
    yield* waitUntil(() => text().includes(labels.saved));
    yield* networkIdle;
    expect(commands).toHaveLength(1);
    expect(commands[0]?.payload).toMatchObject({
      name: 'Nový web',
      ownerPrincipalId: owner.principalId,
      prefix: 'WEB',
    });
    yield* expectAllowed(router, '/cs/other');
  }).pipe(Effect.provide(network)),
);

it.live('reads the required text of a required field in Czech', () =>
  Effect.gen(function* requiredText() {
    yield* pinTestDocument;
    yield* mount();
    const label = Option.getOrThrow(
      Option.fromNullishOr(document.querySelector<HTMLLabelElement>('label[for="project-name"]')),
    );
    expect(label.textContent).toContain(requiredLabelFor('cs'));
    expect(document.body.textContent).not.toContain('(required)');
  }).pipe(Effect.provide(network)),
);

it.live('an uncertain create locks the inputs, and Uložit retries the same draft with the same key', () =>
  Effect.gen(function* uncertainLock() {
    yield* pinTestDocument;
    answer = Effect.fail(uncertain);
    const { router } = yield* mount();
    yield* fill;
    // The form sees the indeterminate 503 only after the gateway exhausts its six recovery rounds.
    rstest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      yield* acted(() => buttonNamed(labels.save).click(), settleOnFakeTimers);
      yield* networkIdle;
      yield* passFakeTime('30 seconds', { between: networkIdle });
    } finally {
      rstest.useRealTimers();
    }
    yield* waitUntil(() => document.querySelector('[data-save-state="error"]') !== null);
    expect(commands).toHaveLength(7);
    expect(text()).toContain(copy('projects.pages.createProject.uncertain'));
    expect(field('#project-name').disabled).toBe(true);
    expect(field('#project-prefix').disabled).toBe(true);
    expect(buttonNamed(copy('projects.pages.createProject.findOwners')).disabled).toBe(true);
    answer = Effect.succeed(created);
    yield* acted(() => buttonNamed(labels.save).click());
    yield* waitUntil(() => text().includes(labels.saved));
    yield* networkIdle;
    expect(commands[0]?.key).toEqual(expect.any(String));
    expect(commands).toEqual(Array.from({ length: 8 }, () => commands[0]));
    yield* expectAllowed(router, '/cs/other');
  }).pipe(Effect.provide(network)),
);

it.live('leaving with typed input asks, and Zahodit změny leaves without creating', () =>
  Effect.gen(function* leaveDiscard() {
    yield* pinTestDocument;
    const { rerender, router } = yield* mount();
    yield* typeInto('project-name', 'Rozpracovaný');
    yield* expectBlocked(router);
    const arrivals: string[] = [];
    const unsubscribe = router.subscribe('onResolved', (event) => {
      arrivals.push(event.toLocation.pathname);
    });
    const departure = router.navigate({ to: '/cs/other' });
    yield* waitUntil(() => buttons(labels.discard).length === 1);
    yield* acted(() => buttonNamed(labels.discard).click());
    yield* Effect.promise(() => departure);
    yield* waitUntil(() => router.state.location.pathname === '/cs/other');
    expect(arrivals).toEqual(['/cs/other']);
    unsubscribe();
    yield* networkIdle;
    expect(commands).toHaveLength(0);
    yield* rerender(<CreateProjectForm />);
    expect(field('#project-name').value).toBe('');
    yield* expectAllowed(router, '/cs/another');
  }).pipe(Effect.provide(network)),
);
