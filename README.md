# GreenCloudEV

Portal operatora i serwer OCPP 1.6J w jednej aplikacji. To wersja testowa, a nazwa jest tymczasowa.

Nazwy techniczne (`wallbox-portal`, `wallbox-db`) zostają bez zmian. Zmiana w `render.yaml` albo `compose.yaml` mogłaby utworzyć nową, pustą bazę i inny adres dla stacji.

Co potrafi:

- pokazuje na żywo status stacji, moc i energię,
- autoryzuje i zatrzymuje ładowanie z przeglądarki,
- autoryzuje ładowanie kartami RFID (dodawanie, blokowanie, wykrywanie nieznanych kart),
- zapisuje historię sesji i dziennik wszystkich komunikatów OCPP,
- tworzy raport kWh na kartę za wybrany okres i zapisuje go do Excela lub CSV,
- dzieli stacje między organizacje z kontami w trzech rolach,
- przechowuje dane do faktury i przypomina o końcu subskrypcji,
- zapisuje logi stacji do pliku na potrzeby serwisu,
- odczytuje i zmienia ustawienia OCPP stacji,
- ma wbudowany symulator stacji.

## Uruchomienie na komputerze

Potrzebny jest Node.js 22.18 lub nowszy. Bazy danych nie trzeba instalować.

```
npm install
npm run demo
```

Adres portalu i hasło pojawią się w terminalu. Dane i hasło są w katalogu `data/`. W terminalu jest też adres dla wallboxa w tej samej sieci Wi-Fi.

Na Windows bez instalowania Node.js: paczka z katalogiem `windows/` i plikiem `node.exe` w głównym folderze. Zobacz `windows/INSTRUKCJA.txt`.

## Uruchomienie na Render

