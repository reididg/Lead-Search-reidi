#!/bin/bash
# Обновляет код из GitHub и пересобирает бота. Если сборка не удалась, остаётся прежняя рабочая версия.
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/leadhunter}"
BRANCH="${BRANCH:-claude/dreamy-mccarthy-c6f1mk}"
cd "$APP_DIR"
git fetch --quiet origin "$BRANCH"
if [ "$(git rev-parse HEAD)" = "$(git rev-parse FETCH_HEAD)" ] && [ -f server/dist/index.js ]; then
  echo "Уже последняя версия"; exit 0
fi
git reset --hard --quiet FETCH_HEAD
npm ci --workspace server --no-audit --no-fund --loglevel=error
rm -rf server/dist-new
(cd server && npx tsc -p tsconfig.build.json --outDir dist-new)
rm -rf server/dist && mv server/dist-new server/dist
echo "Обновлено до $(git rev-parse --short HEAD)"
