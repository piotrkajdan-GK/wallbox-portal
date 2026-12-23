#!/bin/sh
# Bez argumentu robi kopię co dobę. Z argumentem robi jedną, z tym dopiskiem w nazwie, i kończy.
set -u
umask 077
backup() {
  file="/kopie/portal-$(date -u +%Y%m%d-%H%M%S)${1:-}.dump"
  # Plik dostaje właściwą nazwę dopiero, gdy jest kompletny.
  if pg_dump -Fc --no-owner --no-acl -f "$file.tmp" && pg_restore -l "$file.tmp" >/dev/null; then
    mv "$file.tmp" "$file"
    echo "Kopia zapisana: kopie/$(basename "$file")"
  else
    rm -f "$file.tmp"
    echo "BŁĄD: kopia bazy się nie udała" >&2
    return 1
  fi
}
if [ $# -gt 0 ]; then
  backup "-$1"
  exit
fi
while true; do
  # Stare kopie usuwamy tylko po udanej nowej.
  backup && find /kopie -name 'portal-*.dump' -mtime +30 -delete
  sleep 86400
done
