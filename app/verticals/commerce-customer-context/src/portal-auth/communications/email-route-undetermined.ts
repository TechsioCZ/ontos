import { Schema } from 'effect';

/**
 * Expected failure: the deployment's e-mail route cannot be told, so no Portal Auth e-mail is sent and no enrollment is
 * replayed. `ROUTE_NOT_DECLARED`: the route variable is absent although the deployment adopted Communications (a relay
 * credential is named, or Auth already holds Communication Requests). `ROUTE_INVALID`: it names no route.
 * `OUTBOX_UNREADABLE`: whether Auth holds requests cannot be read now. It names no value.
 */
export class PortalAuthEmailRouteUndetermined extends Schema.TaggedError<PortalAuthEmailRouteUndetermined>()(
  'PortalAuthEmailRouteUndetermined',
  { reason: Schema.Literals(['OUTBOX_UNREADABLE', 'ROUTE_INVALID', 'ROUTE_NOT_DECLARED']) },
) {}
