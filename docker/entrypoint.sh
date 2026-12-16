#!/bin/sh
# 首启自举:空 /data 先 create(模板 COSPI_TEMPLATE,默认 plain),随后前台 daemon(PID1,优雅退场交 docker stop)。
set -e
cd "$COSPI_HOME"
if [ ! -f cospi.json ]; then
  echo "[entrypoint] 首次启动:cospi create --template ${COSPI_TEMPLATE:-plain} --no-install"
  cospi create . --template "${COSPI_TEMPLATE:-plain}" --no-install
fi
exec cospi start
