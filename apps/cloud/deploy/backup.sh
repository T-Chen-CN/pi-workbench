#!/usr/bin/env bash
# Pi Cloud 每日备份：SQLite 持久化状态库（cloud.db）与云端会话/记忆文件。
#
# 备份目标是「能恢复出同一台云端」，必须包含：
#   cloud.db（管理员口令哈希、AES 加密配置、设备/配对/授权/工单/单元/任务 diff；解密仍需同一把 PI_CLOUD_ENC_KEY）
#   agent/sessions/ 与 roles/（多角色配置、SOUL/USER/EXAMPLES 文档与会话 JSONL）
#   memory/（全局留存文档）、skills/（用户自定义技能）、attachments/（保留期内附件）
#   注意：./models（可重下 ONNX 模型）与 ./voice-cache（可重生成 TTS 缓存）不纳入备份。
# 禁止直接打包运行中的 SQLite/WAL 文件：必须经 sqlite3 .backup（或 Node 24 node:sqlite）生成一致性快照并校验完整性。
# 保留 7 天；备份目录不在 releases 里，更新不会碰它。
set -euo pipefail
umask 077

DATA_DIR="${PI_CLOUD_DATA_DIR:-/var/lib/pi-cloud}"
BACKUP_DIR="${PI_CLOUD_BACKUP_DIR:-/var/backups/pi-cloud}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
ARCHIVE="${BACKUP_DIR}/pi-cloud-${STAMP}.tar.gz"

mkdir -p "${BACKUP_DIR}"

if [ ! -d "${DATA_DIR}" ]; then
  echo "data dir missing: ${DATA_DIR}" >&2
  exit 1
fi

# 暂存目录放在 BACKUP_DIR 同文件系统下（仅存一致性 cloud.db 快照），避免整包复制 DATA_DIR 打满 /tmp
STAGE="$(mktemp -d "${BACKUP_DIR}/.stage.XXXXXX")"
trap 'rm -rf "$STAGE" "${ARCHIVE}.part"' EXIT

# 1) 使用 sqlite3（缺失时回退 Node 24 node:sqlite）在线备份一致性快照并校验完整性，绝不直接打包运行中的 WAL 文件
TAR_EXTRA_ARGS=()
if [ -f "${DATA_DIR}/cloud.db" ]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "${DATA_DIR}/cloud.db" ".timeout 5000" ".backup '${STAGE}/cloud.db'"
    if ! sqlite3 "${STAGE}/cloud.db" "PRAGMA integrity_check;" | grep -qx ok; then
      echo "sqlite integrity_check failed for backup snapshot: ${STAGE}/cloud.db" >&2
      exit 1
    fi
  elif command -v node >/dev/null 2>&1; then
    node -e '
      const { DatabaseSync, backup } = require("node:sqlite");
      (async () => {
        const src = new DatabaseSync(process.argv[1], { readOnly: true });
        try {
          src.exec("PRAGMA busy_timeout = 5000;");
          await backup(src, process.argv[2]);
        } finally {
          src.close();
        }
        const dst = new DatabaseSync(process.argv[2], { readOnly: true });
        try {
          const row = dst.prepare("PRAGMA integrity_check;").get();
          const val = row ? Object.values(row)[0] : null;
          if (val !== "ok") process.exit(2);
        } finally {
          dst.close();
        }
      })().catch((err) => { console.error(err); process.exit(1); });
    ' "${DATA_DIR}/cloud.db" "${STAGE}/cloud.db"
  else
    echo "sqlite3 CLI or Node 24 is required to snapshot ${DATA_DIR}/cloud.db safely" >&2
    exit 1
  fi
  TAR_EXTRA_ARGS+=(-C "${STAGE}" ./cloud.db)
fi

# 2) 直接流式打包 DATA_DIR + 一致性 cloud.db 快照；活写时 GNU tar 返回 1（file changed as we read it）视为告警，>= 2 才判失败
set +e
tar -czf "${ARCHIVE}.part" \
  -C "${DATA_DIR}" \
  --exclude='./workspace' \
  --exclude='./models' \
  --exclude='./voice-cache' \
  --exclude='./cache' \
  --exclude='./.cache' \
  --exclude='./.npm' \
  --exclude='./.local' \
  --exclude='./cloud.db' \
  --exclude='./cloud.db-wal' \
  --exclude='./cloud.db-shm' \
  --exclude='./cloud.db-journal' \
  --exclude='*.tmp' \
  --exclude='*.bak' \
  . \
  "${TAR_EXTRA_ARGS[@]}"
TAR_RC=$?
set -e
if [ "$TAR_RC" -eq 1 ]; then
  echo "[pi-cloud-backup] warning: tar exited 1 (files changed while reading live data); archive kept" >&2
elif [ "$TAR_RC" -ge 2 ]; then
  echo "[pi-cloud-backup] fatal: tar failed with exit code ${TAR_RC}" >&2
  exit "$TAR_RC"
fi

chmod 600 "${ARCHIVE}.part"
mv "${ARCHIVE}.part" "${ARCHIVE}"

# 留 7 天
find "${BACKUP_DIR}" -name 'pi-cloud-*.tar.gz' -type f -mtime +7 -delete

echo "backup written: ${ARCHIVE} ($(du -h "${ARCHIVE}" | cut -f1))"
