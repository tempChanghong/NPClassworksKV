#!/usr/bin/env bash
# Publish only timing and outcome to the directory mounted read-only by KV.
set -euo pipefail
event="${1:?missing scheduled backup event}"
case "$event" in OBSERVED|SUCCEEDED|FAILED) ;; *) exit 2 ;; esac
directory="$(cd "${BASH_SOURCE[0]%/*}" && pwd)/backup-status"
umask 077
[[ ! -L "$directory" ]]
mkdir -p -- "$directory"
chmod 755 "$directory"

# Serialize just the summary update. Archive creation and validation run outside this lock.
exec 9>>"$directory/.lock"
flock -w 5 9
state="$directory/scheduled.state"
now="$(date -u +%s)"
[[ "$now" =~ ^[1-9][0-9]{0,9}$ ]]
since="$now" success=0 finished=0 result=NONE
parse_record() {
  local pattern='^1 ([1-9][0-9]{0,9}) (0|[1-9][0-9]{0,9}) (0|[1-9][0-9]{0,9}) (NONE|SUCCEEDED|FAILED)$'
  [[ "$1" =~ $pattern ]] || return 1
  since="${BASH_REMATCH[1]}" success="${BASH_REMATCH[2]}" finished="${BASH_REMATCH[3]}" result="${BASH_REMATCH[4]}"
  (( (finished == 0 || finished >= since) && (success == 0 || success >= since) && success <= finished )) || return 1
  case "$result" in
    NONE) (( finished == 0 )) ;;
    SUCCEEDED) (( finished > 0 && finished == success )) ;;
    FAILED) (( finished > 0 )) ;;
  esac
}
[[ ! -L "$state" ]]
if [[ -e "$state" ]]; then
  [[ -f "$state" ]]
  record="$(head -c 81 -- "$state")"
  # Leave a newer writer's format intact if the deployment rolls back.
  if [[ "$record" =~ ^([0-9]+)[[:space:]] && "${BASH_REMATCH[1]}" != 1 ]]; then exit 1; fi
  if parse_record "$record"; then
    (( since <= now && finished <= now ))
    if [[ "$event" == OBSERVED ]]; then exit 0; fi
  else
    # A verified new archive can establish fresh evidence after a corrupt record.
    # A failure cannot reconstruct the previous successful backup.
    [[ "$event" == SUCCEEDED ]] || exit 1
    since="$now"
  fi
fi
if [[ "$event" != OBSERVED ]]; then
  result="$event" finished="$now"
  if [[ "$event" == SUCCEEDED ]]; then success="$now"; fi
fi
temporary="$(mktemp -- "$directory/.scheduled.XXXXXXXX")"
trap 'rm -f -- "$temporary"' EXIT
printf '1 %s %s %s %s\n' "$since" "$success" "$finished" "$result" > "$temporary"
chmod 644 "$temporary"
mv -fT -- "$temporary" "$state"
