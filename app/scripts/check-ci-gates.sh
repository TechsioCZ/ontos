#!/usr/bin/env bash
set -euo pipefail
: "${NEEDS_JSON:?Actions job results are required}"

# Compare every gate with the explicit plan. Neither missing outputs nor arbitrary skipped jobs pass.
# Owner and browser jobs must pass when selected and be skipped only for an empty list.
jq -e '
  . as $needs |
  .["queue-proof"] as $proof |
  .["ci-plan"] as $plan |
  ($plan.outputs.expected | fromjson) as $expected |
  [
    "workspace-gate", "workspace-unit", "static-contracts", "format-and-lint",
    "service-integration", "node-artifact-build"
  ] as $gates |
  [
    ["owner-integration", "integrationOwners"],
    ["browser-integration", "integrationBrowser"]
  ] as $planned |
  ($proof.result == "success" or $proof.result == "skipped") and
  $plan.result == "success" and
  (($expected | keys | sort) == ($gates | sort)) and
  (($needs | keys | sort) == (["queue-proof", "ci-plan", "workspace-source-contracts", "whole-repo-typecheck", "node-topology-proof"] + [$planned[][0]] + $gates | sort)) and
  ($needs["workspace-source-contracts"].result == $expected["workspace-gate"]) and
  ($needs["whole-repo-typecheck"].result == $expected["format-and-lint"]) and
  ($needs["node-topology-proof"].result == $expected["service-integration"]) and
  all($planned[]; . as [$job, $output] |
    ($plan.outputs[$output] | fromjson) as $rows |
    ($rows | type) == "array" and
    (if ($rows | length) > 0 then
      $expected["service-integration"] == "success" and $needs[$job].result == "success"
    else $needs[$job].result == "skipped" end)) and
  (all($expected[]; . == "success" or . == "skipped")) and
  (
    if $plan.outputs.mode == "proven" then
      $proof.result == "success" and $proof.outputs.proven == "true" and
      all($expected[]; . == "skipped")
    elif $plan.outputs.mode == "docs" then
      $proof.outputs.proven != "true" and all($expected[]; . == "skipped")
    elif $plan.outputs.mode == "full" then
      all($expected[]; . == "success")
    elif $plan.outputs.mode == "affected" then
      $proof.outputs.proven != "true" and
      all($expected | to_entries[] | select(.key != "service-integration"); .value == "success")
    else false end
  ) and
  all($gates[]; . as $gate | $needs[$gate].result == $expected[$gate])
' <<<"$NEEDS_JSON" >/dev/null || {
  echo '::error title=Workspace gates failed::Job results do not satisfy the validated CI plan.'
  exit 1
}
echo 'Every selected gate passed and every skip was planned.'
