const $ = (id) => document.getElementById(id);
const main = $("main");
const dialog = $("dialog");

let state;
let events;
let simulatorCard = "";

// --- Pomocnicze ---

/** Buduje element. Tekst trafia do DOM jako tekst, więc dane ze stacji nie wykonają kodu. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : value);
  }
  el.append(...children.flat().filter((c) => c !== undefined && c !== null && c !== false));
  return el;
}

async function api(path, method = "GET", body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body && { "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/login") showLogin();
  if (!res.ok) throw new Error(data.error ?? `Błąd ${res.status}`);
  return data;
}

let toastTimer;
function toast(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 6000);
}

/** Przycisk, który blokuje się na czas pracy i pokazuje błąd. */
function action(label, run, props = {}) {
  return h("button", { type: "button", ...props, onclick: async (e) => {
    const button = e.currentTarget;
    button.disabled = true;
    try {
      const message = await run();
      if (message) toast(message);
    } catch (err) {
      toast(err.message);
    } finally {
      button.disabled = false;
    }
  } }, label);
}

const select = (f) => h("select", { name: f.name }, f.options.map(([value, label]) => h("option", { value, selected: String(value) === String(f.value ?? "") }, label)));

function openForm({ title, fields = [], content, submit, onsubmit }) {
  const error = h("p", { class: "error", role: "alert" });
  const form = h("form", { onsubmit: async (e) => {
    e.preventDefault();
    try {
      const message = await onsubmit(Object.fromEntries(new FormData(form)), form);
      if (message === KEEP_OPEN) return;
      dialog.close();
      if (message) toast(message);
    } catch (err) {
      error.textContent = err.message;
    }
  } },
    h("h2", {}, title),
    fields.map((f) => h("label", {}, f.label, f.options ? select(f) : h("input", { name: f.name, type: f.type ?? "text", value: f.value ?? "", required: f.required, [f.type === "number" ? "min" : "minlength"]: f.min, [f.type === "number" ? "max" : "maxlength"]: f.max, autocomplete: f.autocomplete ?? "off" }), f.hint && h("span", { class: "hint" }, f.hint))),
    content,
    error,
    h("div", { class: "actions" }, h("button", { class: "primary" }, submit), h("button", { type: "button", onclick: () => dialog.close() }, "Anuluj")),
  );
  dialog.replaceChildren(form);
  dialog.showModal();
}

