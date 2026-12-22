import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { openDb, type Db } from "../src/db.ts";
import { lanAddresses } from "../src/lan.ts";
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

async function api(path: string, method = "GET", body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${server.port}/api${path}`, { method, headers: { cookie, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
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
const sessions = async (id: string) => (await api("/transactions")).body.filter((t: any) => t.station_id === id);

async function connect(id: string, options: { password?: string; register?: boolean } = {}) {
  if (options.register !== false) assert.equal((await api("/stations", "POST", { id, password: options.password })).status, 201);
  const sim = new SimulatedStation({ url: `ws://127.0.0.1:${server.port}/ocpp/`, id, password: options.password, speed: 3600, meterIntervalMs: 50, reconnectMs: 50 });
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

  await api("/cards/04A1B2C3", "PATCH", { blocked: true });
  assert.equal(await sim.tap("04a1b2c3"), "Blocked");
});

test("sesja bez autoryzacji jest zatrzymywana, nawet gdy stacja sama tego nie robi", async () => {
  const sim = await connect("ROGUE");
  await ready("ROGUE");
  await until(() => sim.config.get("StopTransactionOnInvalidId") === "1", "konfiguracja");
  sim.config.set("StopTransactionOnInvalidId", "0");
  const reply = await sim.send("StartTransaction", { connectorId: 1, idTag: "OBCA", meterStart: 0, timestamp: new Date().toISOString() });
  assert.equal(reply.idTagInfo.status, "Invalid");
  sim.transaction = { id: reply.transactionId, tag: "OBCA" };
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

test("raport sumuje kWh na osobę, trzyma się okresu i pamięta usuniętą kartę", async () => {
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
  await api("/cards/R3", "DELETE");

  const query = "from=2025-02-28T23:00:00Z&to=2025-03-31T22:00:00Z&tz=Europe/Warsaw";
  const { body } = await api(`/report?${query}`);
  assert.deepEqual(body, {
    people: [{ who: "Anna", cards: ["R1", "R2"], sessions: 2, energyWh: 12_750 }, { who: "Bartek", cards: ["R3"], sessions: 1, energyWh: 4_000 }],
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
