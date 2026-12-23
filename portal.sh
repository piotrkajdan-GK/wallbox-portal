#!/bin/bash
# Obsługa portalu na serwerze. Bez argumentów pokazuje listę poleceń.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

# Pliki robocze zawierają dane klientów, więc znikają zawsze, także po błędzie.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

confirm() {
  read -rp "Obecne dane portalu zostaną zastąpione. Wpisz TAK, żeby kontynuować: " answer
  [ "$answer" = TAK ] || { echo "Przerwano, nic się nie zmieniło."; exit 1; }
}

backup() { docker compose run --rm -T backup "$1" </dev/null; }

# Wczytuje plik kopii. Najpierw sprawdza go w całości, a potem podmienia dane w jednej transakcji, więc przy błędzie zostają obecne.
restore() {
  local sql=$tmp/dane.sql result=0
  echo 'set client_min_messages = warning; drop schema public cascade; create schema public;' > "$sql"
  docker compose exec -T db pg_restore --no-owner --no-acl -f - < "$1" >> "$sql" || { echo "BŁĄD: plik kopii jest uszkodzony. Dane portalu się nie zmieniły."; exit 1; }
  docker compose stop portal
  docker compose exec -T db psql -q -U portal -d portal -v ON_ERROR_STOP=1 --single-transaction < "$sql" >/dev/null || result=1
  docker compose up -d --wait portal
  [ $result = 0 ] || { echo "BŁĄD: nie udało się wczytać kopii. Dane portalu się nie zmieniły."; exit 1; }
  echo "Dane wczytane."
}

case "${1:-}" in
  kopia) backup "${2:-reczna}" ;;
  przywroc)
    [ -f "${2:-}" ] || { echo "Podaj plik, na przykład: sudo ./portal.sh przywroc kopie/portal-....dump"; ls -1 kopie; exit 1; }
    confirm
    backup przed-przywroceniem
    restore "$2"
    ;;
  przenies)
    echo "Wklej adres starej bazy. Na Render: baza wallbox-db, przycisk Connect, zakładka External."
    read -rsp "Adres (nie będzie widoczny): " SOURCE_URL
    echo
    export SOURCE_URL
    confirm
    backup przed-przeniesieniem
    file=$tmp/zrodlo.dump
    docker run --rm -e SOURCE_URL ${PRZENIES_SIEC:+--network "$PRZENIES_SIEC"} postgres:18-alpine sh -c 'pg_dump -Fc --no-owner --no-acl "$SOURCE_URL"' > "$file"
    restore "$file"
    ;;
  stan) docker compose ps; echo; ls -1t kopie | head -5 ;;
  logi) docker compose logs --tail 200 -f "${2:-portal}" ;;
  *)
    echo "sudo ./portal.sh stan              czy wszystko działa i ostatnie kopie"
    echo "sudo ./portal.sh logi [caddy]      dziennik portalu albo HTTPS"
    echo "sudo ./portal.sh kopia             kopia bazy teraz"
    echo "sudo ./portal.sh przywroc PLIK     powrót do kopii"
    echo "sudo ./portal.sh przenies          przeniesienie danych z Render"
    ;;
esac
