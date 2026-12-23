import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { openDb, type Db } from "../src/db.ts";
import { lanAddresses } from "../src/lan.ts";
import { detectOutlet } from "../src/outlet.ts";
import { readMeter } from "../src/meter.ts";
import { startServer } from "../src/server.ts";
import { SimulatedStation } from "../src/simulator.ts";

let db: Db;
let server: Awaited<ReturnType<typeof startServer>>;
let cookie = "";
const stations: SimulatedStation[] = [];

before(async () => {
  // TEST_DATABASE_URL pozwala uruchomić te same testy na prawdziwym PostgreSQL. Baza musi być pusta.
  db = await openDb(process.env.TEST_DATABASE_URL);
  server = await startServer(db, { port: 0, password: "tajne", secret: "s", central: { callTimeoutMs: 1000, bootWaitMs: 100, invalidStopMs: 100 } });
  const res = await fetch(`http://127.0.0.1:${server.port}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"password":"tajne"}' });
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
});
after(async () => {
  for (const s of stations) s.close();
  await server.close();
  await db.close();
});

async function api(path: string, method = "GET", body?: unknown, as = cookie) {
  const res = await fetch(`http://127.0.0.1:${server.port}/api${path}`, { method, headers: { cookie: as, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json()) as any };
}

async function until<T>(check: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
  for (let i = 0; i < 250; i++) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Nie doczekano się: ${what}`);
}

const station = async (id: string) => (await api("/state")).body.stations.find((s: any) => s.id === id);
const cardId = async (tag: string, as = cookie) => (await api("/state", "GET", undefined, as)).body.cards.find((c: any) => c.id_tag === tag).id;
const sessions = async (id: string) => (await api("/transactions")).body.filter((t: any) => t.station_id === id);

async function connect(id: string, options: { password?: string; register?: boolean; model?: string; connectors?: number } = {}) {
  if (options.register !== false) assert.equal((await api("/stations", "POST", { id, password: options.password })).status, 201);
  const sim = new SimulatedStation({ url: `ws://127.0.0.1:${server.port}/ocpp/`, id, password: options.password, ...(options.model && { model: options.model }), connectors: options.connectors ?? 1, speed: 3600, meterIntervalMs: 50, reconnectMs: 50 });
  stations.push(sim);
  sim.connect();
  return sim;
}
const ready = (id: string) => until(async () => (await station(id))?.connectors[0]?.status === "Available", `status ${id}`);

test("API wymaga zalogowania i poprawnego hasła", async () => {
  const url = `http://127.0.0.1:${server.port}/api`;
  assert.equal((await fetch(`${url}/state`)).status, 401);
  assert.equal((await fetch(`${url}/state`, { headers: { cookie: "session=99999999999999.abcdef" } })).status, 401);
  assert.equal((await fetch(`${url}/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"password":"zle"}' })).status, 401);
});

test("operator autoryzuje i zatrzymuje ładowanie z portalu", async () => {
  const sim = await connect("REMOTE");
  await ready("REMOTE");
  await sim.plug();
  assert.equal((await api("/stations/REMOTE/start", "POST", { connectorId: 1 })).body.status, "Accepted");
  const tx = await until(async () => (await station("REMOTE")).transactions.find((t: any) => t.meter_last > t.meter_start && t.power_w), "energia i moc sesji");
  assert.equal(tx.source, "portal");
  assert.equal(tx.auth_status, "Accepted");
  assert.equal(tx.power_w, 11000);
  assert.equal((await api("/stations/REMOTE/start", "POST", { connectorId: 1 })).status, 409);

  assert.equal((await api("/stations/REMOTE/stop", "POST", { transactionId: tx.id })).body.status, "Accepted");
  const done = await until(async () => (await sessions("REMOTE")).find((t: any) => t.stopped_at), "koniec sesji");
  assert.equal(done.stop_reason, "Remote");
  assert.ok(done.meter_stop > done.meter_start);
});

test("autoryzacja przed podłączeniem auta rusza po podłączeniu", async () => {
  const sim = await connect("EARLY");
  await ready("EARLY");
  await api("/stations/EARLY/start", "POST", { connectorId: 1 });
  await until(() => sim.status === "Preparing", "Preparing");
  await sim.plug();
  await until(async () => (await station("EARLY")).transactions.length === 1, "sesja");
});

test("identyfikator z portalu działa tylko na stacji, dla której powstał", async () => {
  const a = await connect("TAG-A");
  const b = await connect("TAG-B");
  await ready("TAG-A");
  await ready("TAG-B");
  await a.plug();
  await api("/stations/TAG-A/start", "POST", { connectorId: 1 });
  const tx = await until(async () => (await station("TAG-A")).transactions[0], "sesja");
  assert.equal(await b.tap(tx.id_tag), "Invalid");
});

test("karta RFID: nieznana, dodana, zablokowana", async () => {
  const sim = await connect("RFID");
  await ready("RFID");
  await sim.plug();
  assert.equal(await sim.tap("04a1b2c3"), "Invalid");
  const unknown = await until(async () => (await api("/state")).body.unknownCards.find((c: any) => c.id_tag === "04A1B2C3"), "nieznana karta");
  assert.equal(unknown.station_id, "RFID");

  assert.equal((await api("/cards", "POST", { idTag: "04A1B2C3", label: "Kierowca" })).status, 201);
  assert.equal((await api("/state")).body.unknownCards.some((c: any) => c.id_tag === "04A1B2C3"), false);
  assert.equal(await sim.tap("04a1b2c3"), "Accepted");
  const tx = await until(async () => (await station("RFID")).transactions[0], "sesja");
  assert.equal(tx.source, "rfid");
  assert.equal(tx.card_label, "Kierowca");
  assert.equal(await sim.tap("04a1b2c3"), "Stopped");

  await api(`/cards/${await cardId("04A1B2C3")}`, "PATCH", { blocked: true });
  assert.equal(await sim.tap("04a1b2c3"), "Blocked");
});

test("sesja bez autoryzacji jest zatrzymywana, nawet gdy stacja sama tego nie robi", async () => {
  const sim = await connect("ROGUE");
  await ready("ROGUE");
  await until(() => sim.config.get("StopTransactionOnInvalidId") === "1", "konfiguracja");
  sim.config.set("StopTransactionOnInvalidId", "0");
  const reply = await sim.send("StartTransaction", { connectorId: 1, idTag: "OBCA", meterStart: 0, timestamp: new Date().toISOString() });
  assert.equal(reply.idTagInfo.status, "Invalid");
  sim.connector().transaction = { id: reply.transactionId, tag: "OBCA" };
  const tx = await until(async () => (await sessions("ROGUE")).find((t: any) => t.stopped_at), "zatrzymanie");
  assert.equal(tx.auth_status, "Invalid");
});

test("po starcie stacja dostaje ustawienia w swoim formacie", async () => {
  const sim = await connect("CONFIG");
  await until(() => sim.config.get("AuthorizationCacheEnabled") === "0" && sim.config.get("MeterValueSampleInterval") === "30", "konfiguracja");
  assert.match(sim.config.get("MeterValuesSampledData")!, /Power\.Active\.Import/);
  assert.equal((await api("/stations/CONFIG/config", "POST", { key: "NumberOfConnectors", value: "2" })).body.status, "Rejected");
});

test("ponowiony StartTransaction nie tworzy drugiej sesji", async () => {
  const sim = await connect("RETRY");
  await ready("RETRY");
  const start = { connectorId: 1, idTag: "X1", meterStart: 10, timestamp: "2026-01-01T10:00:00Z" };
  const first = await sim.send("StartTransaction", start);
  assert.equal((await sim.send("StartTransaction", start)).transactionId, first.transactionId);
  assert.equal((await sessions("RETRY")).length, 1);
});

test("utracony koniec sesji: nowa sesja zamyka starą, a spóźniony komunikat ją poprawia", async () => {
  const sim = await connect("LOST");
  await ready("LOST");
  await api("/cards", "POST", { idTag: "LOSTCARD", label: "Test" });
  const first = await sim.send("StartTransaction", { connectorId: 1, idTag: "LOSTCARD", meterStart: 100, timestamp: "2026-01-01T10:00:00Z" });
  await sim.send("StartTransaction", { connectorId: 1, idTag: "LOSTCARD", meterStart: 900, timestamp: "2026-01-01T12:00:00Z" });
  const find = async () => (await sessions("LOST")).find((t: any) => t.id === first.transactionId);
  assert.equal((await find()).stop_reason, "Lost");
  await sim.send("StopTransaction", { transactionId: first.transactionId, meterStop: 800, timestamp: "2026-01-01T11:00:00Z" });
  const fixed = await find();
  assert.equal(fixed.meter_stop, 800);
  assert.equal(fixed.stop_reason, "Local");
});

test("nieznana stacja czeka na dodanie, a po dodaniu łączy się sama", async () => {
  await connect("NOWA", { register: false });
  await until(async () => (await api("/state")).body.unknownStations.some((s: any) => s.id === "NOWA"), "zgłoszenie");
  await api("/stations", "POST", { id: "NOWA", name: "Garaż" });
  await ready("NOWA");
});

test("hasło stacji jest sprawdzane", async () => {
  const password = "0123456789abcdef0123456789abcdef";
  const good = await connect("HASLO", { password });
  await ready("HASLO");
  good.close();
  const bad = new SimulatedStation({ url: `ws://127.0.0.1:${server.port}/ocpp/`, id: "HASLO", password: "zle-haslo-zle-haslo" });
  stations.push(bad);
  const refused = new Promise((resolve) => bad.once("refused", resolve));
  bad.connect();
  assert.equal(await refused, 401);
});

test("po zerwaniu połączenia sesja trwa dalej", async () => {
  const sim = await connect("DROP");
  await ready("DROP");
  await sim.plug();
  await api("/stations/DROP/start", "POST", { connectorId: 1 });
  const tx = await until(async () => (await station("DROP")).transactions[0], "sesja");
  sim.dropConnection();
  await until(async () => !(await station("DROP")).online, "rozłączenie");
  await until(async () => (await station("DROP")).online, "powrót");
  assert.equal((await api("/stations/DROP/stop", "POST", { transactionId: tx.id })).body.status, "Accepted");
  await until(async () => (await sessions("DROP")).find((t: any) => t.stopped_at), "koniec");
});

test("błędne komunikaty nie psują połączenia", async () => {
  const sim = await connect("BAD");
  await ready("BAD");
  await assert.rejects(sim.send("StartTransaction", { idTag: "X" }), /FormationViolation/);
  await assert.rejects(sim.send("Wymyslony", {}), /NotImplemented/);
  assert.ok((await sim.send("Heartbeat", {})).currentTime);
});

test("klucz stacji nie trafia do dziennika", async () => {
  await connect("LOG");
  await ready("LOG");
  await api("/stations/LOG/config", "POST", { key: "AuthorizationKey", value: "sekret-sekret-sekret" });
  const entry = await until(async () => (await api("/stations/LOG/messages")).body.find((m: any) => m.payload.includes("AuthorizationKey")), "wpis");
  assert.doesNotMatch(entry.payload, /sekret/);
});

test("odczyt licznika: jednostki, fazy i najnowszy pomiar", () => {
  const reading = readMeter([
    { timestamp: "2026-01-01T10:01:00Z", sampledValue: [
      { value: "12.5", unit: "kWh" },
      { value: "2.3", unit: "kW", measurand: "Power.Active.Import", phase: "L1" },
      { value: "2300", unit: "W", measurand: "Power.Active.Import", phase: "L2" },
      { value: "229", measurand: "Voltage", phase: "L1-N" },
      { value: "231", measurand: "Voltage", phase: "L2-N" },
      { value: "400", measurand: "Voltage", phase: "L1-L2" },
      { value: "10", measurand: "Current.Import", phase: "L1" },
      { value: "9", measurand: "Current.Import", phase: "L2" },
    ] },
    { timestamp: "2026-01-01T10:00:00Z", sampledValue: [{ value: "1" }] },
  ]);
  assert.deepEqual({ ...reading, at: undefined }, { at: undefined, energyWh: 12500, powerW: 4600, currentA: 10, voltageV: 230 });
  assert.equal(readMeter("bzdura"), undefined);
});

test("adres dla wallboxa pomija karty wirtualne i lokalne", () => {
  const ip = (address: string, internal = false) => [{ address, internal, family: "IPv4", netmask: "", mac: "", cidr: null }] as any;
  assert.deepEqual(lanAddresses({ "Wi-Fi": ip("192.168.1.20"), "vEthernet (WSL)": ip("172.20.0.1"), Ethernet: ip("169.254.3.4"), lo: ip("127.0.0.1", true) }), ["192.168.1.20"]);
});

test("raport sumuje kWh na kartę, trzyma się okresu i pamięta usuniętą kartę", async () => {
  const sim = await connect("RAPORT");
  await ready("RAPORT");
  for (const [idTag, label] of [["R1", "Anna"], ["R2", "Anna"], ["R3", "Bartek"]]) await api("/cards", "POST", { idTag, label });
  const charge = async (idTag: string, start: string, stop: string, wh: number) => {
    const { transactionId } = await sim.send("StartTransaction", { connectorId: 1, idTag, meterStart: 1000, timestamp: start });
    await sim.send("StopTransaction", { transactionId, meterStop: 1000 + wh, timestamp: stop });
  };
  await charge("R1", "2025-03-01T10:00:00Z", "2025-03-01T11:00:00Z", 10_500);
  await charge("R2", "2025-03-05T10:00:00Z", "2025-03-05T11:00:00Z", 2_250);
  await charge("R3", "2025-03-31T21:59:00Z", "2025-03-31T23:30:00Z", 4_000); // 23:59 czasu polskiego, jeszcze marzec
  await charge("R3", "2025-03-31T22:00:00Z", "2025-03-31T23:45:00Z", 9_000); // już 1 kwietnia
  await api(`/cards/${await cardId("R3")}`, "DELETE");

  const query = "from=2025-02-28T23:00:00Z&to=2025-03-31T22:00:00Z&tz=Europe/Warsaw";
  const { body } = await api(`/report?${query}`);
  assert.deepEqual(body, {
    cards: [
      { org: "", label: "Anna", holder: "", card: "R1", sessions: 1, energyWh: 10_500 },
      { org: "", label: "Bartek", holder: "", card: "R3", sessions: 1, energyWh: 4_000 },
      { org: "", label: "Anna", holder: "", card: "R2", sessions: 1, energyWh: 2_250 },
    ],
    energyWh: 16_750,
    sessions: 3,
  });
  const file = await fetch(`http://127.0.0.1:${server.port}/api/report.xlsx?${query}`, { headers: { cookie } });
  assert.match(file.headers.get("content-disposition")!, /raport-ladowania-2025-03-01-2025-03-31\.xlsx/);
  const bytes = Buffer.from(await file.arrayBuffer());
  assert.equal(bytes.subarray(0, 2).toString(), "PK");
  if (process.env.REPORT_FILE) (await import("node:fs")).writeFileSync(process.env.REPORT_FILE, bytes);
  assert.equal((await api("/report?from=2025-03-02&to=2025-03-01")).status, 400);
});

async function login(name: string, password: string) {
  const res = await fetch(`http://127.0.0.1:${server.port}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ login: name, password }) });
  return res.ok ? res.headers.get("set-cookie")!.split(";")[0]! : undefined;
}

async function organization(name: string, stationIds: string[]) {
  const { id } = (await api("/organizations", "POST", { name })).body;
  assert.equal((await api(`/organizations/${id}/stations`, "PUT", { stationIds })).status, 200);
  const user = (await api(`/organizations/${id}/users`, "POST", { login: `${name}@Test.pl` })).body;
  return { id, ...user, cookie: (await login(user.login, user.password))! };
}

test("organizacje: właściciel widzi i obsługuje tylko swoje stacje, karty i raport", async () => {
  const simA = await connect("ORG-A");
  const simB = await connect("ORG-B");
  await ready("ORG-A");
  await ready("ORG-B");
  const a = await organization("Alfa", ["ORG-A"]);
  const b = await organization("Beta", ["ORG-B"]);
  const asA = (path: string, method?: string, body?: unknown) => api(path, method, body, a.cookie);
  const asB = (path: string, method?: string, body?: unknown) => api(path, method, body, b.cookie);

  const stateA = (await asA("/state")).body;
  assert.deepEqual(stateA.stations.map((s: any) => s.id), ["ORG-A"]);
  assert.deepEqual(stateA.cards, []);
  for (const key of ["organizations", "unknownStations", "simulators", "ocppUrls"]) assert.equal(key in stateA, false, key);

  // Nieznana karta trafia tylko do organizacji, na której stacji ją przyłożono.
  assert.equal(await simA.tap("WSPOLNA"), "Invalid");
  assert.equal((await asA("/state")).body.unknownCards.length, 1);
  assert.equal((await asB("/state")).body.unknownCards.length, 0);

  // Właściciel nie może wskazać cudzej organizacji: pole orgId jest ignorowane.
  assert.equal((await asA("/cards", "POST", { idTag: "WSPOLNA", label: "Anna z Alfy", orgId: b.id })).status, 201);
  assert.equal((await asB("/state")).body.cards.length, 0);
  assert.equal(await simB.tap("WSPOLNA"), "Invalid");
  assert.equal((await asB("/cards", "POST", { idTag: "WSPOLNA", label: "Anna z Bety" })).status, 201);

  await simA.plug();
  assert.equal(await simA.tap("WSPOLNA"), "Accepted");
  const tx = (await asA("/state")).body.stations[0].transactions[0];
  assert.equal(tx.card_label, "Anna z Alfy");

  // Cudze zasoby zachowują się jak nieistniejące.
  const cardA = await cardId("WSPOLNA", a.cookie);
  assert.equal((await asB("/stations/ORG-A/start", "POST", { connectorId: 1 })).status, 404);
  assert.equal((await asB("/stations/ORG-A/stop", "POST", { transactionId: tx.id })).status, 404);
  assert.equal((await asB(`/cards/${cardA}`, "PATCH", { blocked: true })).status, 404);
  assert.equal((await asB(`/cards/${cardA}`, "DELETE")).status, 404);
  assert.equal((await asB("/unknown-cards/ORG-A/WSPOLNA", "DELETE")).status, 404);
  assert.equal((await asB("/transactions")).body.length, 0);

  // Blokada w jednej organizacji nie dotyczy drugiej.
  const cardB = await cardId("WSPOLNA", b.cookie);
  await asB(`/cards/${cardB}`, "PATCH", { blocked: true });
  assert.equal(await simB.tap("WSPOLNA"), "Blocked");

  assert.equal((await api(`/organizations/${a.id}/stations`, "PUT", { stationIds: [] })).status, 409); // trwa ładowanie
  assert.equal((await asA("/stations/ORG-A/stop", "POST", { transactionId: tx.id })).body.status, "Accepted");
  await until(async () => (await asA("/transactions")).body[0].stopped_at, "koniec");

  const query = "from=2026-01-01&to=2099-01-01";
  const report = (await asA(`/report?${query}&org=${b.id}`)).body; // próba podejrzenia Bety
  assert.deepEqual(report.cards.map((c: any) => [c.org, c.label]), [["Alfa", "Anna z Alfy"]]);
  assert.equal((await asB(`/report?${query}&org=all`)).body.sessions, 0);
  assert.equal((await api(`/report?${query}&org=${a.id}`)).body.sessions, 1);
  const file = await fetch(`http://127.0.0.1:${server.port}/api/report.xlsx?${query}&org=all`, { headers: { cookie: a.cookie } });
  assert.equal(file.status, 200);
  if (process.env.REPORT_FILE) (await import("node:fs")).writeFileSync(process.env.REPORT_FILE + ".org.xlsx", Buffer.from(await file.arrayBuffer()));

  // Po przeniesieniu stacji historia zostaje w poprzedniej organizacji.
  await api(`/organizations/${a.id}/stations`, "PUT", { stationIds: [] });
  assert.equal((await api(`/organizations/${b.id}/stations`, "PUT", { stationIds: ["ORG-A", "ORG-B"] })).status, 200);
  assert.equal((await asA("/state")).body.stations.length, 0);
  assert.equal((await asA("/transactions")).body.length, 1);
  assert.equal((await asB("/transactions")).body.length, 0);
  assert.equal((await api(`/organizations/${a.id}/stations`, "PUT", { stationIds: ["ORG-A"] })).status, 409);
  assert.equal((await api(`/organizations/${a.id}`, "DELETE")).status, 409);
});

test("właściciel nie ma dostępu do funkcji administratora", async () => {
  await connect("GUARD");
  const { id, cookie: owner } = await organization("Gamma", ["GUARD"]);
  const forbidden: [string, string][] = [
    ["/organizations", "POST"], [`/organizations/${id}`, "PATCH"], [`/organizations/${id}`, "DELETE"], [`/organizations/${id}/stations`, "PUT"],
    [`/organizations/${id}/users`, "POST"], ["/users/1/password", "POST"], ["/users/1", "DELETE"], ["/cards/1/organization", "PUT"],
    [`/organizations/${id}/renew`, "POST"], ["/stations", "POST"], ["/stations/GUARD", "PATCH"], ["/stations/GUARD", "DELETE"], ["/stations/GUARD/reset", "POST"],
    ["/stations/GUARD/secure", "POST"], ["/audit", "GET"], ["/stations/GUARD/outlet", "PUT"], ["/stations/GUARD/config", "GET"], ["/stations/GUARD/config", "POST"], ["/stations/GUARD/messages", "GET"], ["/simulator/GUARD/1/plug", "POST"],
  ];
  for (const [path, method] of forbidden) assert.equal((await api(path, method, method === "GET" ? undefined : {}, owner)).status, 403, `${method} ${path}`);
});

test("konto właściciela: zmiana hasła, nowe hasło i usunięcie kończą stare sesje", async () => {
  const o = await organization("Delta", []);
  const status = async (as: string) => (await api("/state", "GET", undefined, as)).status;
  const userId = (await api("/state")).body.organizations.find((x: any) => x.id === o.id).users[0].id;
  // Podmiana numeru konta w ciasteczku unieważnia podpis.
  assert.equal(await status(o.cookie.replace(/=\d+/, "=admin")), 401);
  assert.equal(await status(o.cookie.replace(/=\d+/, `=${userId - 1}`)), 401);

  assert.equal((await api("/password", "POST", { current: "zle", next: "nowe-haslo-123" }, o.cookie)).status, 400);
  assert.equal((await api("/password", "POST", { current: o.password, next: "nowe-haslo-123" }, o.cookie)).status, 200);
  assert.equal(await status(o.cookie), 401);
  assert.equal(await login(o.login, o.password), undefined);
  const second = (await login("DELTA@test.pl", "nowe-haslo-123"))!;
  assert.equal(await status(second), 200);
  const reset = (await api(`/users/${userId}/password`, "POST")).body;
  assert.equal(await status(second), 401);
  const third = (await login(o.login, reset.password))!;
  await api(`/users/${userId}`, "DELETE");
  assert.equal(await status(third), 401);
  assert.equal((await api(`/organizations/${o.id}/users`, "POST", { login: "Admin" })).status, 400);
});

test("administrator przenosi kartę do organizacji", async () => {
  const sim = await connect("MOVE");
  await ready("MOVE");
  await api("/cards", "POST", { idTag: "PRZENOSNA", label: "Celina" });
  assert.equal(await sim.tap("PRZENOSNA"), "Accepted");
  const o = await organization("Epsilon", ["MOVE"]);
  assert.equal(await sim.tap("PRZENOSNA"), "Invalid");
  assert.equal((await api(`/cards/${await cardId("PRZENOSNA")}/organization`, "PUT", { orgId: o.id })).status, 200);
  assert.equal(await sim.tap("PRZENOSNA"), "Accepted");
  assert.equal((await api("/state", "GET", undefined, o.cookie)).body.cards[0].label, "Celina");
});

test("wolne złącze zamyka osieroconą sesję", async () => {
  const sim = await connect("ORPHAN");
  await ready("ORPHAN");
  await sim.send("StartTransaction", { connectorId: 1, idTag: "X9", meterStart: 5, timestamp: new Date().toISOString() });
  await sim.send("StatusNotification", { connectorId: 1, status: "Available", errorCode: "NoError" });
  assert.equal((await sessions("ORPHAN"))[0].stop_reason, "Lost");
});

test("limit prądu: tylko w dół, działa od razu i wraca po restarcie stacji", async () => {
  const sim = await connect("LIMIT");
  await ready("LIMIT");
  const put = (installerMaxA: unknown, limitA: unknown) => api("/stations/LIMIT/limit", "PUT", { installerMaxA, limitA });
  assert.equal((await put(16, 17)).status, 400);
  assert.equal((await put(16, 5)).status, 400);
  assert.equal((await put("", 10)).status, 400);
  assert.equal(sim.limitA, undefined);

  await sim.plug();
  await api("/stations/LIMIT/start", "POST", { connectorId: 1 });
  await until(async () => (await station("LIMIT")).transactions[0]?.current_a > 15, "pełny prąd");
  assert.deepEqual((await put(16, 10)).body, { limit_a: 10, limit_state: "applied" });
  await until(async () => (await station("LIMIT")).transactions[0]?.current_a === 10, "prąd 10 A");

  await api("/stations/LIMIT/reset", "POST");
  await until(() => sim.limitA === undefined, "restart");
  await until(() => sim.limitA === 10, "ponowiony limit");

  assert.deepEqual((await put(16, "")).body, { limit_a: null, limit_state: null });
  assert.equal(sim.limitA, undefined);
});

test("limit prądu ustawiony bez połączenia czeka na stację", async () => {
  await api("/stations", "POST", { id: "LATER" });
  assert.equal((await api("/stations/LATER/limit", "PUT", { installerMaxA: 32, limitA: 8 })).body.limit_state, "pending");
  const sim = await connect("LATER", { register: false });
  await until(async () => (await station("LATER")).limit_state === "applied", "limit");
  assert.equal(sim.limitA, 8);
});

test("właściciel zmienia limit swojej stacji, ale nie granicę instalatora", async () => {
  const sim = await connect("LIMIT-ORG");
  await ready("LIMIT-ORG");
  const o = await organization("Zeta", ["LIMIT-ORG"]);
  const other = await organization("Eta", []);
  const put = (body: unknown, as: string) => api("/stations/LIMIT-ORG/limit", "PUT", body, as);
  assert.equal((await put({ limitA: 10 }, o.cookie)).status, 409); // brak granicy od administratora
  assert.equal((await put({ installerMaxA: 16, limitA: null }, cookie)).status, 200);
  assert.equal((await put({ limitA: 10 }, other.cookie)).status, 404);
  assert.equal((await put({ installerMaxA: 32, limitA: 20 }, o.cookie)).status, 400);
  assert.equal((await put({ installerMaxA: 32, limitA: 10 }, o.cookie)).body.limit_state, "applied");
  assert.equal(sim.limitA, 10);
  assert.equal((await station("LIMIT-ORG")).installer_max_a, 16);
});

test("gniazdo i kabel rozpoznane po kodzie modelu", () => {
  for (const model of ["MEV22DREWNNT2", "mev22drewgnt2s", "MEV22DREWNNT2S", "MEVC44DREWGNT2S", "MEVC44DREWGNT2NF", "EVC1200P4011"]) assert.equal(detectOutlet(model), "socket", model);
  for (const model of ["MEV11DREWN6T2", "MEV22DREWG6T2", "MEV22DREW5T2", "MEVC44DREWG6T2P", "MEVC44DREWG5T2C", "EVC1210P1000"]) assert.equal(detectOutlet(model), "cable", model);
  for (const model of [null, "", "TeltoCharge", "EVC16150"]) assert.equal(detectOutlet(model), undefined, String(model));
});

test("blokada kabla: zostaje po odłączeniu auta, wraca po resecie i daje się zwolnić", async () => {
  const sim = await connect("KABEL", { model: "MEV22DREWNNT2" });
  await ready("KABEL");
  const o = await organization("Theta", ["KABEL"]);
  const other = await organization("Jota", []);
  const lock = (locked: unknown, as = o.cookie) => api("/stations/KABEL/cable-lock", "PUT", { locked }, as);
  const unlock = (as = o.cookie) => api("/stations/KABEL/unlock", "POST", { connectorId: 1 }, as);
  const charge = async () => {
    await sim.plug();
    await api("/stations/KABEL/start", "POST", { connectorId: 1 }, o.cookie);
    await until(() => sim.status === "Charging", "ładowanie");
  };
  assert.equal(sim.config.get("UnlockConnectorOnEVSideDisconnect"), "1"); // bez decyzji portal nie zmienia ustawienia

  assert.equal((await lock(true, other.cookie)).status, 404);
  assert.equal((await unlock(other.cookie)).status, 404);
  assert.deepEqual((await lock(true)).body, { cable_lock: true, cable_lock_state: "applied" });
  assert.equal(sim.config.get("UnlockConnectorOnEVSideDisconnect"), "0");

  await charge();
  assert.equal((await unlock()).status, 409); // nie w trakcie ładowania
  await sim.unplug();
  assert.equal(sim.cableLocked, true);
  assert.equal((await unlock()).body.status, "Unlocked");
  assert.equal(sim.cableLocked, false);

  // Stacja wróciła do ustawień fabrycznych: portal przywraca blokadę po starcie.
  sim.config.set("UnlockConnectorOnEVSideDisconnect", "1");
  sim.dropConnection();
  await until(() => sim.config.get("UnlockConnectorOnEVSideDisconnect") === "0", "przywrócona blokada");

  await lock(false);
  await charge();
  await sim.unplug();
  assert.equal(sim.cableLocked, false);
});

test("blokada kabla tylko dla gniazda, a stacja bez tego ustawienia zgłasza odmowę", async () => {
  const sim = await connect("RODZAJ");
  await ready("RODZAJ");
  const lock = () => api("/stations/RODZAJ/cable-lock", "PUT", { locked: true });
  assert.equal((await lock()).status, 409);
  await api("/stations/RODZAJ/outlet", "PUT", { outlet: "socket" });
  sim.config.delete("UnlockConnectorOnEVSideDisconnect");
  assert.equal((await lock()).body.cable_lock_state, "rejected");
  await api("/stations/RODZAJ/outlet", "PUT", { outlet: "cable" });
  assert.equal((await lock()).status, 409);
});

/** Stacja z dwoma podłączonymi autami i działającymi sesjami. */
async function twoCars(id: string) {
  const sim = await connect(id, { connectors: 2, model: "MEVC44DREWGNT2S" });
  await until(async () => (await station(id))?.connectors.length === 3, "złącza 0, 1 i 2");
  await sim.plug(1);
  await sim.plug(2);
  for (const connectorId of [1, 2]) assert.equal((await api(`/stations/${id}/start`, "POST", { connectorId })).body.status, "Accepted");
  await until(async () => (await station(id)).transactions.filter((t: any) => t.current_a > 0).length === 2, "dwie sesje");
  return sim;
}
/** Prąd sesji na złączach 1 i 2. */
const currents = async (id: string) => {
  const { transactions } = await station(id);
  return [1, 2].map((n) => transactions.find((t: any) => t.connector_id === n)?.current_a);
};
const shows = (id: string, expected: (number | undefined)[]) => until(async () => JSON.stringify(await currents(id)) === JSON.stringify(expected), `prądy ${expected}`);

test("stacja podwójna: dwie osobne sesje, a koniec jednej nie przerywa drugiej", async () => {
  const sim = await twoCars("DUO");
  const [first, second] = [1, 2].map((n) => sim.connector(n).transaction!.id);
  assert.notEqual(first, second);
  assert.equal((await api("/stations/DUO/start", "POST", { connectorId: 2 })).status, 409);
  assert.equal((await api("/stations/DUO/unlock", "POST", { connectorId: 2 })).status, 409);

  await api("/stations/DUO/stop", "POST", { transactionId: first });
  await until(async () => (await station("DUO")).transactions.length === 1, "koniec pierwszej sesji");
  assert.equal((await station("DUO")).transactions[0].id, second);
  assert.equal(sim.connector(2).status, "Charging");
  assert.equal((await api("/stations/DUO/unlock", "POST", { connectorId: 1 })).body.status, "Unlocked");
  assert.deepEqual([sim.connector(1).cableLocked, sim.connector(2).cableLocked], [false, true]);

  await sim.unplug(1);
  assert.equal((await station("DUO")).transactions.length, 1);
  const names = (await sessions("DUO")).map((t: any) => t.station_name).sort();
  assert.deepEqual(names, ["DUO, złącze 1", "DUO, złącze 2"]);
});

test("stacja podwójna: limit złącza działa obok limitu całej stacji i wraca po restarcie", async () => {
  const sim = await twoCars("DUO-LIMIT");
  const put = (connector: number, limitA: unknown, as = cookie) => api(`/stations/DUO-LIMIT/connectors/${connector}/limit`, "PUT", { limitA }, as);
  const whole = (installerMaxA: unknown, limitA: unknown) => api("/stations/DUO-LIMIT/limit", "PUT", { installerMaxA, limitA });
  await shows("DUO-LIMIT", [15.9, 15.9]);
  assert.equal((await put(1, 10)).status, 409); // brak granicy od instalatora
  await whole(32, null);
  assert.equal((await put(1, 33)).status, 400);
  assert.equal((await put(3, 10)).status, 404);
  assert.equal((await put(0, 10)).status, 404);

  assert.deepEqual((await put(2, 8)).body, { limit_a: 8, limit_state: "applied" });
  await shows("DUO-LIMIT", [15.9, 8]);
  assert.equal((await whole(6, null)).status, 409); // granica stacji poniżej limitu złącza
  assert.equal((await whole(32, 14)).body.limit_state, "applied");
  await shows("DUO-LIMIT", [7, 7]); // stacja dzieli 14 A na dwa auta

  await api("/stations/DUO-LIMIT/reset", "POST");
  await until(() => sim.limitA === undefined && sim.connector(2).limitA === undefined, "restart");
  await until(() => sim.limitA === 14 && sim.connector(2).limitA === 8, "ponowione limity");

  // Usunięcie jednego limitu nie rusza drugiego.
  assert.deepEqual((await put(2, "")).body, { limit_a: null, limit_state: null });
  assert.deepEqual([sim.limitA, sim.connector(2).limitA], [14, undefined]);
});

test("limit złącza zmienia też właściciel, a stacja z jednym złączem go nie ma", async () => {
  await connect("DUO-ORG", { connectors: 2 });
  await until(async () => (await station("DUO-ORG"))?.connectors.length === 3, "złącza");
  await connect("SOLO");
  await ready("SOLO");
  const o = await organization("Kappa", ["DUO-ORG", "SOLO"]);
  const other = await organization("Lambda", []);
  for (const id of ["DUO-ORG", "SOLO"]) await api(`/stations/${id}/limit`, "PUT", { installerMaxA: 32, limitA: null });
  const put = (id: string, as: string) => api(`/stations/${id}/connectors/1/limit`, "PUT", { limitA: 10 }, as);
  assert.equal((await put("DUO-ORG", other.cookie)).status, 404);
  assert.equal((await put("DUO-ORG", o.cookie)).body.limit_state, "applied");
  assert.equal((await put("SOLO", o.cookie)).status, 409);
});