1. W [panelu Render](https://dashboard.render.com) wybierz **New > Blueprint** i wskaż to repozytorium. Plik `render.yaml` tworzy aplikację i bazę w darmowym planie.
2. Hasło do portalu znajdziesz w ustawieniach usługi `wallbox-portal`, w zakładce **Environment**, pod nazwą `ADMIN_PASSWORD`.

Ograniczenia darmowego planu: baza wygasa po 30 dniach od utworzenia, nie ma kopii zapasowych, a aplikacja zasypia po 15 minutach bez ruchu i budzi się około minuty. Podłączona stacja wysyła Heartbeat co 5 minut, co powinno utrzymać aplikację aktywną.

## Uruchomienie na własnym serwerze

Opis krok po kroku jest w pliku [INSTRUKCJA-SERWER.md](INSTRUKCJA-SERWER.md). Instalacja i każda aktualizacja to `sudo ./instaluj.sh`, a kopie i przenoszenie danych obsługuje `sudo ./portal.sh`.

## Podłączenie TeltoCharge

1. W aplikacji Teltonika otwórz ustawienia OCPP.
2. Wpisz adres serwera: `wss://<adres-aplikacji>.onrender.com/ocpp/`. Znak `/` na końcu jest wymagany.
3. Jako Charge point ID wpisz numer seryjny stacji.
4. Włącz OCPP, zapisz i zrestartuj stację.
5. W portalu pojawi się „Nowe stacje próbują się połączyć”. Kliknij **Dodaj tę stację**. Stacja połączy się przy następnej próbie.

### Scenariusz testu

1. Podłącz auto i kliknij **Autoryzuj ładowanie**. Sprawdź energię i moc, a potem kliknij **Zatrzymaj ładowanie**.
2. Bez odłączania kabla spróbuj ponownie. Firmware 1.14.5 [odmawiał w tej sytuacji](https://community.teltonika.lt/t/re-starting-charging-via-ocpp-fails/13750). Pomaga odłączenie kabla, restart stacji albo nowszy firmware.
3. Przyłóż kartę, dodaj ją w portalu i przyłóż ponownie. Potem zablokuj kartę i sprawdź odmowę.
4. Wyłącz na chwilę Wi-Fi w trakcie ładowania i sprawdź, czy sesja ma na końcu poprawną energię.

### Zmiana ID stacji

Administrator poprawia ID przyciskiem „Edytuj” przy stacji. Sesje, limity i logi zostają. Stacja łączy się ponownie dopiero wtedy, gdy ma to samo ID w swojej aplikacji. ID nie można zmienić, gdy połączona stacja ładuje auto.

### Gdy coś nie działa

| Objaw | Co sprawdzić |
| --- | --- |
| Stacji nie ma w portalu | Internet w stacji, `/` na końcu adresu, `wss://` na początku. Jeśli to nie pomaga, stacja może nie ufać certyfikatowi serwera |
| Widać energię, ale nie moc | W ustawieniach OCPP stacji sprawdź `MeterValuesSampledData` |
| Ładowanie rusza bez autoryzacji | W ustawieniach OCPP stacji sprawdź `PlugAndChargeNoAuth` |
| Cokolwiek innego | Dziennik komunikatów w szczegółach stacji |

## Organizacje i uprawnienia

Administrator loguje się loginem `admin` i hasłem `ADMIN_PASSWORD`. Tworzy organizacje, przydziela im stacje i zakłada konta. Organizacja może mieć wiele kont, także wielu właścicieli. Każde konto działa tylko w swojej organizacji.

Role są wzorowane na [Zaptec](https://docs.zaptec.com/docs/roles-and-permissions):

| | Właściciel | Użytkownik | Serwis |
| --- | --- | --- | --- |
| Status stacji, start ładowania | tak | tak | tak |
| Zatrzymanie ładowania | każde | tylko własne | każde |
| Sesje | całej organizacji | tylko własne | nie |
| Raporty, karty RFID, dane do faktury | tak | nie | nie |
| Limit prądu, blokada kabla, logi stacji | tak | nie | tak |
| Prąd od instalatora, rodzaj stacji, ustawienia OCPP, restart | nie | nie | tak |

Własne ładowania użytkownika to te, które uruchomił w portalu, i te z karty przypisanej do jego konta. Serwis nie widzi w portalu, kto ładuje, ale logi stacji zawierają numery kart.

- Stacja należy najwyżej do jednej organizacji.
- Karta działa tylko na stacjach swojej organizacji. Karta bez organizacji działa tylko na stacjach bez organizacji.
- Ten sam numer karty może być dodany w kilku organizacjach niezależnie.
- Sesja zostaje w historii organizacji, do której stacja należała w chwili startu.
- Konto organizacji widzi logi stacji dopiero od chwili jej przydzielenia.

### Zmiana posiadacza karty

Po zmianie nazwy lub posiadacza wcześniejsze ładowania zostają przy poprzedniej osobie. Opcja „To tylko poprawka” zmienia też wcześniejsze ładowania obecnego posiadacza. Pierwsze wpisanie posiadacza zawsze uzupełnia historię. Każdą zmianę pokazuje „Historia” przy karcie.

### Subskrypcja

Daty ustawia administrator. Na 30 dni przed końcem przypomnienie widzi właściciel i administrator. Właściciel może poprosić o przedłużenie, a administrator przedłuża je o rok. Portal nie pobiera płatności, nie wysyła wiadomości i po upływie terminu niczego nie blokuje.

## Status sesji

| Status | Kiedy |
| --- | --- |
| Trwa | Sesja nie ma końca |
| Zatrzymane z portalu | Powód `Remote` |
| Zatrzymane przy stacji | Karta, odłączenie auta i pozostałe zwykłe powody |
| Błąd | Brak autoryzacji, zanik zasilania, restart, zatrzymanie awaryjne, utracony koniec sesji |

## Limit prądu ładowania

Limit z portalu ma działać tylko w dół. Administrator wpisuje przy stacji prąd ustawiony przez instalatora, a portal nie przyjmie wyższego limitu. Sam limit zmienia administrator albo właściciel organizacji. Portal ponawia limit po każdym starcie stacji.

Limit jest wysyłany jako `ChargePointMaxProfile` na najwyższym poziomie stosu, bo [inne profile TeltoCharge przyjmuje, ale ich nie stosuje](https://community.teltonika.lt/t/teltocharge-evc16150-fw-v1-16-4-ocpp-txdefaultprofile-txprofile-accepted-but-not-applied/22369). Jeśli zmierzony prąd przekracza limit, portal pokazuje ostrzeżenie.

Limit z portalu nie zastępuje zabezpieczeń ani DLM. Na forum Teltoniki [pracownik producenta pisze](https://community.teltonika.lt/t/power-limit-for-dynamic-load-balancing/13536), że OCPP ma pierwszeństwo przed ustawieniami lokalnymi, dlatego działanie DLM z włączonym OCPP trzeba sprawdzić na miejscu.

### Stacje podwójne

Stacja z dwoma złączami, na przykład Morek CORE 2x22 kW, to jedna stacja z jednym ID. Każde złącze ma w portalu numer, własny status, sesję i limit. Cała stacja należy do jednej organizacji.

Limit stacji i prąd od instalatora dotyczą sumy złączy (`ChargePointMaxProfile` na złączu 0). Limit złącza jest wysyłany jako `TxDefaultProfile` na tym złączu. Ostrzeżenie o limicie stacji porównuje go z sumą prądów wszystkich sesji. Portal zna najwyższy prąd fazowy sesji, więc dwa auta jednofazowe na różnych fazach mogą dać ostrzeżenie na wyrost.

Działanie na prawdziwej stacji podwójnej nie zostało sprawdzone. Symulator zakłada zachowanie zgodne ze standardem OCPP.

## Blokada kabla w gnieździe

Przy stacji z gniazdem administrator i właściciel mają suwak „Zostaw kabel zablokowany w gnieździe” oraz przycisk „Zwolnij kabel”. Suwak ustawia klucz OCPP `UnlockConnectorOnEVSideDisconnect`, a przycisk wysyła `UnlockConnector`.

- Rygiel zamyka się dopiero przy ładowaniu, więc blokada zaczyna działać od następnej sesji. Po zwolnieniu kabla jest tak samo.
- [TeltoCharge w trybie AUTO](https://wiki.teltonika-energy.com/view/Functionalities) trzyma kabel zablokowany, dopóki drugi koniec jest podłączony do auta. Najpierw trzeba odłączyć auto.
- OCPP nie podaje, czy stacja ma gniazdo. Portal rozpoznaje kody modeli Morek i część kodów Teltoniki, a w pozostałych przypadkach wybiera administrator („Rodzaj stacji”).
- [Morek](https://wiki.morek.eu/en/support/solutions/articles/204000076461-useful-ocpp-keys-for-smart-ac-charger) opisuje ten klucz dla modeli z gniazdem i zaleca restart po zmianie większości ustawień. Teltonika też ma go na liście, ale nie wiadomo, czy odpowiada opcji „Cable lock” z jej aplikacji.

## Zmienne środowiskowe

| Nazwa | Znaczenie |
| --- | --- |
| `ADMIN_PASSWORD` | Hasło administratora (login `admin`). Wymagane poza trybem demo |
| `SESSION_SECRET` | Klucz podpisujący sesje logowania. Bez niego restart wylogowuje operatora |
| `DATABASE_URL` | Adres PostgreSQL. Bez niego dane są zapisywane w `data/` |
| `SIMULATOR` | `true` włącza wirtualną stację |
| `PORT` | Port HTTP, domyślnie 3000 |

## Testy

```
npm run typecheck
npm test
```

`TEST_DATABASE_URL` i `TEST_DATABASE_URL_2` uruchamiają te same testy na dwóch pustych bazach PostgreSQL.

Osobny symulator w terminalu: `npm run simulator -- ws://localhost:3000/ocpp/ TEST-1`. Stacja podwójna bez hasła: `npm run simulator -- ws://localhost:3000/ocpp/ TEST-2 "" 2`.

## Bezpieczeństwo

- **Stacje.** Portal rozpoznaje stację tylko po ID. Kto zna adres serwera i ID stacji, może się pod nią podszyć i wysłać fałszywe ładowania, więc nie publikuj numerów stacji.
- **Dziennik działań.** Administrator widzi logowania i zmiany z adresem IP, z ostatnich 12 miesięcy. Haseł w nim nie ma.
- **Logowanie.** 10 nieudanych prób na konto i 50 na adres IP w ciągu kwadransa.

Czego jeszcze nie ma: logowania dwuskładnikowego i osobnych kont administratorów. Obecnie jest jedno wspólne konto `admin`.
