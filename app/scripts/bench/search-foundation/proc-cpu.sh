#!/bin/sh
# One CPU snapshot of the app container for the capacity job (cpu.mts parses it): cores, the cgroup quota, the host's
# /proc/stat cpu line, then each process's utime and stime ticks with its command line. Read-only; runs on the app
# container through `ssh app 'sh -l -s' < proc-cpu.sh` over the DEV project VPN.
printf 'cores %s\n' "$(nproc)"
printf 'cpumax %s\n' "$(cat /sys/fs/cgroup/cpu.max 2>/dev/null || echo unknown)"
head -n 1 /proc/stat
for d in /proc/[0-9]*; do
  t=$(sed 's/^.*) //' "$d/stat" 2>/dev/null | cut -d' ' -f12,13) || continue
  [ -n "$t" ] && printf '%s %s %s\n' "${d#/proc/}" "$t" "$(tr '\0' ' ' <"$d/cmdline" | cut -c1-160)"
done
