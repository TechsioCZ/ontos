#!/usr/bin/env bash
# Pulls the given images at the same time (none given: the images of the Compose project in the current directory) and
# reports each one's registry and seconds in the log and the job summary. A failed pull is retried once, after a pause:
# registries refuse anonymous pulls now and then. Measured on 2026-12-24: Amazon's public mirror refused three of
# thirteen integration jobs twice in a row from GitHub's runners ("Data limit exceeded"), so the official images come
# from Docker Hub. The summary keeps the first failure; a second one fails the step with docker's status.
set -euo pipefail
export LC_ALL=C

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

images=("$@")
if [[ $# == 0 ]]; then
  docker compose config --images >"$scratch/images"
  while IFS= read -r image; do images+=("$image"); done < <(sort -u "$scratch/images")
fi

# Docker prints the registry's HTTP status, or only its error code; the OCI distribution specification fixes the
# status of each code. A pull that never got an answer (DNS, TLS, timeout) has none.
http_status() {
  local message="$1" status
  status="$(grep -oE '[^0-9a-f][45][0-9]{2} [A-Z][a-z]+|HTTP [45][0-9]{2}' <<<"$message" | grep -oE '[45][0-9]{2}' | tail -n 1 || true)"
  if [[ -z "$status" ]]; then
    case "$message" in
      *toomanyrequests* | *TOOMANYREQUESTS*) status=429 ;;
      *unauthorized* | *UNAUTHORIZED*) status=401 ;;
      *denied* | *DENIED*) status=403 ;;
      *'manifest unknown'* | *MANIFEST_UNKNOWN* | *'not found'*) status=404 ;;
    esac
  fi
  if [[ -n "$status" ]]; then echo "HTTP $status"; else echo 'no HTTP status'; fi
}

pull_image() {
  local image="$1" row="$2" registry=docker.io name attempt status seconds message failure history='' TIMEFORMAT=%1R
  name="${image%@*}"
  if [[ "${name%%/*}" != "$name" && "${name%%/*}" == *[.:]* ]]; then
    registry="${name%%/*}"
    name="${name#*/}"
  fi
  for attempt in 1 2; do
    status=0
    { time docker pull --quiet "$image" >"$row.log" 2>&1 || status=$?; } 2>"$row.time"
    seconds="$(tail -n 1 "$row.time")"
    if [[ "$status" == 0 ]]; then
      echo "Pulled $name from $registry in $seconds s (attempt $attempt)."
      echo "| $name | $registry | $seconds | $((attempt - 1)) | pulled$history |" >"$row"
      return 0
    fi
    message="$(tail -n 1 "$row.log")"
    failure="$(http_status "$message")"
    if [[ "$attempt" == 1 ]]; then
      history="; first attempt: $failure after $seconds s"
      echo "::warning::Pulling $name from $registry failed with $failure after $seconds s; retrying once: $message"
      sleep "$((5 + RANDOM % 6))"
    fi
  done
  echo "::error title=Image pull failed::Pulling $name from $registry failed twice, last with $failure after $seconds s: $message"
  echo "| $name | $registry | $seconds | 1 | **failed: $failure**$history |" >"$row"
  return "$status"
}

pids=()
for index in "${!images[@]}"; do
  pull_image "${images[$index]}" "$scratch/$index.row" &
  pids+=("$!")
done
failed=0
for pid in "${pids[@]}"; do
  wait "$pid" || failed=$?
done
{
  printf '### Container image pulls\n\n| Image | Registry | Seconds | Retries | Result |\n| --- | --- | ---: | ---: | --- |\n'
  cat "$scratch"/*.row
  echo
} >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
exit "$failed"