const number = (value, digits = 0) => value.toLocaleString("pl-PL", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const dateTime = (value) => (value ? new Date(value).toLocaleString("pl-PL", { dateStyle: "short", timeStyle: "medium" }) : "–");
const energy = (t) => {
  const end = t.meter_stop ?? t.meter_last;
  return end === null ? "–" : `${number((end - t.meter_start) / 1000, 2)} kWh`;
};
function duration(from, to) {
  const minutes = Math.max(0, Math.floor((new Date(to ?? Date.now()) - new Date(from)) / 60000));
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
}
const who = (t) => (t.source === "portal" ? "Operator (portal)" : t.card_label ? `Karta: ${t.card_label}` : `Karta ${t.id_tag}`);

const STATUS = {
  Available: ["Wolna", "free"],
  Preparing: ["Auto podłączone, czeka na autoryzację", "waiting"],
  Charging: ["Ładuje", "charging"],
  SuspendedEV: ["Auto wstrzymało ładowanie", "charging"],
  SuspendedEVSE: ["Stacja wstrzymała ładowanie", "waiting"],
  Finishing: ["Zakończono, odłącz kabel", "waiting"],
  Reserved: ["Zarezerwowana", "waiting"],
  Unavailable: ["Niedostępna", "off"],
  Faulted: ["Awaria", "fault"],
};
const STOP_REASON = {
  Remote: "Zatrzymane z portalu", Local: "Zatrzymane przy stacji", EVDisconnected: "Odłączono auto", DeAuthorized: "Brak autoryzacji",
  Lost: "Utracono dane o końcu", PowerLoss: "Brak zasilania", SoftReset: "Restart stacji", HardReset: "Restart stacji",
  Reboot: "Restart stacji", EmergencyStop: "Zatrzymanie awaryjne", UnlockCommand: "Odblokowano gniazdo", Other: "Inny powód",
};
const AUTH = { Blocked: "Karta zablokowana", Invalid: "Brak autoryzacji" };

const KEEP_OPEN = Symbol();
const NO_ORG = "Bez organizacji";
const isAdmin = () => state.account.admin;
const orgOptions = () => [["", NO_ORG], ...state.organizations.map((o) => [o.id, o.name])];
const orgName = (row) => isAdmin() && (row.org_name ?? NO_ORG);

// --- Stacje ---

/** Limit jest skuteczny dopiero, gdy potwierdza to pomiar. Stacja potrafi go przyjąć i nie zastosować. */
function limitExceeded(station) {
  if (station.limit_state !== "applied" || station.limit_a === null) return undefined;
  return station.transactions.find((t) => t.current_a > station.limit_a + 1 && new Date(t.meter_at) - new Date(station.limit_at) > 60_000);
}

function limitNote(station) {
  const { limit_a: limit, limit_state: status } = station;
  if (limit === null && !status) return undefined;
  const label = limit === null ? "Usunięcie limitu prądu" : `Limit prądu ${limit} A`;
  if (status === "rejected") return h("p", { class: "error" }, `${label}: stacja odrzuciła zmianę.`);
  if (status === "pending") return h("p", { class: "hint" }, `${label}: czeka na połączenie ze stacją.`);
  const over = limitExceeded(station);
  if (over) return h("p", { class: "error" }, `${label} nie działa: stacja podaje ${number(over.current_a, 1)} A.`);
  return h("p", { class: "hint" }, label);
}

const changeLimit = (station) => openForm({
  title: `Maksymalny prąd: ${station.name}`,
  submit: "Zapisz limit",
  fields: [
    ...(isAdmin() ? [{ name: "installerMaxA", label: "Prąd ustawiony przez instalatora (A)", type: "number", value: station.installer_max_a, required: true, min: 6, max: 80, hint: "Wartość z aplikacji Teltonika. Portal nie pozwoli jej przekroczyć." }] : []),
    { name: "limitA", label: "Limit z portalu (A na fazę)", type: "number", value: station.limit_a, min: 6, max: isAdmin() ? 80 : station.installer_max_a, hint: isAdmin() ? "Od 6 A do prądu ustawionego przez instalatora. Puste pole usuwa limit." : `Od 6 do ${station.installer_max_a} A. Puste pole usuwa limit.` },
  ],
  onsubmit: async (v) => {
    const saved = await api(`/stations/${encodeURIComponent(station.id)}/limit`, "PUT", v);
    if (saved.limit_state === "rejected") throw new Error("Stacja odrzuciła zmianę.");
    if (saved.limit_state === "pending") return "Zapisano. Stacja dostanie zmianę, gdy się połączy.";
    return saved.limit_a === null ? "Limit usunięty." : `Stacja przyjęła limit ${saved.limit_a} A. Sprawdź prąd podczas ładowania.`;
  },
});

function limitRow(station) {
  const canChange = isAdmin() || station.installer_max_a !== null;
  return h("div", { class: "connector" },
    limitNote(station) ?? h("p", { class: "hint" }, canChange ? "Bez limitu prądu z portalu" : "Limit prądu będzie dostępny, gdy administrator uzupełni dane stacji"),
    canChange && action("Zmień limit", () => changeLimit(station), { id: `limit-${station.id}` }));
}

const LOCK_NOTE = {
  pending: "Zmiana czeka na połączenie ze stacją.",
  reboot: "Zmiana zadziała po restarcie stacji.",
  rejected: "Stacja nie przyjęła tego ustawienia.",
};

const chooseOutlet = (station) => openForm({
  title: `Rodzaj stacji: ${station.name}`,
  submit: "Zapisz",
  fields: [{
    name: "outlet", label: "Wyjście", value: station.outlet_manual ? station.outlet : "",
    options: [["", `Rozpoznaj po modelu (${{ socket: "gniazdo", cable: "kabel" }[station.outlet_detected] ?? "nierozpoznany"})`], ["socket", "Gniazdo"], ["cable", "Zintegrowany kabel"]],
    hint: "Suwak blokady kabla pojawia się tylko przy stacji z gniazdem.",
  }],
  onsubmit: (v) => api(`/stations/${encodeURIComponent(station.id)}/outlet`, "PUT", v).then(() => "Zapisano rodzaj stacji."),
});

function cableRow(station) {
  if (station.outlet !== "socket") {
    return isAdmin() && !station.outlet && h("div", { class: "connector" },
      h("p", { class: "hint" }, "Nie udało się rozpoznać, czy stacja ma gniazdo czy kabel"), action("Wybierz", () => chooseOutlet(station), { id: `outlet-${station.id}` }));
  }
  const path = `/stations/${encodeURIComponent(station.id)}`;
  const toggle = async (e) => {
    const box = e.target;
    box.disabled = true;
    try {
      const { cable_lock: locked, cable_lock_state: status } = await api(`${path}/cable-lock`, "PUT", { locked: box.checked });
      toast(LOCK_NOTE[status] ?? (locked ? "Stacja przyjęła ustawienie. Kabel zostanie zablokowany od następnego ładowania." : "Kabel będzie się zwalniał po odłączeniu od auta. Jeśli jest teraz zablokowany, użyj „Zwolnij kabel”."));
    } catch (err) {
      box.checked = !box.checked;
      toast(err.message);
    } finally {
      box.disabled = false;
    }
  };
  const unlock = async () => {
    const { status } = await api(`${path}/unlock`, "POST", { connectorId: 1 });
    return { Unlocked: "Kabel zwolniony.", UnlockFailed: "Stacja nie zdołała zwolnić kabla.", NotSupported: "Stacja nie obsługuje zdalnego zwolnienia kabla." }[status] ?? `Odpowiedź stacji: ${status}`;
  };
  const note = LOCK_NOTE[station.cable_lock_state];
  return h("div", { class: "connector" },
    h("div", {},
      h("label", { class: "switch" }, h("input", { type: "checkbox", role: "switch", id: `lock-${station.id}`, checked: station.cable_lock === true, onchange: toggle }), "Zostaw kabel zablokowany w gnieździe"),
      h("p", { class: station.cable_lock_state === "rejected" ? "error" : "hint" }, note ?? (station.cable_lock ? "Kabel zostaje w stacji także po odłączeniu od auta." : "Kabel zwalnia się po odłączeniu od auta."))),
    action("Zwolnij kabel", unlock, { disabled: !station.online || station.transactions.length > 0, id: `unlock-${station.id}` }));
}

function connectorRow(station, connector) {
  const tx = station.transactions.find((t) => t.connector_id === connector.connector_id);
  const [label, tone] = !station.online ? ["Brak połączenia", "off"] : (STATUS[connector.status] ?? ["Czeka na pierwszy status", "off"]);
  const start = async () => {
    const { status } = await api(`/stations/${encodeURIComponent(station.id)}/start`, "POST", { connectorId: connector.connector_id });
    if (status === "Accepted") return connector.status === "Available" ? "Autoryzacja przyjęta. Podłącz auto, aby zacząć ładowanie." : "Autoryzacja przyjęta. Ładowanie zaraz ruszy.";
    return connector.status === "Finishing" ? "Stacja odmówiła. Odłącz i podłącz kabel albo zrestartuj stację, a potem spróbuj ponownie." : `Stacja odmówiła startu (${status}).`;
  };
  const stop = async () => {
    const { status } = await api(`/stations/${encodeURIComponent(station.id)}/stop`, "POST", { transactionId: tx.id });
    return status === "Accepted" ? "Stacja kończy ładowanie." : `Stacja odmówiła zatrzymania (${status}).`;
  };
  const key = `${station.id}-${connector.connector_id}`;
  return h("div", { class: "connector" },
    h("div", {},
      h("p", { class: `status s-${tone}` }, station.connectors.length > 2 ? `Złącze ${connector.connector_id}: ${label}` : label),
      connector.error_code && h("p", { class: "error" }, `Błąd: ${connector.error_code}${connector.info ? ` (${connector.info})` : ""}`),
      tx && h("p", { class: "hint" }, `${who(tx)}, od ${dateTime(tx.started_at)}`),
    ),
    tx && h("dl", { class: "figures" },
      [["Energia", energy(tx)], ["Prąd", tx.current_a === null ? "–" : `${number(tx.current_a, 1)} A`], ["Moc", tx.power_w === null ? "–" : `${number(tx.power_w / 1000, 1)} kW`], ["Czas", duration(tx.started_at)]]
        .map(([dt, dd]) => h("div", {}, h("dt", {}, dt), h("dd", {}, dd)))),
    tx
      ? action("Zatrzymaj ładowanie", stop, { class: "danger", disabled: !station.online, id: `stop-${key}` })
      : action("Autoryzuj ładowanie", start, { class: "primary", disabled: !station.online || ["Unavailable", "Faulted"].includes(connector.status), id: `start-${key}` }),
  );
}

function connectorRows(station) {
  const real = station.connectors.filter((c) => c.connector_id > 0);
  return (real.length ? real : [{ connector_id: 1 }]).map((c) => connectorRow(station, c));
}

function simulatorControls() {
  const sim = state.simulator;
  const options = [...state.cards.map((c) => [c.id_tag, `${c.label}, ${c.org_name ?? NO_ORG}${c.blocked ? " (zablokowana)" : ""}`]), ["04NIEZNANA01", "Nieznana karta"]];
  if (!options.some(([id]) => id === simulatorCard)) simulatorCard = options[0][0];
  const select = h("select", { id: "sim-card", "aria-label": "Karta do przyłożenia", onchange: (e) => (simulatorCard = e.target.value) },
    options.map(([id, label]) => h("option", { value: id, selected: id === simulatorCard }, label)));
  const outcome = { Accepted: "Karta przyjęta.", Stopped: "Karta zakończyła ładowanie.", Blocked: "Odmowa: karta jest zablokowana.", Invalid: "Odmowa: tej karty nie ma na liście.", Ignored: "Trwa ładowanie rozpoczęte inaczej, więc ta karta go nie zakończy." };
  return h("div", { class: "connector" },
    h("p", { class: "hint" }, "Symulator: zagraj rolę kierowcy"),
    h("div", { class: "actions" },
      sim.plugged
        ? action("Odłącz auto", () => api("/simulator/unplug", "POST").then(() => {}), { id: "sim-plug" })
        : action("Podłącz auto", () => api("/simulator/plug", "POST").then(() => {}), { id: "sim-plug" }),
      h("div", {}, select),
      action("Przyłóż kartę", async () => outcome[(await api("/simulator/tap", "POST", { idTag: simulatorCard })).status], { id: "sim-tap" }),
    ));
}

const addStation = (id = "") => openForm({
  title: "Dodaj stację",
  submit: "Dodaj stację",
  fields: [
    { name: "id", label: "ID stacji (Charge point ID)", value: id, required: true, max: 64, hint: "Zwykle numer seryjny. Musi być taki sam jak w ustawieniach wallboxa." },
    { name: "name", label: "Nazwa", max: 80, hint: "Na przykład miejsce, w którym stoi." },
    { name: "password", label: "Hasło stacji (opcjonalne)", max: 40, hint: "Zostaw puste. Hasło nadasz później przyciskiem „Zabezpiecz hasłem” w szczegółach stacji." },
  ],
  onsubmit: async (values) => {
    await api("/stations", "POST", values);
    return "Stacja dodana. Połączy się przy najbliższej próbie.";
  },
});

const addCard = (idTag = "", orgId) => openForm({
  title: "Dodaj kartę RFID",
  submit: "Dodaj kartę",
  fields: [
    { name: "idTag", label: "Numer karty", value: idTag, required: true, max: 20, hint: "Nie znasz numeru? Przyłóż kartę do stacji, a numer pojawi się w portalu." },
    { name: "label", label: "Nazwa", required: true, max: 80, hint: "Na przykład imię kierowcy albo numer auta." },
    ...(isAdmin() ? [{ name: "orgId", label: "Organizacja", value: orgId, options: orgOptions(), hint: "Karta działa tylko na stacjach tej organizacji." }] : []),
  ],
  onsubmit: async (values) => {
    await api("/cards", "POST", values);
    return "Karta dodana. Można nią od razu ładować.";
  },
});

function unknownCardsPanel() {
  return state.unknownCards.length > 0 && h("section", { class: "panel notice" },
    h("h2", {}, "Nieznane karty"),
    h("div", { class: "rows" }, state.unknownCards.map((c) => h("div", { class: "bar" },
      h("div", {}, h("p", { class: "code" }, c.id_tag), h("p", { class: "hint" }, [c.station_name, dateTime(c.seen_at)].join(", "))),
      h("div", { class: "actions" },
        action("Dodaj kartę", () => addCard(c.id_tag, c.org_id), { id: `add-${c.station_id}-${c.id_tag}` }),
        action("Pomiń", () => api(`/unknown-cards/${encodeURIComponent(c.station_id)}/${encodeURIComponent(c.id_tag)}`, "DELETE").then(() => {}), { class: "quiet" }))))));
}

function stationsPage() {
  const unprotected = state.stations.filter((s) => s.id !== state.simulator?.stationId && !(s.has_password && s.password_confirmed));
  return [
    h("div", { class: "bar" }, h("h1", {}, "Stacje"), isAdmin() && action("Dodaj stację", () => addStation(), { id: "add-station" })),
    isAdmin() && unprotected.length > 0 && h("section", { class: "panel notice" },
      h("h2", {}, "Stacje bez działającego hasła"),
      h("p", { class: "hint" }, "Kto zna ID takiej stacji, może się pod nią podszyć. Otwórz stację i kliknij „Zabezpiecz hasłem”."),
      h("div", { class: "actions" }, unprotected.map((s) => h("a", { href: `#stacja/${encodeURIComponent(s.id)}` }, s.name)))),
    state.unknownStations?.length > 0 && h("section", { class: "panel notice" },
      h("h2", {}, "Nowe stacje próbują się połączyć"),
      h("div", { class: "rows" }, state.unknownStations.map((s) => h("div", { class: "bar" },
        h("div", {}, h("p", { class: "code" }, s.id), h("p", { class: "hint" }, `Ostatnia próba: ${dateTime(s.at)}`)),
        action("Dodaj tę stację", () => addStation(s.id)))))),
    unknownCardsPanel(),
    state.stations.map((s) => h("section", { class: "panel" },
      h("div", { class: "bar" },
        h("div", {}, h("h2", {}, s.name), h("p", { class: "hint" }, [orgName(s), s.id, s.vendor, s.model].filter(Boolean).join(", "))),
        isAdmin() && h("a", { href: `#stacja/${encodeURIComponent(s.id)}` }, "Szczegóły")),
      connectorRows(s),
      limitRow(s),
      cableRow(s),
      state.simulator?.stationId === s.id && simulatorControls())),
    state.stations.length === 0 && h("p", { class: "empty" }, isAdmin() ? "Nie ma jeszcze żadnej stacji. Wpisz w wallboxie adres serwera podany niżej, a stacja sama się tu zgłosi." : "Twoja organizacja nie ma jeszcze przydzielonych stacji. Przydziela je administrator."),
    isAdmin() && h("section", { class: "panel" },
      h("h2", {}, "Jak podłączyć wallbox"),
      h("dl", { class: "facts" },
        h("dt", {}, "Adres serwera OCPP"), h("dd", { class: "code" }, state.ocppUrls.map((url) => h("div", {}, url))),
        h("dt", {}, "Charge point ID"), h("dd", {}, "Numer seryjny stacji")),
      h("p", { class: "hint" }, state.ocppUrls.length > 1 ? "Komputer ma kilka adresów. Wybierz ten z sieci, w której jest wallbox. Znak „/” na końcu jest wymagany." : "Adres musi kończyć się znakiem „/”.")),
  ];
}

// --- Szczegóły stacji ---

async function stationPage(id) {
  const station = state.stations.find((s) => s.id === id);
  if (!station || !isAdmin()) return [h("p", {}, "Nie ma takiej stacji. ", h("a", { href: "#stacje" }, "Wróć do listy"))];
  const path = `/stations/${encodeURIComponent(id)}`;
  const messages = await api(`${path}/messages`);

  const rename = () => openForm({ title: "Zmień nazwę", submit: "Zapisz", fields: [{ name: "name", label: "Nazwa", value: station.name, required: true, max: 80 }], onsubmit: (v) => api(path, "PATCH", v).then(() => "Zapisano nazwę.") });
  const password = () => openForm({ title: "Hasło stacji", submit: "Zapisz hasło", fields: [{ name: "password", label: "Nowe hasło", max: 40, hint: "Od 32 do 40 znaków, takie samo jak AuthorizationKey w wallboxie. Puste pole wyłącza hasło." }], onsubmit: (v) => api(path, "PATCH", v).then(() => "Zapisano. Stacja połączy się ponownie.") });
  const secure = async () => {
    if (station.has_password && !confirm("Nadać stacji nowe hasło? Obecne przestanie działać.")) return;
    showStationPassword(station, await api(`${path}/secure`, "POST"));
  };
  const remove = async () => {
    if (!confirm(`Usunąć stację ${station.name}?`)) return;
    await api(path, "DELETE");
    location.hash = "#stacje";
    return "Stacja usunięta.";
  };
  const reset = async () => {
    if (!confirm("Zrestartować stację? Trwające ładowanie zostanie przerwane.")) return;
    return (await api(`${path}/reset`, "POST")).status === "Accepted" ? "Stacja restartuje się." : "Stacja odmówiła restartu.";
  };

  return [
    h("div", { class: "bar" }, h("div", {}, h("a", { href: "#stacje" }, "← Stacje"), h("h1", {}, station.name)),
      h("div", { class: "actions" }, action("Zmień nazwę", rename), action("Rodzaj stacji", () => chooseOutlet(station)), action("Zabezpiecz hasłem", secure, { id: "secure" }), action("Wpisz własne hasło", password), action("Restart", reset, { disabled: !station.online }), action("Usuń", remove, { class: "danger" }))),
    h("section", { class: "panel" },
      h("dl", { class: "facts" }, [
        ["ID", station.id], ["Organizacja", station.org_name ?? NO_ORG], ["Model", [station.vendor, station.model].filter(Boolean).join(" ") || "–"], ["Firmware", station.firmware ?? "–"], ["Numer seryjny", station.serial ?? "–"],
        ["Ostatni start", dateTime(station.booted_at)], ["Ostatni kontakt", dateTime(station.last_seen_at)], ["Wyjście", `${{ socket: "Gniazdo", cable: "Zintegrowany kabel" }[station.outlet] ?? "Nierozpoznane"}${station.outlet_manual ? " (wybrane ręcznie)" : station.outlet ? " (rozpoznane po modelu)" : ""}`], ["Prąd od instalatora", station.installer_max_a ? `${station.installer_max_a} A` : "Nie wpisano"], ["Hasło", !station.has_password ? "Brak: połączy się każdy, kto zna ID stacji" : station.password_confirmed ? "Działa, stacja się nim przedstawia" : "Nadane, ale stacja jeszcze go nie użyła. Do tego czasu nie jest wymagane"],
      ].flatMap(([dt, dd]) => [h("dt", {}, dt), h("dd", {}, dd)])),
      connectorRows(station),
      limitRow(station),
      cableRow(station)),
    h("section", { class: "panel" },
      h("div", { class: "bar" }, h("h2", {}, "Ustawienia OCPP"), action("Pokaż ustawienia", () => openConfig(path), { disabled: !station.online, id: "config" })),
      h("p", { class: "hint" }, "Lista ustawień jest pobierana prosto ze stacji.")),
    h("section", { class: "panel" },
      h("h2", {}, "Dziennik komunikatów"),
      messages.length === 0 ? h("p", { class: "empty" }, "Stacja nie wysłała jeszcze żadnego komunikatu.")
        : h("div", { class: "scroll" }, h("table", { class: "log" },
          h("thead", {}, h("tr", {}, ["Czas", "Kierunek", "Komunikat", "Treść"].map((t) => h("th", {}, t)))),
          h("tbody", {}, messages.map((m) => h("tr", {},
            h("td", { class: "nowrap" }, dateTime(m.at)),
            h("td", { class: "nowrap" }, m.direction === "in" ? "od stacji" : "do stacji"),
            h("td", { class: m.kind === "error" ? "error" : "" }, `${m.action ?? "?"}${{ call: "", result: " (odpowiedź)", error: " (błąd)" }[m.kind]}`),
            h("td", { class: "code" }, m.payload))))))),
  ];
}

function showStationPassword(station, { password, sent }) {
  const delivered = sent === "Accepted" || sent === "RebootRequired";
  dialog.replaceChildren(h("div", { class: "rows" },
    h("h2", {}, "Hasło stacji"),
    h("p", {}, delivered ? "Stacja przyjęła nowe hasło. Zrestartuj ją i sprawdź w szczegółach, czy hasło działa."
      : sent === null ? "Stacja jest offline, więc wpisz hasło w aplikacji producenta, w polu Authorization Key."
        : "Stacja nie przyjęła hasła przez internet. Wpisz je w aplikacji producenta, w polu Authorization Key."),
    h("dl", { class: "facts" }, h("dt", {}, "Stacja"), h("dd", {}, station.name), h("dt", {}, "Hasło"), h("dd", { class: "code", id: "station-password" }, password)),
    h("p", { class: "hint" }, "Zapisz hasło teraz, bo portal nie pokaże go drugi raz. Stacja będzie się łączyć jak dotąd, dopóki pierwszy raz nie użyje hasła. Od tej chwili będzie ono wymagane."),
    h("div", { class: "actions" },
      action("Kopiuj hasło", async () => { await navigator.clipboard.writeText(password); return "Skopiowano."; }, { class: "primary" }),
      h("button", { type: "button", onclick: () => dialog.close() }, "Zamknij"))));
  dialog.showModal();
}

async function openConfig(path) {
  const keys = await api(`${path}/config`);
  const edit = (k) => openForm({
    title: k.key, submit: "Wyślij do stacji", fields: [{ name: "value", label: "Wartość", value: k.value, max: 500 }],
    onsubmit: async ({ value }) => {
      const { status } = await api(`${path}/config`, "POST", { key: k.key, value });
      if (status === "Rejected" || status === "NotSupported") throw new Error(`Stacja odrzuciła zmianę (${status}).`);
      return status === "RebootRequired" ? "Zapisano. Zmiana zadziała po restarcie stacji." : "Stacja zapisała ustawienie.";
    },
  });
  dialog.replaceChildren(h("div", { class: "rows" },
    h("div", { class: "bar" }, h("h2", {}, "Ustawienia OCPP"), h("button", { type: "button", onclick: () => dialog.close() }, "Zamknij")),
    keys.map((k) => h("div", { class: "bar" }, h("div", {}, h("p", {}, k.key), h("p", { class: "hint code" }, k.value || "(puste)")), !k.readonly && action("Zmień", () => { dialog.close(); edit(k); })))));
  dialog.showModal();
}

// --- Sesje i karty ---

async function sessionsPage() {
  const list = await api("/transactions");
  return [
    h("h1", {}, "Sesje ładowania"),
    h("section", { class: "panel" }, list.length === 0 ? h("p", { class: "empty" }, "Nie było jeszcze żadnego ładowania.")
      : h("div", { class: "scroll" }, h("table", {},
        h("thead", {}, h("tr", {}, h("th", {}, "Początek"), h("th", {}, "Stacja"), isAdmin() && h("th", {}, "Organizacja"), h("th", {}, "Autoryzacja"), h("th", { class: "num" }, "Czas"), h("th", { class: "num" }, "Energia"), h("th", {}, "Wynik"))),
        h("tbody", {}, list.map((t) => h("tr", {},
          h("td", { class: "nowrap" }, dateTime(t.started_at)), h("td", {}, t.station_name), isAdmin() && h("td", {}, t.org_name ?? "–"), h("td", {}, who(t)),
          h("td", { class: "num" }, duration(t.started_at, t.stopped_at)), h("td", { class: "num" }, energy(t)),
          h("td", {}, AUTH[t.auth_status] ? h("span", { class: "error" }, AUTH[t.auth_status]) : t.stopped_at ? (STOP_REASON[t.stop_reason] ?? t.stop_reason) : "Trwa")))))))
  ];
}

const isoDay = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const monthRange = (offset) => {
  const now = new Date();
  return { from: isoDay(new Date(now.getFullYear(), now.getMonth() + offset, 1)), to: isoDay(new Date(now.getFullYear(), now.getMonth() + offset + 1, 0)) };
};
let range = monthRange(0);
let reportOrg = "all";

async function reportPage() {
  const field = (name, label) => h("label", {}, label, h("input", { type: "date", id: `report-${name}`, value: range[name], required: true, onchange: (e) => {
    if (!e.target.value) return;
    range = { ...range, [name]: e.target.value };
    render(true);
  } }));
  const preset = (label, offset) => h("button", { type: "button", id: `month${offset}`, onclick: () => { range = monthRange(offset); render(true); } }, label);
  const allOrgs = reportOrg === "all";
  const orgField = isAdmin() && h("label", {}, "Organizacja", h("select", { id: "report-org", onchange: (e) => { reportOrg = e.target.value; render(true); } },
    [["all", "Wszystkie"], ...state.organizations.map((o) => [o.id, o.name]), ["none", NO_ORG]].map(([value, label]) => h("option", { value, selected: String(value) === reportOrg }, label))));
  const form = h("div", { class: "actions period" }, orgField, field("from", "Od"), field("to", "Do (włącznie)"), preset("Ten miesiąc", 0), preset("Poprzedni miesiąc", -1));
  const page = (...content) => [h("h1", {}, "Raport"), h("section", { class: "panel" }, form, ...content)];
  if (range.from > range.to) return page(h("p", { class: "error" }, "Data „Od” musi być wcześniejsza niż „Do”."));

  const [y, m, d] = range.to.split("-").map(Number);
  const query = new URLSearchParams({
    from: new Date(`${range.from}T00:00`).toISOString(),
    to: new Date(y, m - 1, d + 1).toISOString(),
    org: reportOrg,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const report = await api(`/report?${query}`);
  if (!report.sessions) return page(h("p", { class: "empty" }, "W tym okresie nikt nie ładował."));
  const showOrg = isAdmin() && allOrgs;
  const kwh = (wh) => number(wh / 1000, 2);
  return page(
    h("div", { class: "scroll" }, h("table", {},
      h("thead", {}, h("tr", {}, showOrg && h("th", {}, "Organizacja"), h("th", {}, "Kto"), h("th", {}, "Numer karty"), h("th", { class: "num" }, "Ładowania"), h("th", { class: "num" }, "Energia (kWh)"))),
      h("tbody", {}, report.people.map((p) => h("tr", {}, showOrg && h("td", {}, p.org || NO_ORG), h("td", {}, p.who), h("td", { class: "code" }, p.cards.join(", ") || "–"), h("td", { class: "num" }, p.sessions), h("td", { class: "num" }, kwh(p.energyWh))))),
      h("tfoot", {}, h("tr", {}, h("th", {}, "Razem"), showOrg && h("th", {}), h("th", {}), h("th", { class: "num" }, report.sessions), h("th", { class: "num" }, kwh(report.energyWh)))))),
    h("div", { class: "bar" },
      h("p", { class: "hint" }, "Arkusz zawiera też listę wszystkich ładowań. Ładowanie liczy się do dnia, w którym się zaczęło."),
      h("a", { class: "button", href: `/api/report.xlsx?${query}`, download: "" }, "Pobierz arkusz Excel")));
}

function cardsPage() {
  const row = (c) => {
    const path = `/cards/${c.id}`;
    const move = () => openForm({
      title: `Przenieś kartę ${c.label}`, submit: "Przenieś",
      fields: [{ name: "orgId", label: "Organizacja", value: c.org_id, options: orgOptions(), hint: "Karta przestanie działać na stacjach obecnej organizacji. Dotychczasowe ładowania zostaną w jej historii." }],
      onsubmit: (v) => api(`${path}/organization`, "PUT", v).then(() => "Karta przeniesiona."),
    });
    return h("div", { class: "bar" },
      h("div", {}, h("p", {}, c.label), h("p", { class: "hint" }, h("span", { class: "code" }, c.id_tag), isAdmin() && `, ${orgName(c)}`)),
      h("div", { class: "actions" },
        h("span", { class: `status ${c.blocked ? "s-fault" : "s-free"}` }, c.blocked ? "Zablokowana" : "Aktywna"),
        action(c.blocked ? "Odblokuj" : "Zablokuj", () => api(path, "PATCH", { blocked: !c.blocked }).then(() => {}), { id: `block-${c.id}` }),
        isAdmin() && action("Przenieś", move, { class: "quiet" }),
        action("Usuń", async () => { if (confirm(`Usunąć kartę ${c.label}?`)) await api(path, "DELETE"); }, { class: "quiet" })));
  };
  return [
    h("div", { class: "bar" }, h("h1", {}, "Karty RFID"), action("Dodaj kartę", () => addCard(), { id: "add-card" })),
    unknownCardsPanel(),
    h("section", { class: "panel" },
      state.cards.length ? h("div", { class: "rows" }, state.cards.map(row)) : h("p", { class: "empty" }, "Nie ma jeszcze żadnej karty. Przyłóż kartę do stacji, a pojawi się tutaj do dodania.")),
  ];
}

// --- Organizacje (administrator) ---

/** Hasło widać tylko raz, bo serwer przechowuje jedynie jego skrót. */
function showPassword({ login, password }) {
  dialog.replaceChildren(h("div", { class: "rows stack" },
    h("h2", {}, "Dane do logowania"),
    h("dl", { class: "facts" }, h("dt", {}, "Adres"), h("dd", {}, location.origin), h("dt", {}, "Login"), h("dd", { class: "code" }, login), h("dt", {}, "Hasło"), h("dd", { class: "code", id: "new-password" }, password)),
    h("p", { class: "hint" }, "Zapisz hasło teraz, bo nie da się go później odczytać. Właściciel może je zmienić po zalogowaniu."),
    h("div", { class: "actions" },
      action("Kopiuj dane", async () => { await navigator.clipboard.writeText(`${location.origin}\nLogin: ${login}\nHasło: ${password}`); return "Skopiowano."; }, { class: "primary" }),
      h("button", { type: "button", onclick: () => dialog.close() }, "Zamknij"))));
  if (!dialog.open) dialog.showModal();
}

const editOrganization = (org) => openForm({
  title: org ? "Zmień nazwę organizacji" : "Dodaj organizację",
  submit: org ? "Zapisz" : "Dodaj organizację",
  fields: [{ name: "name", label: "Nazwa", value: org?.name, required: true, max: 80 }],
  onsubmit: async (v) => {
    await api(org ? `/organizations/${org.id}` : "/organizations", org ? "PATCH" : "POST", v);
    return org ? "Zapisano nazwę." : "Organizacja dodana. Teraz przydziel jej stacje i dodaj właściciela.";
  },
});

const addOwner = (org) => openForm({
  title: `Dodaj właściciela: ${org.name}`,
  submit: "Utwórz konto",
  fields: [{ name: "login", label: "Login", required: true, min: 3, max: 100, hint: "Najlepiej adres e-mail. Portal nie wysyła wiadomości, więc dane do logowania przekażesz samodzielnie." }],
  onsubmit: async (v) => {
    showPassword(await api(`/organizations/${org.id}/users`, "POST", v));
    return KEEP_OPEN;
  },
});

const assignStations = (org) => openForm({
  title: `Stacje: ${org.name}`,
  submit: "Zapisz przydział",
  content: [
    h("div", { class: "checks" }, state.stations.map((s) => {
      const taken = s.org_id !== null && s.org_id !== org.id;
      return h("label", { class: "check" }, h("input", { type: "checkbox", name: "station", value: s.id, checked: s.org_id === org.id, disabled: taken }), taken ? `${s.name} (należy do: ${s.org_name})` : s.name);
    })),
    h("p", { class: "hint" }, "Na przydzielonej stacji działają tylko karty tej organizacji. Wcześniejsze ładowania zostają w historii poprzedniego przydziału."),
  ],
  onsubmit: async (_v, form) => {
    await api(`/organizations/${org.id}/stations`, "PUT", { stationIds: new FormData(form).getAll("station") });
    return "Zapisano przydział stacji.";
  },
});

function organizationsPage() {
  if (!isAdmin()) return stationsPage();
  return [
    h("div", { class: "bar" }, h("h1", {}, "Organizacje"), action("Dodaj organizację", () => editOrganization(), { id: "add-org" })),
    state.organizations.length === 0 && h("p", { class: "empty" }, "Nie ma jeszcze żadnej organizacji. Dodaj pierwszą, przydziel jej stacje i utwórz konto właściciela."),
    state.organizations.map((org) => {
      const stations = state.stations.filter((s) => s.org_id === org.id);
      const remove = async () => {
        if (!confirm(`Usunąć organizację ${org.name} razem z kontami właścicieli?`)) return;
        await api(`/organizations/${org.id}`, "DELETE");
        return "Organizacja usunięta.";
      };
      return h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h2", {}, org.name), h("div", { class: "actions" }, action("Zmień nazwę", () => editOrganization(org), { class: "quiet" }), action("Usuń", remove, { class: "quiet danger" }))),
        h("div", { class: "connector" },
          h("div", {}, h("p", { class: "hint" }, "Stacje"), h("p", {}, stations.map((s) => s.name).join(", ") || "Brak przydzielonych stacji")),
          action("Przydziel stacje", () => assignStations(org), { id: `assign-${org.id}` })),
        h("div", { class: "connector" },
          h("div", {}, h("p", { class: "hint" }, "Karty RFID"), h("p", {}, String(state.cards.filter((c) => c.org_id === org.id).length))),
          action("Dodaj kartę", () => addCard("", org.id))),
        h("div", { class: "connector" }, h("p", { class: "hint" }, "Właściciele"), action("Dodaj właściciela", () => addOwner(org), { id: `owner-${org.id}` })),
        org.users.length > 0 && h("div", { class: "rows" }, org.users.map((u) => h("div", { class: "bar" },
          h("p", { class: "code" }, u.login),
          h("div", { class: "actions" },
            action("Nowe hasło", async () => { if (confirm(`Wygenerować nowe hasło dla ${u.login}? Obecne przestanie działać.`)) showPassword(await api(`/users/${u.id}/password`, "POST")); }, { class: "quiet" }),
            action("Usuń konto", async () => { if (confirm(`Usunąć konto ${u.login}?`)) await api(`/users/${u.id}`, "DELETE"); }, { class: "quiet danger" }))))));
    }),
  ];
}

const changePassword = () => openForm({
  title: "Zmień hasło",
  submit: "Zmień hasło",
  fields: [
    { name: "current", label: "Obecne hasło", type: "password", required: true, max: 200, autocomplete: "current-password" },
    { name: "next", label: "Nowe hasło", type: "password", required: true, min: 10, max: 200, autocomplete: "new-password", hint: "Co najmniej 10 znaków." },
  ],
  onsubmit: (v) => api("/password", "POST", v).then(() => "Hasło zmienione."),
});

// --- Dziennik działań ---

const AUDIT = [
  ["FAILED", /^\/login$/, "Nieudane logowanie"], ["POST", /^\/login$/, "Logowanie"], ["POST", /^\/password$/, "Zmiana własnego hasła"],
  ["POST", /^\/stations$/, "Dodanie stacji"], ["PATCH", /^\/stations\/([^/]+)$/, "Zmiana nazwy lub hasła stacji"], ["DELETE", /^\/stations\/([^/]+)$/, "Usunięcie stacji"],
  ["POST", /^\/stations\/([^/]+)\/start$/, "Autoryzacja ładowania"], ["POST", /^\/stations\/([^/]+)\/stop$/, "Zatrzymanie ładowania"],
  ["PUT", /^\/stations\/([^/]+)\/limit$/, "Zmiana limitu prądu"], ["PUT", /^\/stations\/([^/]+)\/cable-lock$/, "Zmiana blokady kabla"], ["POST", /^\/stations\/([^/]+)\/unlock$/, "Zwolnienie kabla"],
  ["PUT", /^\/stations\/([^/]+)\/outlet$/, "Zmiana rodzaju stacji"], ["POST", /^\/stations\/([^/]+)\/secure$/, "Nadanie hasła stacji"], ["POST", /^\/stations\/([^/]+)\/reset$/, "Restart stacji"], ["POST", /^\/stations\/([^/]+)\/config$/, "Zmiana ustawień OCPP"],
  ["POST", /^\/cards$/, "Dodanie karty"], ["PATCH", /^\/cards\/(\d+)$/, "Blokada lub odblokowanie karty nr"], ["DELETE", /^\/cards\/(\d+)$/, "Usunięcie karty nr"], ["PUT", /^\/cards\/(\d+)\/organization$/, "Przeniesienie karty nr"], ["DELETE", /^\/unknown-cards\/([^/]+)/, "Pominięcie nieznanej karty na stacji"],
  ["POST", /^\/organizations$/, "Dodanie organizacji"], ["PATCH", /^\/organizations\/(\d+)$/, "Zmiana nazwy organizacji nr"], ["DELETE", /^\/organizations\/(\d+)$/, "Usunięcie organizacji nr"], ["PUT", /^\/organizations\/(\d+)\/stations$/, "Przydział stacji organizacji nr"], ["POST", /^\/organizations\/(\d+)\/users$/, "Dodanie konta w organizacji nr"],
  ["POST", /^\/users\/(\d+)\/password$/, "Nowe hasło dla konta nr"], ["DELETE", /^\/users\/(\d+)$/, "Usunięcie konta nr"],
];
function auditText({ method, path }) {
  for (const [m, pattern, label] of AUDIT) {
    const found = m === method && pattern.exec(path);
    if (found) return found[1] ? `${label} ${decodeURIComponent(found[1])}` : label;
  }
  return `${method} ${path}`;
}

async function auditPage() {
  if (!isAdmin()) return [h("p", {}, "Ta strona jest dostępna tylko dla administratora.")];
  const list = await api("/audit");
  return [
    h("h1", {}, "Dziennik działań"),
    h("p", { class: "hint" }, "Logowania i zmiany z ostatnich 12 miesięcy. Widać 300 najnowszych."),
    h("section", { class: "panel" }, h("div", { class: "scroll" }, h("table", {},
      h("thead", {}, h("tr", {}, ["Czas", "Konto", "Działanie", "Adres IP"].map((t) => h("th", {}, t)))),
      h("tbody", {}, list.map((a) => h("tr", {}, h("td", { class: "nowrap" }, dateTime(a.at)), h("td", {}, a.login), h("td", { class: a.method === "FAILED" ? "error" : "" }, auditText(a)), h("td", { class: "nowrap" }, a.ip ?? "–"))))))),
  ];
}

// --- Widok ---

let renderId = 0;
async function render(force) {
  if (!state) return;
  // Odświeżenie w tle nie może przerwać wpisywania daty.
  if (force !== true && document.activeElement?.type === "date" && location.hash === "#raport") return;
  const current = ++renderId;
  const [page, param = ""] = (location.hash.slice(1) || "stacje").split("/");
  try {
    const content = page === "sesje" ? await sessionsPage() : page === "raport" ? await reportPage() : page === "karty" ? cardsPage() : page === "organizacje" ? organizationsPage() : page === "dziennik" ? await auditPage() : page === "stacja" ? await stationPage(decodeURIComponent(param)) : stationsPage();
    if (current !== renderId || !state) return;
    const focused = document.activeElement?.id;
    main.replaceChildren(...content.flat().filter(Boolean));
    if (focused && !dialog.open) $(focused)?.focus();
    for (const link of document.querySelectorAll("nav a")) {
      if (link.hash === `#${page === "stacja" ? "stacje" : page}`) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
  } catch (err) {
    toast(err.message);
  }
}

async function refresh() {
  try {
    state = await api("/state");
  } catch (err) {
    if (state) toast(`Nie udało się odświeżyć danych. ${err.message}`);
    return;
  }
  $("top").hidden = false;
  $("nav-orgs").hidden = !isAdmin();
  $("nav-audit").hidden = !isAdmin();
  $("change-password").hidden = isAdmin();
  $("owner").textContent = state.account.orgName ?? "Portal wallboxów";
  if (!events) {
    events = new EventSource("/api/events");
    events.onmessage = refresh;
    let dropped = false;
    events.onerror = () => (dropped = true);
    events.onopen = () => { if (dropped) refresh(); dropped = false; };
  }
  await render();
}

function showLogin() {
  state = undefined;
  events?.close();
  events = undefined;
  if (dialog.open) dialog.close();
  $("top").hidden = true;
  if ($("password")) return;
  const error = h("p", { class: "error", role: "alert" });
  const login = h("input", { id: "login", name: "login", required: true, autocomplete: "username", autocapitalize: "none", spellcheck: "false" });
  const input = h("input", { id: "password", type: "password", name: "password", required: true, autocomplete: "current-password" });
  main.replaceChildren(h("form", { class: "panel login", onsubmit: async (e) => {
    e.preventDefault();
    try {
      await api("/login", "POST", { login: login.value, password: input.value });
      await refresh();
    } catch (err) {
      error.textContent = err.message;
    }
  } },
    h("picture", {}, h("source", { srcset: "/brand/logo-white.png", media: "(prefers-color-scheme: dark)" }), h("img", { src: "/brand/logo.png", alt: "Greenkick" })),
    h("h1", {}, "Portal wallboxów"), h("label", {}, "Login", login), h("label", {}, "Hasło", input), error, h("button", { class: "primary" }, "Zaloguj się")));
  login.focus();
}

$("logout").addEventListener("click", async () => {
  await api("/logout", "POST").catch(() => {});
  showLogin();
});
$("change-password").addEventListener("click", changePassword);
addEventListener("hashchange", () => render(true));
setInterval(() => { if (state && !dialog.open) render(); }, 30_000);
refresh();
