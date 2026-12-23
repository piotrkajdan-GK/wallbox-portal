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

const SHAPES = {
  online: ["M14 2a12 12 0 1 0 0 24 12 12 0 0 0 0-24Z", "M8.5 14.5l3.8 3.8 7.4-8"],
  charging: ["M14 2a12 12 0 1 0 0 24 12 12 0 0 0 0-24Z", "M15.2 7 9.5 15h4.2l-1 6 5.8-8h-4.2z"],
  offline: ["M14 2a12 12 0 1 0 0 24 12 12 0 0 0 0-24Z", "M9.8 9.8l8.4 8.4M18.2 9.8l-8.4 8.4"],
  fault: ["M14 3 1.8 24.5h24.4z", "M14 11v6.5M14 20.8v.2"],
};
/** Ikona statusu. Każda ma inny kształt, bo sam kolor nie wystarcza osobom, które go nie rozróżniają. */
function icon(kind) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [key, value] of Object.entries({ viewBox: "0 0 28 28", class: `icon i-${kind}`, "aria-hidden": "true" })) svg.setAttribute(key, value);
  const ink = kind === "fault" ? "#0d0d0d" : "#fff";
  const styles = [{ fill: "currentColor", stroke: "currentColor", "stroke-width": "1.5" }, { fill: kind === "charging" ? ink : "none", stroke: kind === "charging" ? "none" : ink, "stroke-width": "2.6" }];
  SHAPES[kind].forEach((d, i) => {
    const path = document.createElementNS(NS, "path");
    for (const [key, value] of Object.entries({ d, "stroke-linecap": "round", "stroke-linejoin": "round", ...styles[i] })) path.setAttribute(key, value);
    svg.append(path);
  });
  return svg;
}

