#!/bin/sh
# Read-only runtime payload, private network and an empty, disk-backed state directory.
set -eu
cd "$(dirname "$0")/.."
: "${JAVA_HOME:?Set JAVA_HOME to a Java 17+ runtime}"
: "${TENVYR_PROBE_PG_BIN:?Set TENVYR_PROBE_PG_BIN to the directory containing initdb and pg_ctl}"
test "$(id -u)" != 0 || { echo 'Run as a non-root user' >&2; exit 2; }
pg=$(cd "$TENVYR_PROBE_PG_BIN/.." && pwd -P)
test -x "$pg/bin/initdb" && test -x "$pg/bin/pg_ctl" && test -x "$pg/bin/postgres" || {
  echo 'Expected PostgreSQL server binaries in TENVYR_PROBE_PG_BIN' >&2
  exit 2
}
launcher=backend/executor-host/native/tenvyr-process-launcher
fixture=io/tenvyr/executorhost/FakeProcess.class
test -x "$launcher" && test -f "backend/executor-host/target/test-classes/$fixture" || {
  echo 'Run pnpm backend:build first' >&2
  exit 2
}
state=$(mktemp -d "${TMPDIR:-/tmp}/tenvyr-probe.XXXXXXXX")
trap 'rm -rf -- "$state"' EXIT
trap 'exit 1' INT TERM HUP
set -- --unshare-all --die-with-parent --new-session --clearenv \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib \
  --proc /proc --dev /dev --tmpfs /dev/shm --tmpfs /tmp \
  --ro-bind "$JAVA_HOME" /opt/java --ro-bind "$(command -v node)" /opt/node \
  --ro-bind scripts/java-backend.sh /app/scripts/java-backend.sh \
  --ro-bind scripts/desktop-probe.mjs /app/scripts/desktop-probe.mjs \
  --ro-bind "$launcher" "/app/$launcher" \
  --ro-bind "backend/executor-host/target/test-classes/$fixture" "/fixture/$fixture" \
  --bind "$state" /state --chdir /app \
  --setenv PATH /opt/java/bin:/usr/bin:/bin --setenv LANG C --setenv PG_BIN "$pg/bin"
if [ -d /usr/lib64 ]; then set -- "$@" --symlink usr/lib64 /lib64; fi
case "$pg" in /usr/*|/usr) ;; *) set -- "$@" --ro-bind "$pg" "$pg" ;; esac
for path in /etc/passwd /etc/group /etc/hosts /etc/ld.so.cache /etc/java-*-openjdk; do
  if [ -e "$path" ]; then set -- "$@" --ro-bind "$path" "$path"; fi
done
for service in control-plane executor-host gateway; do
  for dir in classes dependency; do
    payload="backend/$service/target/$dir"
    set -- "$@" --ro-bind "$payload" "/app/$payload"
  done
done
bwrap "$@" /opt/node scripts/desktop-probe.mjs
