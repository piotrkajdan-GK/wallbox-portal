# GreenCloudEV na własnym serwerze

Instrukcja dla osoby, która ma dostęp do serwera. Cała instalacja to jeden skrypt. Uruchamia portal, bazę danych, HTTPS z automatycznym certyfikatem i codzienne kopie bazy.

## 1. Czego potrzeba

- **Serwer z Ubuntu 22.04 lub nowszym**, minimum 2 GB pamięci i 20 GB dysku, z dostępem przez SSH i `sudo`. Na innym Linuksie zainstaluj najpierw [Docker Engine](https://docs.docker.com/engine/install/). Skrypty nie działają na Windows Server.
- **Domena lub subdomena**, na przykład `ladowanie.firma.pl`, z rekordem A na publiczny adres IP serwera. Rekord AAAA dodaj tylko wtedy, gdy serwer ma działające IPv6.
- **Porty 80 i 443 otwarte z internetu.** Jeśli serwer stoi w biurze, przekieruj je na routerze. Łącze musi mieć publiczny adres IP.
- **Wolne porty 80 i 443 na serwerze.** Nie może ich zajmować inna strona ani Apache lub nginx.

Wybierz domenę od razu na stałe. Adres serwera jest wpisany w każdym wallboxie, więc jej zmiana oznacza zmianę ustawień na każdej stacji.

## 2. Zabezpieczenie serwera

Zrób to przed instalacją portalu:

```
sudo apt update && sudo apt upgrade -y
sudo apt install -y unzip ufw unattended-upgrades
sudo dpkg-reconfigure -plow unattended-upgrades
sudo ufw allow OpenSSH
sudo ufw allow 80,443/tcp
sudo ufw enable
```

Jeśli SSH działa na innym porcie niż 22, dopuść ten port przed `ufw enable`, bo inaczej stracisz dostęp.

Logowanie przez SSH ustaw na klucze, a logowanie hasłem wyłącz (`PasswordAuthentication no`). Najpierw sprawdź w drugim oknie, że klucz działa.

## 3. Instalacja

Skopiuj paczkę ze swojego komputera:

```
scp wallbox-portal-serwer.zip uzytkownik@adres-serwera:
```

Na serwerze:

```
sudo unzip wallbox-portal-serwer.zip -d /opt
cd /opt/wallbox-portal
sudo ./instaluj.sh
```

Skrypt zapyta o domenę i e-mail, a na końcu pokaże adres portalu, login i hasło. Zapisz hasło w menedżerze haseł. Skopiuj w bezpieczne miejsce także plik `.env`.

## 4. Przeniesienie danych z Render

Pomiń ten krok, jeśli zaczynasz od pustego portalu. Zrób to, gdy nikt nie ładuje. Dane z nowego portalu zostaną zastąpione.

1. Na Render otwórz bazę `wallbox-db`, kliknij **Connect** i skopiuj adres z zakładki **External**.
2. Na serwerze uruchom `sudo ./portal.sh przenies` i wklej adres.
3. Zaloguj się do nowego portalu i sprawdź stacje, karty i historię. Hasło administratora jest nowe, z serwera. Konta właścicieli mają dotychczasowe hasła.

Portal na Render wyłącz dopiero po przepięciu wszystkich stacji. Ładowania zapisane tam po przeniesieniu danych nie trafią na nowy serwer.

## 5. Przepięcie stacji

Zacznij od jednej stacji, najlepiej w biurze.

1. W aplikacji producenta wpisz adres `wss://TWOJA-DOMENA/ocpp/`, ze znakiem `/` na końcu. Charge point ID zostaje bez zmian.
2. Zapisz i zrestartuj stację. W portalu powinna być online.
3. Uruchom i zatrzymaj jedno ładowanie.

## 6. Hasło dla każdej stacji

Bez hasła każdy, kto zna numer stacji, może się pod nią podszyć. Portal wymienia takie stacje na dole strony „Stacje”.

1. Otwórz szczegóły stacji i kliknij **Zabezpiecz hasłem**. Zapisz hasło, bo portal pokaże je tylko raz.
2. Jeśli stacja nie przyjęła hasła, wpisz je w aplikacji producenta. [Morek](https://morek.freshdesk.com/en/support/solutions/articles/204000001150) ma tam pole Authorization Key.
3. Zrestartuj stację. Gdy hasło działa, w szczegółach widać „Działa, stacja się nim przedstawia”.

Do czasu, aż stacja pierwszy raz użyje hasła, łączy się jak dotąd. Nadanie hasła jej nie odetnie.

**Teltonika:** jej [dokumentacja](https://wiki.teltonika-energy.com/view/OCPP_1.6_JSON_guide) podaje, że `SecurityProfile` ma domyślnie wartość 0, a przy połączeniu przez internet zaleca 2 lub 3. Jeśli po restarcie hasło nie jest potwierdzone, w „Ustawieniach OCPP” zmień `SecurityProfile` na 2 i zrestartuj stację. Zrób to przy stacji, z aplikacją pod ręką, bo przy problemie z certyfikatem może się nie połączyć. Nie sprawdzaliśmy tego jeszcze na prawdziwej stacji.

## 7. Kopie zapasowe

Kopia bazy powstaje codziennie w `/opt/wallbox-portal/kopie` i zostaje tam 30 dni. **Te kopie leżą na tym samym serwerze**, więc nie pomogą po awarii dysku ani włamaniu. Kopiuj ten katalog i plik `.env` codziennie w inne miejsce, na przykład na firmowy NAS. Kopie zawierają dane klientów, więc miejsce docelowe też musi być chronione.

Raz na kwartał sprawdź przywrócenie na innej maszynie.

## Codzienna obsługa

| Co | Polecenie w `/opt/wallbox-portal` |
| --- | --- |
| Stan i ostatnie kopie | `sudo ./portal.sh stan` |
| Dziennik portalu | `sudo ./portal.sh logi` |
| Dziennik HTTPS i certyfikatu | `sudo ./portal.sh logi caddy` |
| Kopia teraz | `sudo ./portal.sh kopia` |
| Powrót do kopii | `sudo ./portal.sh przywroc kopie/NAZWA.dump` |

**Aktualizacja portalu:** `sudo unzip -o nowa-paczka.zip -d /opt`, potem `sudo ./instaluj.sh`. Dane i hasła zostają, a przed aktualizacją powstaje kopia. Uruchamiaj `sudo ./instaluj.sh` także raz w miesiącu bez nowej paczki, żeby pobrać poprawki bezpieczeństwa bazy i HTTPS.

**Zmiana hasła administratora:** zmień `ADMIN_PASSWORD` w pliku `.env`, bez znaków `$`, `#` i cudzysłowów, i uruchom `sudo ./instaluj.sh`. Wszystkie sesje administratora wygasną.

**Nie uruchamiaj** `docker compose down -v`, bo usuwa bazę danych.
