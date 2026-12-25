import {
  PartyRegistryResourceIdJsonSchema,
  PartyRegistryTenantIdJsonSchema,
} from '@app/party-registry-contracts/resources/resource-ref-identifiers';
import { Schema } from 'effect';

const partyResourceRef = <const T extends string>(resourceType: T) =>
  Schema.Struct({
    moduleId: Schema.Literal('party.registry'),
    resourceId: PartyRegistryResourceIdJsonSchema,
    resourceType: Schema.Literal(resourceType),
    tenantId: PartyRegistryTenantIdJsonSchema,
  });
export const PartyRefSchema = partyResourceRef('party.registry.party');
export const PartyContactPointRefSchema = partyResourceRef('party.registry.party-contact-point');
