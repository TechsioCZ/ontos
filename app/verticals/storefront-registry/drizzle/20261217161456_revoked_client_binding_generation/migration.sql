-- A Guest admission reads the storefront client binding: Registry's live Guest read releases CURRENT only while the
-- client is bound to the Storefront and seller. Commerce Search keeps a Guest admission while the Registry generation
-- it was made under is unchanged, so revoking a binding advances that generation in the same transaction, and the
-- next storefront search admits again and is refused. Only revocation ends an admission; a new binding admits nothing
-- an earlier answer refused. Replays and refused revocations change nothing and advance nothing.
create or replace function storefront_registry.revoke_storefront_client_binding(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_binding storefront_registry.storefront_client_bindings%rowtype;
  v_current storefront_registry.storefront_client_binding_revisions%rowtype;
  v_replay storefront_registry.storefront_client_binding_revisions%rowtype;
  v_action_invocation_id uuid := (p_payload->>'actionInvocationId')::uuid;
  v_actor_id uuid := (p_payload->>'principalId')::uuid;
  v_recorded_at timestamptz := (p_payload->>'recordedAt')::timestamptz;
  v_client_id uuid := (p_payload->>'clientPrincipalId')::uuid;
  v_expected_revision integer := (p_payload->>'expectedRevision')::integer;
  v_revision integer;
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid then
    raise exception 'Storefront client binding scope mismatch';
  end if;
  if nullif(btrim(p_payload->>'reason'), '') is null or length(p_payload->>'reason') > 500
    or p_payload->>'reason' <> btrim(p_payload->>'reason') then
    raise exception 'Storefront client binding reason is invalid';
  end if;

  select * into v_replay from storefront_registry.storefront_client_binding_revisions
  where tenant_id = p_tenant_id and action_invocation_id = v_action_invocation_id;
  if v_replay.storefront_client_binding_revision_id is not null then
    select * into strict v_binding from storefront_registry.storefront_client_bindings
    where tenant_id = p_tenant_id and storefront_client_binding_id = v_replay.storefront_client_binding_id;
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'previousRevision', v_replay.revision_number - 1,
      'revision', v_replay.revision_number, 'storefrontApplicationId', v_binding.storefront_application_id
    );
    return;
  end if;

  select * into v_binding from storefront_registry.storefront_client_bindings
  where tenant_id = p_tenant_id and principal_id = v_client_id
  for update;
  if v_binding.storefront_client_binding_id is null then
    return query select jsonb_build_object('_tag', 'binding_not_found');
    return;
  end if;
  if v_binding.lifecycle = 'REVOKED' then
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'previousRevision', v_binding.current_revision - 1,
      'revision', v_binding.current_revision, 'storefrontApplicationId', v_binding.storefront_application_id
    );
    return;
  end if;
  if v_binding.current_revision <> v_expected_revision then
    return query select jsonb_build_object(
      '_tag', 'revision_conflict', 'actualRevision', v_binding.current_revision
    );
    return;
  end if;

  select * into strict v_current from storefront_registry.storefront_client_binding_revisions
  where tenant_id = p_tenant_id and storefront_client_binding_id = v_binding.storefront_client_binding_id
    and revision_number = v_binding.current_revision;
  v_revision := v_binding.current_revision + 1;
  insert into storefront_registry.storefront_client_binding_revisions (
    tenant_id, storefront_client_binding_id, revision_number, lifecycle, selling_legal_entity_ids,
    reason, action_invocation_id, acting_principal_id, recorded_at
  ) values (
    p_tenant_id, v_binding.storefront_client_binding_id, v_revision, 'REVOKED', v_current.selling_legal_entity_ids,
    p_payload->>'reason', v_action_invocation_id, v_actor_id, v_recorded_at
  );
  update storefront_registry.storefront_client_bindings
  set lifecycle = 'REVOKED', current_revision = v_revision
  where tenant_id = p_tenant_id and storefront_client_binding_id = v_binding.storefront_client_binding_id;
  perform storefront_registry.advance_generation(p_tenant_id, v_action_invocation_id, v_recorded_at);
  return query select jsonb_build_object(
    '_tag', 'revoked', 'changed', true, 'previousRevision', v_binding.current_revision,
    'revision', v_revision, 'storefrontApplicationId', v_binding.storefront_application_id
  );
end;
$$;
