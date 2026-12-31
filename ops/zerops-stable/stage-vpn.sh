#!/usr/bin/env bash
set -euo pipefail
[[ "$ZEROPS_PROJECT_ID" == t1ljmn3DRDafgi8AuPvhdQ ]] || { echo 'Refusing non-STABLE project' >&2; exit 1; }

case "$1" in
  join)
    VPN_CLI_PATH="$(node -e 'process.stdout.write(require(process.argv[1]).getBinaryPath())' "$RUNNER_TEMP/zcli/lib/node_modules/@zerops/zcli/lib/resolve.js")"
    [[ -x "$VPN_CLI_PATH" ]]
    VPN_STATE_DIRECTORY="$(mktemp -d "$RUNNER_TEMP/ontos-zerops-vpn.XXXXXX")"
    ;;
  clear)
    [[ "${VPN_STATE_DIRECTORY%/*}" == "$RUNNER_TEMP" && "${VPN_STATE_DIRECTORY##*/}" == ontos-zerops-vpn.?????? ]]
    [[ -d "$VPN_STATE_DIRECTORY" ]] || exit 0
    ;;
  *) exit 2 ;;
esac
export ZEROPS_CLI_DATA_FILE_PATH="$VPN_STATE_DIRECTORY/cli.data"
export ZEROPS_WG_CONFIG_FILE_PATH="$VPN_STATE_DIRECTORY/zerops.conf"
export ZEROPS_CLI_YAML_FILE_PATH="$VPN_STATE_DIRECTORY/.zcli.yml"
export ZEROPS_CLI_LOG_FILE_PATH=/dev/null
preserve=ZEROPS_TOKEN,ZEROPS_CLI_DATA_FILE_PATH,ZEROPS_WG_CONFIG_FILE_PATH,ZEROPS_CLI_YAML_FILE_PATH,ZEROPS_CLI_LOG_FILE_PATH
vpn=(sudo --preserve-env="$preserve" "$VPN_CLI_PATH" vpn)

tunnel_present() { sudo ip link show dev zerops >/dev/null 2>&1; }
disconnect() {
  if tunnel_present; then
    timeout -k 2 8 "${vpn[@]}" down >/dev/null 2>&1 || return 1
    if tunnel_present; then return 1; fi
  fi
}
cleanup() {
  local status=0
  timeout -k 2 10 "${vpn[@]}" clear --project-id "$ZEROPS_PROJECT_ID" >/dev/null 2>&1 || status=1
  disconnect || status=1
  sudo rm -rf -- "$VPN_STATE_DIRECTORY" || status=1
  if (( status )); then echo 'STABLE VPN cleanup failed' >&2; fi
  return "$status"
}
if [[ "$1" == clear ]]; then cleanup; exit 0; fi

# Publish ownership before joining so the workflow's always() step can also clean up on cancellation.
trap cleanup EXIT
trap 'exit 1' INT TERM
printf 'state-directory=%s\ncli-path=%s\n' "$VPN_STATE_DIRECTORY" "$VPN_CLI_PATH" >>"$GITHUB_OUTPUT"
# zcli gives the search domain `zerops` to systemd-resolved. When /etc/resolv.conf names another resolver, that one
# finds db18.zerops and not db18 (run 52931731567), so glibc gets the domain itself, here and in the later steps.
export LOCALDOMAIN=zerops
resolve() { timeout 2 getent hosts "$1" >/dev/null 2>&1 && echo yes || echo no; }
for attempt in 1 2; do
  # Bound the entire attempt, including zcli, NSS and stalled TCP connects.
  if timeout -k 2 75 bash -c '
    "$@" >/dev/null 2>&1 || exit 1
    until getent hosts db18 >/dev/null 2>&1 && nc -z -w 3 db18 5432 >/dev/null 2>&1; do sleep 1; done
  ' bash "${vpn[@]}" up --project-id "$ZEROPS_PROJECT_ID" --mtu 1350; then
    echo "LOCALDOMAIN=$LOCALDOMAIN" >>"$GITHUB_ENV"
    trap - EXIT
    exit 0
  fi
  printf 'STABLE VPN attempt %s: db18:5432 unavailable; resolver=%s db18=%s db18.zerops=%s tunnel=%s\n' \
    "$attempt" "$(awk '$1 == "nameserver" {print $2; exit}' /etc/resolv.conf)" "$(resolve db18)" "$(resolve db18.zerops)" \
    "$(tunnel_present && echo present || echo absent)" >&2
  if (( attempt == 1 )); then disconnect; fi
done
exit 1
