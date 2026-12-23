#!/bin/bash
# Pierwsza instalacja i każda aktualizacja portalu. Uruchom: sudo ./instaluj.sh
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

[ "$(id -u)" = 0 ] || { echo "Uruchom z sudo: sudo ./instaluj.sh"; exit 1; }

if ! docker compose version >/dev/null 2>&1; then
  . /etc/os-release
  if [ "${ID:-}" != ubuntu ]; then
    echo "Zainstaluj najpierw Docker Engine z dodatkiem Compose: https://docs.docker.com/engine/install/"
    exit 1
  fi
  echo "Instaluję Dockera z repozytorium Ubuntu..."
  apt-get update -q
  apt-get install -y -q docker.io docker-compose-v2
fi

if [ ! -f .env ]; then
  # Nowe hasło nie pasowałoby do bazy, która już istnieje.
  if docker volume inspect wallbox-portal_db_data >/dev/null 2>&1; then
    echo "Na serwerze jest już baza portalu, ale brakuje pliku .env z hasłami. Skopiuj go z poprzedniego folderu portalu."
    exit 1
  fi
  read -rp "Domena portalu (np. ladowanie.firma.pl): " domain
  read -rp "E-mail do powiadomień o certyfikacie: " email
  [[ "$domain" =~ ^[A-Za-z0-9.-]+$ && "$email" =~ ^[^[:space:]@\$\'\"]+@[^[:space:]@\$\'\"]+$ ]] || { echo "Nieprawidłowa domena lub e-mail."; exit 1; }
  secret() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
  umask 077
  cat > .env.tmp <<EOF
DOMAIN=$domain
ACME_EMAIL=$email
ADMIN_PASSWORD=$(secret 12)
SESSION_SECRET=$(secret 32)
DB_PASSWORD=$(secret 24)
SIMULATOR=false
EOF
  mv .env.tmp .env
  created=1
fi
chmod 600 .env
mkdir -p kopie
chmod 700 kopie

# Przed aktualizacją zostaje kopia danych sprzed zmiany.
if [ -n "$(docker compose ps -q --status running db)" ]; then ./portal.sh kopia przed-aktualizacja; fi

docker compose build --pull portal
docker compose pull --ignore-buildable
docker compose up -d --wait --remove-orphans
# Caddy nie zauważa sam zmiany w swoim pliku.
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || echo "Uwaga: usługa HTTPS nie wczytała ustawień. Sprawdź: sudo ./portal.sh logi caddy"

domain=$(grep '^DOMAIN=' .env | cut -d= -f2-)
echo
echo "Portal działa: https://$domain"
echo "Adres dla wallboxów: wss://$domain/ocpp/"
if [ -n "${created:-}" ]; then
  echo "Login: admin"
  echo "Hasło: $(grep '^ADMIN_PASSWORD=' .env | cut -d= -f2-)"
  echo "Zapisz hasło w menedżerze haseł. Jest też w pliku .env."
else
  echo "Hasło administratora bez zmian. Jest w pliku .env: ADMIN_PASSWORD."
fi
echo "Jeśli strona się nie otwiera, sprawdź: sudo ./portal.sh logi caddy"
