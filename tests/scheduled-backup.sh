#!/usr/bin/env bash
# Run the deployed scripts in a temporary checkout. Docker responses are fixtures.
set -euo pipefail
root="$(cd "${BASH_SOURCE[0]%/*}/.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture"/{deploy,bin}
for script in backup.sh lib.sh record-backup-status.sh; do
  sed 's/\r$//' "$root/deploy/$script" > "$fixture/deploy/$script"
done
cd "$fixture"
export ENV_FILE="$fixture/deploy/test.env" BACKUP_DIR="$fixture/backups" RUNTIME_DIR="$fixture/runtime"
export PATH="$fixture/bin:$PATH" TEST_NOW=1800000000
printf '%s\n' 'POSTGRES_PASSWORD=fixture' 'BACKUP_RETENTION_DAYS=0' > "$ENV_FILE"
cat > bin/docker <<'SH'
#!/usr/bin/env bash
case " $* " in
  *' ps --status running --services '*) echo postgres ;;
  *' postgres pg_dump '*) if [[ -n "${FAIL_DUMP:-}" ]]; then exit 9; fi; printf 'fixture archive' ;;
  *' postgres pg_restore --list '*) if [[ -n "${FAIL_LIST:-}" ]]; then exit 8; fi; cat > /dev/null ;;
  *) exit 7 ;;
esac
SH
cat > bin/date <<'SH'
#!/usr/bin/env bash
if [[ "$*" == '-u +%s' ]]; then printf '%s\n' "$TEST_NOW"; else /bin/date "$@"; fi
SH
chmod +x bin/{docker,date}
state=deploy/backup-status/scheduled.state
backup() { bash deploy/backup.sh --label "$1" > "$fixture/output"; }
expect() { [[ "$(cat "$state")" == "1 1800000000 $*" ]] || { echo 'Unexpected scheduled backup record' >&2; exit 1; }; }

backup pre-upgrade
[[ ! -e "$state" ]]
bash deploy/record-backup-status.sh OBSERVED
expect '0 0 NONE'
export TEST_NOW=1800000001
backup scheduled
expect '1800000001 1800000001 SUCCEEDED'
[[ -s "$(cat "$fixture/output").sha256" ]]
export TEST_NOW=1800000002
if FAIL_DUMP=yes backup scheduled; then exit 1; else [[ $? == 9 ]]; fi
expect '1800000001 1800000002 FAILED'
export TEST_NOW=1800000003
if FAIL_LIST=yes backup scheduled; then exit 1; else [[ $? == 8 ]]; fi
expect '1800000001 1800000003 FAILED'
export TEST_NOW=1800000004
if ENV_FILE="$fixture/missing" backup scheduled; then exit 1; fi
expect '1800000001 1800000004 FAILED'
backup manual
bash deploy/record-backup-status.sh OBSERVED
expect '1800000001 1800000004 FAILED'
export TEST_NOW=1800000005
backup scheduled
expect '1800000005 1800000005 SUCCEEDED'

# Concurrent completions in the same second preserve evidence of success irrespective of publication order.
export TEST_NOW=1800000006
bash deploy/record-backup-status.sh FAILED & failed_pid=$!
bash deploy/record-backup-status.sh SUCCEEDED & success_pid=$!
wait "$failed_pid"
wait "$success_pid"
[[ "$(cat "$state")" =~ ^1\ 1800000000\ 1800000006\ 1800000006\ (FAILED|SUCCEEDED)$ ]]

# Failure alone cannot recover old success evidence. A new verified archive can.
printf 'not a record\n' > "$state"
if FAIL_DUMP=yes backup scheduled; then exit 1; else [[ $? == 9 ]]; fi
[[ "$(cat "$state")" == 'not a record' ]]
backup scheduled
[[ "$(cat "$state")" == '1 1800000006 1800000006 1800000006 SUCCEEDED' ]]
printf '2 future record\n' > "$state"
backup scheduled
[[ "$(cat "$state")" == '2 future record' ]]

# An unwritable publication target does not alter the actual backup's exit status.
rm "$state"
mkdir "$state"
backup scheduled
[[ -s "$(cat "$fixture/output")" ]]
if FAIL_DUMP=yes backup scheduled; then exit 1; else [[ $? == 9 ]]; fi
echo 'PASS: scheduled and manual backups, validation failures, monitoring failures, recovery, and concurrent records'
