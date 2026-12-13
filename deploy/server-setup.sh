#!/bin/bash
# LeadHunter: автоустановка на чистый сервер Ubuntu (Oracle, Google Cloud и подобные).
# Oracle: вставьте в поле «cloud-init script». Google Cloud: в поле «Startup script» (Automation).
# ПЕРЕД ВСТАВКОЙ замените ДВА значения ниже (оставьте одинарные кавычки).

TELEGRAM_BOT_TOKEN='ВСТАВЬТЕ_ТОКЕН_ОТ_BOTFATHER'
PAIRING_CODE='ПРИДУМАЙТЕ_КОД_8_ЛАТИНСКИХ_БУКВ_ИЛИ_ЦИФР'

# ---- дальше менять ничего не нужно ----
REPO='https://github.com/reididg/Lead-Search-reidi.git'
BRANCH='claude/dreamy-mccarthy-c6f1mk'

# Установка выполняется один раз. Некоторые облака запускают скрипт при каждой перезагрузке.
[ -f /var/lib/leadhunter-setup-done ] && exit 0

exec > /var/log/leadhunter-setup.log 2>&1
set -euxo pipefail

if ! [[ "$TELEGRAM_BOT_TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]{30,}$ ]]; then echo "Токен не заменён или неверный"; exit 1; fi
if ! [[ "$PAIRING_CODE" =~ ^[A-Za-z0-9]{8,32}$ ]]; then echo "Код привязки не заменён или неверный"; exit 1; fi

export DEBIAN_FRONTEND=noninteractive
# Небольшому серверу (1 ГБ памяти) для сборки нужен файл подкачки.
if ! swapon --show | grep -q .; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
apt-get update -y
apt-get install -y curl git build-essential python3 ca-certificates
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs

id leadhunter >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin leadhunter
mkdir -p /var/lib/leadhunter && chown leadhunter:leadhunter /var/lib/leadhunter && chmod 700 /var/lib/leadhunter
rm -rf /opt/leadhunter
git clone --branch "$BRANCH" "$REPO" /opt/leadhunter
chown -R leadhunter:leadhunter /opt/leadhunter
chmod +x /opt/leadhunter/deploy/update.sh

umask 077
cat > /etc/leadhunter.env <<ENV
TELEGRAM_BOT_TOKEN=$TELEGRAM_BOT_TOKEN
PAIRING_CODE=$PAIRING_CODE
BRANCH=$BRANCH
DATA_DIR=/var/lib/leadhunter
TZ=Europe/Riga
NODE_ENV=production
ENV
chown root:leadhunter /etc/leadhunter.env && chmod 640 /etc/leadhunter.env

cat > /etc/systemd/system/leadhunter.service <<'UNIT'
[Unit]
Description=LeadHunter Telegram bot
After=network-online.target
Wants=network-online.target

[Service]
User=leadhunter
WorkingDirectory=/opt/leadhunter
EnvironmentFile=/etc/leadhunter.env
# Перед каждым запуском подтягиваем новую версию. Ошибка обновления не мешает запуску прежней.
ExecStartPre=-/opt/leadhunter/deploy/update.sh
ExecStart=/usr/bin/node /opt/leadhunter/server/dist/index.js
TimeoutStartSec=900
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now leadhunter
touch /var/lib/leadhunter-setup-done
echo "Установка завершена"
