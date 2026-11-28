#!/usr/bin/env bash

set -Eeuo pipefail
# shellcheck source=deploy/lib.sh
source "$(cd "${BASH_SOURCE[0]%/*}" && pwd)/lib.sh"

label="manual"
retention_days=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --label) label="${2:-}"; shift 2 ;;
    --retention-days) retention_days="${2:-}"; shift 2 ;;
    --help)
      echo "用法：bash deploy/backup.sh [--label 名称] [--retention-days 天数]"
      exit 0
      ;;
    *) die "未知参数：$1" ;;
  esac
done

temporary=""
finish_backup() {
  local code=$? result=FAILED
  if [[ -n "$temporary" ]]; then rm -f -- "$temporary" || log "临时备份文件清理失败"; fi
  if [[ "$label" == scheduled ]]; then
    if (( code == 0 )); then result=SUCCEEDED; fi
    bash "$DEPLOY_DIR/record-backup-status.sh" "$result" || log "无法写入自动备份结果，请检查 backup-status 目录和 flock"
  fi
  exit "$code"
}
trap finish_backup EXIT
if [[ "$label" == scheduled ]]; then
  trap 'exit 143' TERM
  trap 'exit 130' INT
  if [[ ! -f "$DEPLOY_DIR/backup-status/scheduled.state" ]]; then
    bash "$DEPLOY_DIR/record-backup-status.sh" OBSERVED || log "无法记录自动备份的首次观测时间"
  fi
fi

require_command docker
require_command sha256sum
require_command mktemp
require_command ln
load_production_env
ensure_directories

retention_days="${retention_days:-$BACKUP_RETENTION_DAYS}"
[[ "$retention_days" =~ ^[0-9]+$ ]] || die "保留天数必须是非负整数"
safe_label="$(printf '%s' "$label" | tr -cs 'A-Za-z0-9._-' '_' | sed 's/^_*//;s/_*$//')"
[[ -n "$safe_label" ]] || safe_label="manual"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
base="npclassworks_${POSTGRES_DB}_${timestamp}_${safe_label}"
# Atomically reserve a unique name even for same-second, same-label invocations.
# Keep the readable timestamp/label; never truncate another writer's partial dump.
temporary="$(mktemp --suffix=.partial "$BACKUP_DIR/${base}_XXXXXXXXXX")"
target="${temporary%.partial}.dump"
[[ ! -e "$target" && ! -e "$target.sha256" && ! -e "$target.meta" ]] || die "备份目标已存在，拒绝覆盖"
compose ps --status running --services | grep -qx postgres || die "PostgreSQL 容器尚未运行"
log "正在备份 PostgreSQL 数据库 $POSTGRES_DB"
compose exec -T postgres pg_dump \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --format custom \
  --compress 6 \
  --no-owner \
  --no-privileges > "$temporary"

[[ -s "$temporary" ]] || die "备份文件为空"
compose exec -T postgres pg_restore --list < "$temporary" >/dev/null
# Both files are in the same directory/filesystem. A hard link publishes the
# validated dump atomically and fails if a target appeared after the check.
ln -T -- "$temporary" "$target" || die "无法安全保存备份，拒绝覆盖已有目标"
rm -f "$temporary"
(cd "$BACKUP_DIR" && sha256sum "${target##*/}" > "${target##*/}.sha256")
{
  printf 'created_at=%s\n' "$timestamp"
  printf 'database=%s\n' "$POSTGRES_DB"
  printf 'backend_ref=%s\n' "$(current_ref "$REPO_ROOT")"
  printf 'frontend_ref=%s\n' "$(current_ref "$FRONTEND_ROOT")"
  printf 'backend_version=%s\n' "$(node -p "require('$REPO_ROOT/package.json').version" 2>/dev/null || true)"
  printf 'frontend_version=%s\n' "$(node -p "require('$FRONTEND_ROOT/package.json').version" 2>/dev/null || true)"
} > "$target.meta"
chmod 600 "$target" "$target.sha256" "$target.meta" 2>/dev/null || true

if (( retention_days > 0 )); then
  find "$BACKUP_DIR" -maxdepth 1 -type f \
    \( -name 'npclassworks_*.dump' -o -name 'npclassworks_*.dump.sha256' -o -name 'npclassworks_*.dump.meta' \) \
    -mtime "+$retention_days" -delete
fi

log "备份完成：$target"
printf '%s\n' "$target"
