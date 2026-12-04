# Frontend Architecture Rules

Follow these rules for user-facing frontend work with Modern.js, React 19, TypeScript, Effect, and `@techsio/ui-kit`.

Also follow:

- [MicroVertical Architecture](../architecture/MICROVERTICALS.md) for vertical deployment seams and the virtual horizontal BFF seam;
- [Effect Error and HTTP Contracts](../architecture/ERRORS.md) for BFF client and error behavior.
- [Module Entrypoints and Tenant State](../architecture/MODULE_ENTRYPOINTS.md) for lazy route/component loads, request batching, and explicit unavailable/forbidden UI states.

Do not introduce React Server Components unless the developer explicitly requests them.

## Frontend Module Structure

Separate frontend code by responsibility:

- **Route and feature integration** owns routing, permissions, analytics, application state, Backend for Frontend (BFF) client Effects, loading, mutations, and error-to-UI mapping.
- **View models** convert typed domain success and error values into reusable presentation contracts.
- **Reusable presentation** renders UI kit components from typed props and emits semantic callbacks.

Frontend and backend code inside one MicroVertical are not separate domain modules. Their horizontal seam is virtual and represented only by the generated Effect-based BFF client.

## Effect BFF Client

Browser code calls its backend only through the owning MicroVertical's generated Effect BFF client, never raw `fetch`, `XMLHttpRequest` or an HTTP client library.

- Preserve declared backend errors, transport failures, and decoding failures in typed Effect error channels.
- Handle the operation-specific error union exhaustively in route or feature code.
- Map typed errors to explicit loading, empty, unavailable, forbidden, validation, conflict, retry, or other UI states before rendering reusable presentation.

When a router or query library requires a Promise, use a thin adapter that deliberately retains or maps every typed failure. Reusable presentation components do not receive or execute Effects.

## Design System

`@techsio/ui-kit` is the source of truth for components, tokens, typography, spacing, colors, icons, forms, accessibility, and interaction patterns.

Treat Figma as a wireframe for information hierarchy, component arrangement, and interaction intent. Do not copy its styling or introduce visual values from the design file. The installed `@techsio/ui-kit` components and tokens remain the visual and accessibility authority.

Compose existing kit components where possible. Before introducing any new component definition, stop and discuss the component-creation strategy with the developer: the requirement, existing components considered, proposed composition, ownership location, intended interface, and reuse scope. Introduce the component only after the developer approves the strategy.

Where a screen needs something the kit lacks, add it to the kit in `new-engine/libs/ui`; never work around a rule in OntOS.

Keep domain-specific presentation inside its feature.

### Tenant themes

A theme is runtime data: a kit `BrandDefinition`. Core owns each tenant's themes and the one it uses. A tenant without an attachment uses the kit's Business brand. Adding or switching a theme needs no kit release, Shell rebuild or deploy.

A module needs nothing to use the tenant theme: it renders inside the provider. A module that wants its own look wraps its screens in the kit's `BrandScope` with a brand it brings, or one derived from the tenant's:

```tsx
const { brand } = useAppTheme();
<BrandScope brand={extendBrand(brand, { key: 'projects', tokens: { '--color-primary': 'var(--color-primary-900)' } })}>
  {screens}
</BrandScope>;
```

There is no manifest field or Shell setting for this.

## Internationalization

Always use the application internationalization (i18n) runtime for user-facing text. Never hardcode user-facing strings in TypeScript, TSX, route metadata, or configuration.

This includes visible copy and accessibility text such as labels, descriptions, placeholders, validation messages, errors, empty and loading states, notifications, `aria-label` values, page titles, and SEO descriptions.

- Add translation keys to the owning shell or MicroVertical namespace.
- Add or update every supported locale in the same change.
- Use i18n interpolation and pluralization instead of concatenating translated fragments.
- Keep each MicroVertical's translations with that MicroVertical; do not share domain translation catalogs across vertical seams.

## Presentation Components

Reusable presentation components may render UI kit components, receive typed props, emit semantic callbacks, own local visual state, and use domain-independent UI hooks.

They must not directly fetch or mutate domain data, run BFF client Effects, use route loaders or application query hooks, access application stores, read authentication or permissions, perform navigation, trigger application analytics, or depend on raw persistence, BFF response, or error types.

Reusable presentation must be renderable with props and mock callbacks.

## Reusing UI Across Domains

Reuse components by visual and interaction contract, not by domain type. When different domain objects have the same visual representation, use one shared presentation component and map each object to a shared view model.

Use view models for shared visual semantics, typed accessors for tables, lists, selectors, and trees, slots or children when parts of the layout vary, and headless UI hooks when behavior is shared but markup differs.

Never guess domain fields inside a reusable component (`item.name ?? item.title ?? item.label`). Require an explicit view model or accessor.

## Data Loading and State

Choose the data mechanism according to when and where data is needed:

1. Use route loaders for route-level initial data.
2. Use feature/data hooks and a client query library when the UI needs caching, refetching, pagination, polling, invalidation, or optimistic updates.
3. Return only serializable, route-oriented data from loaders.
4. Use local component state only for temporary visual and interaction state.

Keep loaders, BFF clients, Effect runtimes, query objects, and typed domain errors outside reusable presentation: feature code adapts typed data and errors to the UI contract (`<UserList {...useUsersModel()} />`, not `<UserList query={useUsersQuery()} />`).

Use Suspense and error boundaries only when the selected data library provides documented Suspense integration and an error-reset mechanism. Otherwise, represent loading, error, empty, and success states explicitly.

Keep state in the lowest appropriate owner:

- Visual state stays in the presentation component.
- Shareable navigation state belongs in the URL.
- Server data belongs in loaders or query caches.
- Cross-feature interactive state belongs in an application store.

The authenticated Shell is server-composed. Its layout receives plain navigation and legal-entity view models, keeps search persistent, and uses full document reloads after successful tenant or legal-entity switches. Direct module, search, and ResourceRef routes map typed loader results to explicit selection-required, empty, partial, forbidden, not-found, unavailable/retry, and resolved states. Disabled module and media affordances remain semantic, non-interactive content with an accessible explanation; inaccessible items are never guessed into links.

## Hooks and React Effects

Classify hooks by responsibility:

- **UI hooks** manage reusable visual interaction.
- **Application hooks** compose BFF client Effects, routes, stores, permissions, or workflows.
- **View-model hooks** convert application success and error state into presentation props.

Reusable presentation may use UI hooks. Application and view-model hooks belong in feature or route code.

Use React effects only to synchronize with external systems, never to handle user events, map domain data or typed errors, or perform ordinary route fetching.

## React 19

Use a React 19 feature when it replaces custom state or effect plumbing while keeping data and error flow explicit: React Actions for asynchronous mutations, `useActionState` for action state and results, `useFormStatus` inside reusable form controls, `useOptimistic` for reversible optimistic updates, `ref` as a normal prop in new components, and `<Context value={...}>` for new providers.

Use `use` only with stable, cached resources supported by the chosen framework or data library. Do not create Promises during rendering.

## Component Interfaces

Prefer typed props, composition, view models, and semantic callbacks (`onSelectUser(userId)`, `onRetry()`). Avoid exposing DOM events from higher-level components unless a low-level UI primitive requires them. Do not create an abstraction without a concrete reuse case.