/** Rozwinięte panele, żeby odświeżenie danych ich nie zwijało. */
const unfolded = new Set();
function fold(key, title, body) {
  const open = unfolded.has(key);
  const toggle = () => { open ? unfolded.delete(key) : unfolded.add(key); render(true); };
  return h("section", { class: "panel fold" },
    h("h2", {}, h("button", { type: "button", id: `fold-${key}`, "aria-expanded": String(open), onclick: toggle }, title)),
    open && h("div", { class: "fold-body" }, body()));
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
const minute = (value) => (value ? new Date(value).toLocaleString("pl-PL", { dateStyle: "short", timeStyle: "short" }) : "–");
const day = (value) => new Date(`${value}T00:00`).toLocaleDateString("pl-PL");
function duration(from, to) {
  const minutes = Math.max(0, Math.floor((new Date(to ?? Date.now()) - new Date(from)) / 60000));
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
}
const cardName = (t) => (t.source === "portal" ? "Uruchomione z portalu" : (t.card_label ?? `Nieznana karta ${t.id_tag}`));
const who = (t) => (t.hidden ? "Trwa ładowanie" : [cardName(t), t.card_holder].filter(Boolean).join(", "));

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
const SESSION_STATE = { running: "Trwa", portal: "Zatrzymane z portalu", station: "Zatrzymane przy stacji", error: "Błąd" };

const KEEP_OPEN = Symbol();
const NO_ORG = "Bez organizacji";
const is = (...roles) => roles.includes(state.account.role);
const isAdmin = () => is("admin");
/** Kto zajmuje się samą stacją: limitem, kablem i logami. */
const managesStation = () => is("admin", "owner", "service");
const ROLE = { owner: "Właściciel", user: "Użytkownik", service: "Serwis" };
const ROLE_HINT = "Właściciel: stacje, karty, sesje i raporty organizacji. Użytkownik: start i stop ładowania, tylko własne sesje. Serwis: ustawienia, restart i logi stacji, bez kart i raportów.";
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const orgOptions = () => [["", NO_ORG], ...state.organizations.map((o) => [o.id, o.name])];
const orgName = (row) => isAdmin() && (row.org_name ?? NO_ORG);

// --- Stacje ---

const realConnectors = (station) => station.connectors.filter((c) => c.connector_id > 0);
const isMulti = (station) => realConnectors(station).length > 1;

/**
 * Limit jest skuteczny dopiero, gdy potwierdza to pomiar. Stacja potrafi go przyjąć i nie zastosować.
 * Zwraca łączny prąd podanych sesji, jeśli przekracza limit. Liczymy tylko odczyty zrobione minutę po zmianie limitu
 * i po starcie ostatniej sesji, bo wtedy stacja zdążyła już podzielić prąd między auta.
 */
function limitExceeded({ limit_a: limit, limit_state: status, limit_at: at }, sessions) {
  if (status !== "applied" || limit === null) return undefined;
  const settled = Math.max(new Date(at), ...sessions.map((t) => new Date(t.started_at))) + 60_000;
  const total = sessions.filter((t) => new Date(t.meter_at) > settled).reduce((sum, t) => sum + t.current_a, 0);
  return total > limit + 1 ? total : undefined;
}

/** Opis limitu stacji albo złącza, bo oba mają te same pola. */
function limitNote(limited, sessions, name = "Limit prądu") {
  const { limit_a: limit, limit_state: status } = limited;
  if (limit === null && !status) return undefined;
  const label = limit === null ? `${name}: usunięcie` : `${name} ${limit} A`;
  if (status === "rejected") return h("p", { class: "error" }, `${label}: stacja odrzuciła zmianę.`);
  if (status === "pending") return h("p", { class: "hint" }, `${label}: czeka na połączenie ze stacją.`);
  const over = limitExceeded(limited, sessions);
  if (over) return h("p", { class: "error" }, `${label} nie działa: stacja podaje ${sessions.length > 1 ? "łącznie " : ""}${number(over, 1)} A.`);
  return h("p", { class: "hint" }, label);
}

async function saveLimit(path, values) {
  const saved = await api(path, "PUT", values);
  if (saved.limit_state === "rejected") throw new Error("Stacja odrzuciła zmianę.");
  if (saved.limit_state === "pending") return "Zapisano. Stacja dostanie zmianę, gdy się połączy.";
  return saved.limit_a === null ? "Limit usunięty." : `Stacja przyjęła limit ${saved.limit_a} A. Sprawdź prąd podczas ładowania.`;
}

const changeConnectorLimit = (station, connector) => openForm({
  title: `Maksymalny prąd złącza ${connector.connector_id}: ${station.name}`,
  submit: "Zapisz limit",
  fields: [{ name: "limitA", label: `Limit złącza ${connector.connector_id} (A na fazę)`, type: "number", value: connector.limit_a, min: 6, max: station.installer_max_a, hint: `Od 6 do ${station.installer_max_a} A. Puste pole usuwa limit. Limit całej stacji nadal obowiązuje.` }],
  onsubmit: (v) => saveLimit(`/stations/${encodeURIComponent(station.id)}/connectors/${connector.connector_id}/limit`, v),
});

const changeLimit = (station) => openForm({
  title: `Maksymalny prąd: ${station.name}`,
  submit: "Zapisz limit",
  fields: [
    ...(is("admin", "service") ? [{ name: "installerMaxA", label: "Prąd ustawiony przez instalatora (A)", type: "number", value: station.installer_max_a, required: true, min: 6, max: 80, hint: `${isMulti(station) ? "Łącznie dla wszystkich złączy stacji." : "Wartość z aplikacji producenta."} Portal nie pozwoli jej przekroczyć.` }] : []),
    { name: "limitA", label: isMulti(station) ? "Limit całej stacji, łącznie na wszystkie złącza (A na fazę)" : "Limit z portalu (A na fazę)", type: "number", value: station.limit_a, min: 6, max: is("admin", "service") ? 80 : station.installer_max_a, hint: is("admin", "service") ? "Od 6 A do prądu ustawionego przez instalatora. Puste pole usuwa limit." : `Od 6 do ${station.installer_max_a} A. Puste pole usuwa limit.` },
  ],
  onsubmit: (v) => saveLimit(`/stations/${encodeURIComponent(station.id)}/limit`, v),
});

function limitRow(station) {
  const canChange = is("admin", "service") || station.installer_max_a !== null;
  const multi = isMulti(station);
  const none = !canChange ? "Limit prądu będzie dostępny, gdy administrator uzupełni dane stacji"
    : multi && !station.installer_max_a ? "Bez limitu prądu całej stacji. Limity złączy będą dostępne po wpisaniu prądu od instalatora"
      : multi ? "Bez limitu prądu całej stacji" : "Bez limitu prądu z portalu";
  return h("div", { class: "connector" },
    limitNote(station, station.transactions, multi ? "Limit całej stacji, łącznie na wszystkie złącza:" : undefined) ?? h("p", { class: "hint" }, none),
    canChange && action(multi ? "Zmień limit stacji" : "Zmień limit", () => changeLimit(station), { id: `limit-${station.id}` }));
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
    return is("admin", "service") && !station.outlet && h("div", { class: "connector" },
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
  const unlock = async (connectorId) => {
    const { status } = await api(`${path}/unlock`, "POST", { connectorId });
    return { Unlocked: "Kabel zwolniony.", UnlockFailed: "Stacja nie zdołała zwolnić kabla.", NotSupported: "Stacja nie obsługuje zdalnego zwolnienia kabla." }[status] ?? `Odpowiedź stacji: ${status}`;
  };
  const note = LOCK_NOTE[station.cable_lock_state];
  return h("div", { class: "connector" },
    h("div", {},
      h("label", { class: "switch" }, h("input", { type: "checkbox", role: "switch", id: `lock-${station.id}`, checked: station.cable_lock === true, onchange: toggle }), "Zostaw kabel zablokowany w gnieździe"),
      h("p", { class: station.cable_lock_state === "rejected" ? "error" : "hint" }, note ?? (station.cable_lock ? "Kabel zostaje w stacji także po odłączeniu od auta." : "Kabel zwalnia się po odłączeniu od auta."))),
    isMulti(station)
      ? h("div", { class: "actions" }, realConnectors(station).map(({ connector_id: n }) =>
        action(`Zwolnij kabel ${n}`, () => unlock(n), { disabled: !station.online || station.transactions.some((t) => t.connector_id === n), id: `unlock-${station.id}-${n}` })))
      : action("Zwolnij kabel", () => unlock(1), { disabled: !station.online || station.transactions.length > 0, id: `unlock-${station.id}` }));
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
  const multi = isMulti(station);
  return h("div", { class: "connector" },
    h("div", {},
      h("p", { class: `status s-${tone}` }, multi ? `Złącze ${connector.connector_id}: ${label}` : label),
      connector.error_code && h("p", { class: "error" }, `Błąd: ${connector.error_code}${connector.info ? ` (${connector.info})` : ""}`),
      tx && h("p", { class: "hint" }, `${who(tx)}, od ${minute(tx.started_at)}`),
      multi && limitNote(connector, tx ? [tx] : [], "Limit złącza"),
    ),
    tx && h("dl", { class: "figures" },
      [["Energia", energy(tx)], ["Prąd", tx.current_a === null ? "–" : `${number(tx.current_a, 1)} A`], ["Moc", tx.power_w === null ? "–" : `${number(tx.power_w / 1000, 1)} kW`], ["Czas", duration(tx.started_at)]]
        .map(([dt, dd]) => h("div", {}, h("dt", {}, dt), h("dd", {}, dd)))),
    h("div", { class: "actions" }, multi && managesStation() && station.installer_max_a && action("Zmień limit złącza", () => changeConnectorLimit(station, connector), { id: `limit-${key}` }), tx
      ? !(is("user") && tx.hidden) && action("Zatrzymaj ładowanie", stop, { class: "danger", disabled: !station.online, id: `stop-${key}` })
      : action("Autoryzuj ładowanie", start, { class: "primary", disabled: !station.online || ["Unavailable", "Faulted"].includes(connector.status), id: `start-${key}` })),
  );
}

function connectorRows(station) {
  const real = realConnectors(station);
  return (real.length ? real : [{ connector_id: 1 }]).map((c) => connectorRow(station, c));
}

function simulatorControls(station, { id: connector, plugged }) {
  const path = `/simulator/${encodeURIComponent(station.id)}/${connector}`;
  const key = `${station.id}-${connector}`;
  const options = [...state.cards.map((c) => [c.id_tag, `${c.label}, ${c.org_name ?? NO_ORG}${c.blocked ? " (zablokowana)" : ""}`]), ["04NIEZNANA01", "Nieznana karta"]];
  if (!options.some(([id]) => id === simulatorCard)) simulatorCard = options[0][0];
  const select = h("select", { id: `sim-card-${key}`, "aria-label": "Karta do przyłożenia", onchange: (e) => (simulatorCard = e.target.value) },
    options.map(([id, label]) => h("option", { value: id, selected: id === simulatorCard }, label)));
  const outcome = { Accepted: "Karta przyjęta.", Stopped: "Karta zakończyła ładowanie.", Blocked: "Odmowa: karta jest zablokowana.", Invalid: "Odmowa: tej karty nie ma na liście.", Ignored: "Trwa ładowanie rozpoczęte inaczej, więc ta karta go nie zakończy." };
  return h("div", { class: "connector" },
    h("p", { class: "hint" }, isMulti(station) ? `Symulator: zagraj rolę kierowcy przy złączu ${connector}` : "Symulator: zagraj rolę kierowcy"),
    h("div", { class: "actions" },
      plugged
        ? action("Odłącz auto", () => api(`${path}/unplug`, "POST").then(() => {}), { id: `sim-plug-${key}` })
        : action("Podłącz auto", () => api(`${path}/plug`, "POST").then(() => {}), { id: `sim-plug-${key}` }),
      h("div", {}, select),
      action("Przyłóż kartę", async () => outcome[(await api(`${path}/tap`, "POST", { idTag: simulatorCard })).status], { id: `sim-tap-${key}` }),
    ));
}

const ADDRESS = { name: "address", label: "Adres", max: 200, hint: "Miejsce, w którym stoi stacja. Możesz go później zmienić." };

const addStation = (id = "") => openForm({
  title: "Dodaj stację",
  submit: "Dodaj stację",
  fields: [
    { name: "id", label: "ID stacji (Charge point ID)", value: id, required: true, max: 64, hint: "Zwykle numer seryjny. Musi być taki sam jak w ustawieniach wallboxa." },
    { name: "name", label: "Nazwa", max: 80, hint: "Na przykład „Garaż, miejsce 12”." },
    ADDRESS,
  ],
  onsubmit: async (values) => {
    await api("/stations", "POST", values);
    return "Stacja dodana. Połączy się przy najbliższej próbie.";
  },
});

const editStation = (station) => openForm({
  title: "Edytuj stację",
  submit: "Zapisz",
  fields: [{ name: "name", label: "Nazwa", value: station.name, required: true, max: 80 }, { ...ADDRESS, value: station.address, hint: undefined }],
  onsubmit: (v) => api(`/stations/${encodeURIComponent(station.id)}`, "PATCH", v).then(() => "Zapisano dane stacji."),
});

const addCard = (idTag = "", orgId) => openForm({
  title: "Dodaj kartę RFID",
  submit: "Dodaj kartę",
  fields: [
    { name: "idTag", label: "Numer karty", value: idTag, required: true, max: 20, hint: "Nie znasz numeru? Przyłóż kartę do stacji, a numer pojawi się w portalu." },
    { name: "label", label: "Nazwa karty", required: true, max: 80, hint: "Na przykład „Karta 12” albo numer auta." },
    { name: "holder", label: "Posiadacz", max: 80, hint: "Osoba, która używa karty. Pole możesz zostawić puste." },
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

/** Ogólny status stacji do ikony. Awaria jest ważniejsza niż ładowanie na drugim złączu. */
function stationStatus(station) {
  if (!station.online) return ["offline", "Offline"];
  if (station.connectors.some((c) => c.status === "Faulted" || c.error_code)) return ["fault", "Błąd"];
  if (station.transactions.length || station.connectors.some((c) => c.status === "Charging")) return ["charging", "Ładowanie"];
  return ["online", "Online"];
}

/** Problem z limitem musi być widoczny także na zwiniętej stacji. */
function limitProblem(station) {
  const limits = [[station, station.transactions], ...(isMulti(station) ? realConnectors(station).map((c) => [c, station.transactions.filter((t) => t.connector_id === c.connector_id)]) : [])];
  return limits.some(([limited, sessions]) => limited.limit_state === "rejected" || limitExceeded(limited, sessions));
}

const logsLink = (station) => h("a", { class: "button plain", id: `logs-${station.id}`, href: `/api/stations/${encodeURIComponent(station.id)}/logs.txt?tz=${encodeURIComponent(timeZone)}`, download: "" }, "Pobierz logi");

function stationPanel(s) {
  const [kind, label] = stationStatus(s);
  const title = [
    icon(kind),
    h("span", { class: "title" }, h("b", {}, s.name), h("span", { class: "hint" }, [s.id !== s.name && s.id, s.address].filter(Boolean).join(", ")),
      limitProblem(s) && h("span", { class: "error" }, "Limit prądu nie działa")),
    h("span", { class: "state" }, label),
  ];
  return fold(s.id, title, () => [
    h("div", { class: "bar" },
      h("p", { class: "hint" }, [orgName(s), s.vendor, s.model].filter(Boolean).join(", ")),
      managesStation() && h("div", { class: "actions" },
        isAdmin() && action("Edytuj", () => editStation(s), { id: `edit-${s.id}` }), logsLink(s),
        is("admin", "service") && h("a", { href: `#stacja/${encodeURIComponent(s.id)}` }, "Szczegóły"))),
    connectorRows(s),
    managesStation() && [limitRow(s), cableRow(s)],
    state.simulators?.[s.id]?.map((c) => simulatorControls(s, c)),
  ].flat(3).filter(Boolean));
}

let firstView = true;
function stationsPage() {
  // Jedyną stację pokazujemy od razu w całości.
  if (firstView && state.stations.length === 1) unfolded.add(state.stations[0].id);
  firstView = false;
  const unprotected = state.stations.filter((s) => !state.simulators?.[s.id] && !(s.has_password && s.password_confirmed));
  return [
    h("div", { class: "bar" }, h("h1", {}, "Stacje"), isAdmin() && action("Dodaj stację", () => addStation(), { id: "add-station" })),
    state.unknownStations?.length > 0 && h("section", { class: "panel notice" },
      h("h2", {}, "Nowe stacje próbują się połączyć"),
      h("div", { class: "rows" }, state.unknownStations.map((s) => h("div", { class: "bar" },
        h("div", {}, h("p", { class: "code" }, s.id), h("p", { class: "hint" }, `Ostatnia próba: ${dateTime(s.at)}`)),
        action("Dodaj tę stację", () => addStation(s.id)))))),
    state.stations.map(stationPanel),
    state.stations.length === 0 && h("p", { class: "empty" }, isAdmin() ? "Nie ma jeszcze żadnej stacji. Wpisz w wallboxie adres serwera podany niżej, a stacja sama się tu zgłosi." : "Twoja organizacja nie ma jeszcze przydzielonych stacji. Przydziela je administrator."),
    isAdmin() && unprotected.length > 0 && h("p", { class: "hint" }, "Bez działającego hasła, więc ktoś mógłby się pod nie podszyć: ",
      unprotected.flatMap((s, i) => [i > 0 && ", ", h("a", { href: `#stacja/${encodeURIComponent(s.id)}` }, s.name)]), ". Hasło nadasz w szczegółach stacji."),
    isAdmin() && fold("connect", h("span", { class: "title" }, "Jak podłączyć wallbox"), () => [
      h("dl", { class: "facts" },
        h("dt", {}, "Adres serwera OCPP"), h("dd", { class: "code" }, state.ocppUrls.map((url) => h("div", {}, url))),
        h("dt", {}, "Charge point ID"), h("dd", {}, "Numer seryjny stacji")),
      h("p", { class: "hint" }, state.ocppUrls.length > 1 ? "Komputer ma kilka adresów. Wybierz ten z sieci, w której jest wallbox. Znak „/” na końcu jest wymagany." : "Adres musi kończyć się znakiem „/”."),
    ]),
  ];
}

// --- Szczegóły stacji ---

async function stationPage(id) {
  const station = state.stations.find((s) => s.id === id);
  if (!station || !is("admin", "service")) return [h("p", {}, "Nie ma takiej stacji. ", h("a", { href: "#stacje" }, "Wróć do listy"))];
  const path = `/stations/${encodeURIComponent(id)}`;
  const messages = await api(`${path}/messages`);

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
      h("div", { class: "actions" }, isAdmin() && action("Edytuj", () => editStation(station), { id: "edit" }), action("Rodzaj stacji", () => chooseOutlet(station)), isAdmin() && action("Zabezpiecz hasłem", secure, { id: "secure" }), logsLink(station), action("Restart", reset, { disabled: !station.online }), isAdmin() && action("Usuń", remove, { class: "danger" }))),
    h("section", { class: "panel" },
      h("dl", { class: "facts" }, [
        ["ID", station.id], ["Adres", station.address ?? "Nie wpisano"], ["Organizacja", station.org_name ?? NO_ORG], ["Model", [station.vendor, station.model].filter(Boolean).join(" ") || "–"], ["Firmware", station.firmware ?? "–"], ["Numer seryjny", station.serial ?? "–"],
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

const sessionState = (t) => h("span", { class: `status s-${{ running: "charging", error: "fault" }[t.state] ?? "off"}` }, SESSION_STATE[t.state]);

async function sessionsPage() {
  const list = await api("/transactions");
  return [
    h("h1", {}, is("user") ? "Moje ładowania" : "Sesje ładowania"),
    h("section", { class: "panel" }, list.length === 0 ? h("p", { class: "empty" }, "Nie było jeszcze żadnego ładowania.")
      : h("div", { class: "scroll" }, h("table", {},
        h("thead", {}, h("tr", {}, h("th", {}, "Rozpoczęcie ładowania"), h("th", {}, "Stacja"), isAdmin() && h("th", {}, "Organizacja"), h("th", {}, "Karta"), h("th", { class: "num" }, "Czas ładowania"), h("th", { class: "num" }, "Pobrana energia"), h("th", {}, "Status"))),
        h("tbody", {}, list.map((t) => h("tr", {},
          h("td", { class: "nowrap" }, minute(t.started_at)), h("td", {}, t.station_name), isAdmin() && h("td", {}, t.org_name ?? "–"),
          h("td", {}, cardName(t), t.card_holder && h("div", { class: "hint" }, t.card_holder)),
          h("td", { class: "num" }, duration(t.started_at, t.stopped_at)), h("td", { class: "num" }, energy(t)),
          h("td", {}, sessionState(t), t.state_note && h("div", { class: "hint" }, t.state_note)))))))),
    list.length === 200 && h("p", { class: "hint" }, `Widać 200 najnowszych sesji.${is("user") ? "" : " Starsze pobierzesz w Raportach."}`),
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
  const page = (...content) => [h("h1", {}, "Raporty"), h("section", { class: "panel" }, form, ...content)];
  if (range.from > range.to) return page(h("p", { class: "error" }, "Data „Od” musi być wcześniejsza niż „Do”."));

  const [y, m, d] = range.to.split("-").map(Number);
  const query = new URLSearchParams({
    from: new Date(`${range.from}T00:00`).toISOString(),
    to: new Date(y, m - 1, d + 1).toISOString(),
    org: reportOrg,
    tz: timeZone,
  });
  const report = await api(`/report?${query}`);
  if (!report.sessions) return page(h("p", { class: "empty" }, "W tym okresie nikt nie ładował."));
  const showOrg = isAdmin() && allOrgs;
  const kwh = (wh) => number(wh / 1000, 2);
  return page(
    h("div", { class: "scroll" }, h("table", {},
      h("thead", {}, h("tr", {}, showOrg && h("th", {}, "Organizacja"), h("th", {}, "Karta"), h("th", {}, "Posiadacz"), h("th", {}, "Numer karty"), h("th", { class: "num" }, "Ładowania"), h("th", { class: "num" }, "Energia (kWh)"))),
      h("tbody", {}, report.cards.map((c) => h("tr", {}, showOrg && h("td", {}, c.org || NO_ORG), h("td", {}, c.label), h("td", {}, c.holder || "–"), h("td", { class: "code" }, c.card || "–"), h("td", { class: "num" }, c.sessions), h("td", { class: "num" }, kwh(c.energyWh))))),
      h("tfoot", {}, h("tr", {}, h("th", {}, "Razem"), showOrg && h("th", {}), h("th", {}), h("th", {}), h("th", { class: "num" }, report.sessions), h("th", { class: "num" }, kwh(report.energyWh)))))),
    h("div", { class: "bar" },
      h("p", { class: "hint" }, "Excel zawiera podsumowanie na kartę i listę sesji, a CSV samą listę sesji. Ładowanie liczy się do dnia, w którym się zaczęło."),
      h("div", { class: "actions" },
        h("a", { class: "button", id: "excel", href: `/api/report.xlsx?${query}`, download: "" }, "Pobierz Excel"),
        h("a", { class: "button plain", id: "csv", href: `/api/report.csv?${query}`, download: "" }, "Pobierz CSV"))));
}

/** Konta z rolą użytkownika w organizacji karty. Takie konto widzi sesje przypisanej karty. */
const cardAccounts = (card) => (isAdmin() ? (state.organizations.find((o) => o.id === card.org_id)?.users ?? []) : (state.users ?? [])).filter((u) => u.role === "user");

function editCard(card) {
  const accounts = cardAccounts(card);
  openForm({
    title: `Edytuj kartę ${card.label}`,
    submit: "Zapisz",
    fields: [
      { name: "label", label: "Nazwa karty", value: card.label, required: true, max: 80 },
      { name: "holder", label: "Posiadacz", value: card.holder, max: 80, hint: "Gdy kartę dostaje nowy pracownik, wpisz go tutaj. Wcześniejsze ładowania zostaną przy poprzedniej osobie." },
      ...(accounts.length ? [{ name: "userId", label: "Konto użytkownika", value: card.user_id, options: [["", "Brak"], ...accounts.map((u) => [u.id, u.login])], hint: "To konto zobaczy w portalu przyszłe ładowania z tej karty." }] : []),
    ],
    content: h("label", { class: "check" }, h("input", { type: "checkbox", name: "fixHistory" }), "To tylko poprawka, zmień też wcześniejsze ładowania tej osoby"),
    onsubmit: async (v) => {
      await api(`/cards/${card.id}`, "PATCH", { ...v, userId: "userId" in v ? v.userId : card.user_id, fixHistory: v.fixHistory === "on" });
      return "Zapisano kartę.";
    },
  });
}

async function showCardHistory(card) {
  const list = await api(`/cards/${card.id}/history`);
  dialog.replaceChildren(h("div", { class: "rows stack" },
    h("div", { class: "bar" }, h("h2", {}, `Historia karty ${card.label}`), h("button", { type: "button", onclick: () => dialog.close() }, "Zamknij")),
    list.length === 0 ? h("p", { class: "empty" }, "Nie ma jeszcze żadnych zmian. Zapisujemy je od wersji GreenCloudEV.")
      : list.map((e) => h("div", {}, h("p", {}, `${e.change[0].toUpperCase()}${e.change.slice(1)}`), h("p", { class: "hint" }, `${minute(e.at)}, ${e.login}`)))));
  dialog.showModal();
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
      h("div", {}, h("p", {}, h("b", {}, c.label), c.holder && `, ${c.holder}`), h("p", { class: "hint" }, h("span", { class: "code" }, c.id_tag), isAdmin() && `, ${orgName(c)}`)),
      h("div", { class: "actions" },
        h("span", { class: `status ${c.blocked ? "s-fault" : "s-free"}` }, c.blocked ? "Zablokowana" : "Aktywna"),
        action("Edytuj", () => editCard(c), { id: `edit-card-${c.id}` }),
        action("Historia", () => showCardHistory(c), { id: `history-${c.id}` }),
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
    h("p", { class: "hint" }, "Zapisz hasło teraz, bo nie da się go później odczytać. Można je zmienić po zalogowaniu, w zakładce „Mój profil”."),
    h("div", { class: "actions" },
      action("Kopiuj dane", async () => { await navigator.clipboard.writeText(`${location.origin}\nLogin: ${login}\nHasło: ${password}`); return "Skopiowano."; }, { class: "primary" }),
      h("button", { type: "button", onclick: () => dialog.close() }, "Zamknij"))));
  if (!dialog.open) dialog.showModal();
}

const INVOICE = (org) => [
  { name: "invoiceName", label: "Nazwa firmy do faktury", value: org?.invoice_name, max: 200 },
  { name: "nip", label: "NIP", value: org?.nip, max: 30 },
  { name: "invoiceAddress", label: "Adres do faktury", value: org?.invoice_address, max: 300 },
  { name: "invoiceEmail", label: "E-mail do faktur", type: "email", value: org?.invoice_email, max: 200 },
];

function editOrganization(org) {
  const now = new Date();
  openForm({
    title: org ? "Edytuj organizację" : "Dodaj organizację",
    submit: org ? "Zapisz" : "Dodaj organizację",
    fields: [
      { name: "name", label: "Nazwa", value: org?.name, required: true, max: 80 },
      { name: "subFrom", label: "Subskrypcja od", type: "date", value: org ? org.sub_from : isoDay(now) },
      { name: "subTo", label: "Subskrypcja do", type: "date", value: org ? org.sub_to : isoDay(new Date(now.getFullYear() + 1, now.getMonth(), now.getDate() - 1)), hint: "Portal przypomni o końcu 30 dni wcześniej. Po tej dacie niczego nie blokuje." },
      ...INVOICE(org),
    ],
    onsubmit: async (v) => {
      await api(org ? `/organizations/${org.id}` : "/organizations", org ? "PATCH" : "POST", v);
      return org ? "Zapisano organizację." : "Organizacja dodana. Teraz przydziel jej stacje i dodaj właściciela.";
    },
  });
}

const addAccount = (org) => openForm({
  title: `Dodaj konto: ${org.name}`,
  submit: "Utwórz konto",
  fields: [
    { name: "login", label: "Login", required: true, min: 3, max: 100, hint: "Najlepiej adres e-mail. Portal nie wysyła wiadomości, więc dane do logowania przekażesz samodzielnie." },
    { name: "role", label: "Rola", value: "owner", options: Object.entries(ROLE), hint: ROLE_HINT },
  ],
  onsubmit: async (v) => {
    showPassword(await api(`/organizations/${org.id}/users`, "POST", v));
    return KEEP_OPEN;
  },
});

// --- Subskrypcja ---

const REMIND_DAYS = 30;
/** Ile pełnych dni zostało do końca subskrypcji. Ujemna liczba oznacza, że już się skończyła. */
const daysLeft = (org) => Math.round((Date.parse(org.sub_to) - Date.parse(isoDay(new Date()))) / 86_400_000);
const endsSoon = (org) => Boolean(org?.sub_to) && daysLeft(org) <= REMIND_DAYS;
function subscriptionText(org) {
  if (!org.sub_to) return "Nie ustawiono";
  const days = daysLeft(org);
  const note = days < 0 ? "skończyła się" : days === 0 ? "kończy się dziś" : days <= REMIND_DAYS ? `kończy się za ${days} ${days === 1 ? "dzień" : "dni"}` : "";
  return `od ${day(org.sub_from)} do ${day(org.sub_to)}${note && `, ${note}`}`;
}
const askRenewal = (org) => (org.renewal_requested_at
  ? h("p", { class: "hint" }, `Prośba o przedłużenie wysłana ${minute(org.renewal_requested_at)}.`)
  : action("Poproś o przedłużenie", () => api("/profile/renewal", "POST").then(() => "Prośba zapisana. Administrator zobaczy ją w portalu."), { class: "primary", id: "ask-renewal" }));

/** Przypomnienie na górze każdej strony: właścicielowi o jego organizacji, a administratorowi o wszystkich. */
function subscriptionBanner() {
  if (is("owner") && endsSoon(state.organization)) {
    const days = daysLeft(state.organization);
    const text = days < 0 ? `Subskrypcja skończyła się ${day(state.organization.sub_to)}.` : days === 0 ? "Subskrypcja kończy się dziś." : `Subskrypcja kończy się za ${days} ${days === 1 ? "dzień" : "dni"} (${day(state.organization.sub_to)}).`;
    return h("section", { class: "panel banner" }, h("div", { class: "bar" }, h("p", {}, text), askRenewal(state.organization)));
  }
  const ending = isAdmin() ? state.organizations.filter((o) => endsSoon(o) || o.renewal_requested_at) : [];
  return ending.length > 0 && h("section", { class: "panel banner" }, h("p", {}, "Subskrypcje do przedłużenia: ",
    ending.map((o) => `${o.name} (${o.renewal_requested_at ? "prosi o przedłużenie" : daysLeft(o) < 0 ? "po terminie" : `do ${day(o.sub_to)}`})`).join(", "), ". ", h("a", { href: "#organizacje" }, "Otwórz organizacje")));
}

function profilePage() {
  const { account, organization: org } = state;
  const edit = () => openForm({ title: "Dane do faktury", submit: "Zapisz", fields: INVOICE(org), onsubmit: (v) => api("/profile", "PUT", v).then(() => "Zapisano dane do faktury.") });
  const facts = (rows) => h("dl", { class: "facts" }, rows.flatMap(([dt, dd]) => [h("dt", {}, dt), h("dd", {}, dd)]));
  return [
    h("h1", {}, "Mój profil"),
    h("section", { class: "panel" },
      h("div", { class: "bar" }, h("h2", {}, "Konto"), action("Zmień hasło", changePassword, { id: "change-password" })),
      facts([["Login", account.login], ["Rola", ROLE[account.role]], ["Organizacja", account.orgName]])),
    org && h("section", { class: "panel" },
      h("div", { class: "bar" }, h("h2", {}, "Profil organizacji"), action("Edytuj dane do faktury", edit, { id: "edit-invoice" })),
      facts([["Subskrypcja", subscriptionText(org)], ["Firma", org.invoice_name ?? "–"], ["NIP", org.nip ?? "–"], ["Adres", org.invoice_address ?? "–"], ["E-mail do faktur", org.invoice_email ?? "–"]])),
  ];
}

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
  return [
    h("div", { class: "bar" }, h("h1", {}, "Organizacje"), action("Dodaj organizację", () => editOrganization(), { id: "add-org" })),
    state.organizations.length === 0 && h("p", { class: "empty" }, "Nie ma jeszcze żadnej organizacji. Dodaj pierwszą, przydziel jej stacje i utwórz konto właściciela."),
    state.organizations.map((org) => {
      const stations = state.stations.filter((s) => s.org_id === org.id);
      const remove = async () => {
        if (!confirm(`Usunąć organizację ${org.name} razem z jej kontami?`)) return;
        await api(`/organizations/${org.id}`, "DELETE");
        return "Organizacja usunięta.";
      };
      return h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h2", {}, org.name), h("div", { class: "actions" }, action("Edytuj", () => editOrganization(org), { class: "quiet", id: `edit-org-${org.id}` }), action("Usuń", remove, { class: "quiet danger" }))),
        h("div", { class: "connector" },
          h("div", {}, h("p", { class: "hint" }, "Subskrypcja"), h("p", { class: endsSoon(org) ? "error" : "" }, subscriptionText(org)),
            org.renewal_requested_at && h("p", { class: "hint" }, `Właściciel poprosił o przedłużenie ${minute(org.renewal_requested_at)}`)),
          action("Przedłuż o rok", async () => { if (confirm(`Przedłużyć subskrypcję ${org.name} o rok?`)) return `Subskrypcja przedłużona do ${day((await api(`/organizations/${org.id}/renew`, "POST")).sub_to)}.`; }, { id: `renew-${org.id}` })),
        h("div", { class: "connector" },
          h("div", {}, h("p", { class: "hint" }, "Dane do faktury"), h("p", {}, [org.invoice_name, org.nip && `NIP ${org.nip}`, org.invoice_address, org.invoice_email].filter(Boolean).join(", ") || "Nie wpisano"))),
        h("div", { class: "connector" },
          h("div", {}, h("p", { class: "hint" }, "Stacje"), h("p", {}, stations.map((s) => s.name).join(", ") || "Brak przydzielonych stacji")),
          action("Przydziel stacje", () => assignStations(org), { id: `assign-${org.id}` })),
        h("div", { class: "connector" },
          h("div", {}, h("p", { class: "hint" }, "Karty RFID"), h("p", {}, String(state.cards.filter((c) => c.org_id === org.id).length))),
          action("Dodaj kartę", () => addCard("", org.id))),
        h("div", { class: "connector" }, h("p", { class: "hint" }, "Konta"), action("Dodaj konto", () => addAccount(org), { id: `account-${org.id}` })),
        org.users.length > 0 && h("div", { class: "rows" }, org.users.map((u) => h("div", { class: "bar" },
          h("p", {}, h("span", { class: "code" }, u.login), h("span", { class: "hint" }, `, ${ROLE[u.role].toLowerCase()}`)),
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
  ["POST", /^\/stations$/, "Dodanie stacji"], ["PATCH", /^\/stations\/([^/]+)$/, "Zmiana danych stacji"], ["DELETE", /^\/stations\/([^/]+)$/, "Usunięcie stacji"],
  ["POST", /^\/stations\/([^/]+)\/start$/, "Autoryzacja ładowania"], ["POST", /^\/stations\/([^/]+)\/stop$/, "Zatrzymanie ładowania"],
  ["PUT", /^\/stations\/([^/]+)\/limit$/, "Zmiana limitu prądu"], ["PUT", /^\/stations\/([^/]+)\/connectors\/(\d+)\/limit$/, "Zmiana limitu prądu"], ["PUT", /^\/stations\/([^/]+)\/cable-lock$/, "Zmiana blokady kabla"], ["POST", /^\/stations\/([^/]+)\/unlock$/, "Zwolnienie kabla"],
  ["PUT", /^\/stations\/([^/]+)\/outlet$/, "Zmiana rodzaju stacji"], ["POST", /^\/stations\/([^/]+)\/secure$/, "Nadanie hasła stacji"], ["POST", /^\/stations\/([^/]+)\/reset$/, "Restart stacji"], ["POST", /^\/stations\/([^/]+)\/config$/, "Zmiana ustawień OCPP"],
  ["POST", /^\/cards$/, "Dodanie karty"], ["PATCH", /^\/cards\/(\d+)$/, "Zmiana karty nr"], ["DELETE", /^\/cards\/(\d+)$/, "Usunięcie karty nr"], ["PUT", /^\/cards\/(\d+)\/organization$/, "Przeniesienie karty nr"], ["DELETE", /^\/unknown-cards\/([^/]+)/, "Pominięcie nieznanej karty na stacji"],
  ["POST", /^\/organizations$/, "Dodanie organizacji"], ["PATCH", /^\/organizations\/(\d+)$/, "Zmiana danych organizacji nr"], ["DELETE", /^\/organizations\/(\d+)$/, "Usunięcie organizacji nr"], ["PUT", /^\/organizations\/(\d+)\/stations$/, "Przydział stacji organizacji nr"], ["POST", /^\/organizations\/(\d+)\/users$/, "Dodanie konta w organizacji nr"],
  ["POST", /^\/organizations\/(\d+)\/renew$/, "Przedłużenie subskrypcji organizacji nr"], ["PUT", /^\/profile$/, "Zmiana danych do faktury"], ["POST", /^\/profile\/renewal$/, "Prośba o przedłużenie subskrypcji"],
  ["GET", /^\/report\./, "Pobranie raportu"], ["GET", /^\/stations\/([^/]+)\/logs\.txt$/, "Pobranie logów stacji"],
  ["POST", /^\/users\/(\d+)\/password$/, "Nowe hasło dla konta nr"], ["DELETE", /^\/users\/(\d+)$/, "Usunięcie konta nr"],
];
function auditText({ method, path, detail }) {
  for (const [m, pattern, label] of AUDIT) {
    const found = m === method && pattern.exec(path);
    if (found && detail) return `${label.replace(/ nr$/, "")}: ${detail}`;
    if (found) return [label, found[1] && ` ${decodeURIComponent(found[1])}`, found[2] && `, złącze ${found[2]}`].filter(Boolean).join("");
  }
  return `${method} ${path}`;
}

async function auditPage() {
  const list = await api("/audit");
  return [
    h("h1", {}, "Dziennik działań"),
    h("p", { class: "hint" }, "Logowania, zmiany i pobrania plików z ostatnich 12 miesięcy. Widać 300 najnowszych."),
    h("section", { class: "panel" }, h("div", { class: "scroll" }, h("table", {},
      h("thead", {}, h("tr", {}, ["Czas", "Konto", "Działanie", "Adres IP"].map((t) => h("th", {}, t)))),
      h("tbody", {}, list.map((a) => h("tr", {}, h("td", { class: "nowrap" }, dateTime(a.at)), h("td", {}, a.login), h("td", { class: a.method === "FAILED" ? "error" : "" }, auditText(a)), h("td", { class: "nowrap" }, a.ip ?? "–"))))))),
  ];
}

// --- Widok ---

/** Strony i role, które je widzą. Pierwsza jest domyślna. */
const PAGES = {
  stacje: [stationsPage, "admin", "owner", "user", "service"],
  stacja: [stationPage, "admin", "service"],
  sesje: [sessionsPage, "admin", "owner", "user"],
  raport: [reportPage, "admin", "owner"],
  karty: [cardsPage, "admin", "owner"],
  organizacje: [organizationsPage, "admin"],
  dziennik: [auditPage, "admin"],
  profil: [profilePage, "owner", "user", "service"],
};
const allowed = (page) => Object.hasOwn(PAGES, page) && is(...PAGES[page].slice(1));

let renderId = 0;
async function render(force) {
  if (!state) return;
  // Odświeżenie w tle nie może przerwać wpisywania daty.
  if (force !== true && document.activeElement?.type === "date" && location.hash === "#raport") return;
  const current = ++renderId;
  const [wanted, param = ""] = location.hash.slice(1).split("/");
  const page = allowed(wanted) ? wanted : "stacje";
  try {
    const content = [subscriptionBanner(), ...(await PAGES[page][0](decodeURIComponent(param)))];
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
  for (const link of document.querySelectorAll("nav a")) link.hidden = !allowed(link.hash.slice(1));
  $("owner").textContent = state.account.orgName ?? "";
  $("owner").hidden = !state.account.orgName;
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
  unfolded.clear();
  firstView = true;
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
    h("h1", {}, "GreenCloudEV"), h("label", {}, "Login", login), h("label", {}, "Hasło", input), error, h("button", { class: "primary" }, "Zaloguj się")));
  login.focus();
}

$("logout").addEventListener("click", async () => {
  await api("/logout", "POST").catch(() => {});
  showLogin();
});
addEventListener("hashchange", () => render(true));
setInterval(() => { if (state && !dialog.open) render(); }, 30_000);
refresh();
