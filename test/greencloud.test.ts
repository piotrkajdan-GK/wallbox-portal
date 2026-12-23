import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { openDb, type Db } from "../src/db.ts";
import { sessionStatus } from "../src/report.ts";
import { startServer } from "../src/server.ts";
import { SimulatedStation } from "../src/simulator.ts";

let db: Db;
let server: Awaited<ReturnType<typeof startServer>>;
let admin = "";
const stations: SimulatedStation[] = [];

before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL_2);
  server = await startServer(db, { port: 0, password: "tajne", secret: "s", central: { callTimeoutMs: 1000, bootWaitMs: 100, invalidStopMs: 100 } });
  admin = (await login("admin", "tajne"))!;
});
after(async () => {
  for (const s of stations) s.close();
  await server.close();
  await db.close();
});

const url = (path: string) => `http://127.0.0.1:${server.port}/api${path}`;
async function login(name: string, password: string) {
  const res = await fetch(url("/login"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ login: name, password }) });
  return res.headers.get("set-cookie")?.split(";")[0];
}
async function api(path: string, method = "GET", body?: unknown, as = admin) {
  const res = await fetch(url(path), { method, headers: { cookie: as, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json()) as any };
}
const download = async (path: string, as = admin) => {
  const res = await fetch(url(path), { headers: { cookie: as } });
  return { status: res.status, text: Buffer.from(await res.arrayBuffer()).toString("utf8") };
};
async function until<T>(check: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
  for (let i = 0; i < 250; i++) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Nie doczekano się: ${what}`);
}
const state = async (as = admin) => (await api("/state", "GET", undefined, as)).body;
async function connect(id: string) {
  await api("/stations", "POST", { id });
  const sim = new SimulatedStation({ url: `ws://127.0.0.1:${server.port}/ocpp/`, id, speed: 3600, meterIntervalMs: 50, reconnectMs: 50 });
  stations.push(sim);
  sim.connect();
  await until(async () => (await state()).stations.find((s: any) => s.id === id).connectors[0]?.status === "Available", `status ${id}`);
  return sim;
}
async function organization(name: string, stationIds: string[]) {
  const { id } = (await api("/organizations", "POST", { name })).body;
  await api(`/organizations/${id}/stations`, "PUT", { stationIds });
  const account = async (role: string) => {
    const user = (await api(`/organizations/${id}/users`, "POST", { login: `${role}@${name}.pl`, role })).body;
    return (await login(user.login, user.password))!;
  };
  return { id, account };
}
const card = async (tag: string, as = admin) => (await state(as)).cards.find((c: any) => c.id_tag === tag);
const PERIOD = "from=2020-01-01&to=2099-01-01&tz=Europe/Warsaw";
async function charge(sim: SimulatedStation, tag: string) {
  await sim.plug();
  assert.equal(await sim.tap(tag), "Accepted");
  await sim.tap(tag);
  await sim.unplug();
}

test("nowy posiadacz karty nie przejmuje wcześniejszych ładowań, a poprawka je zmienia", async () => {
  const sim = await connect("KARTY");
  await api("/cards", "POST", { idTag: "K1", label: "Karta 1" });
  const people = async () => (await api(`/report?${PERIOD}`)).body.cards.filter((c: any) => c.card === "K1").map((c: any) => [c.label, c.holder, c.sessions]).sort();
  await charge(sim, "K1");
  const { id } = await card("K1");
  const edit = (body: object) => api(`/cards/${id}`, "PATCH", { label: "Karta 1", ...body });

  // Pierwsze wpisanie posiadacza uzupełnia także historię.
  assert.equal((await edit({ holder: "Anna Kowalzka" })).status, 200);
  assert.deepEqual(await people(), [["Karta 1", "Anna Kowalzka", 1]]);
  await edit({ holder: "Anna Kowalska", fixHistory: true });
  assert.deepEqual(await people(), [["Karta 1", "Anna Kowalska", 1]]);

  await edit({ holder: "Bartek Nowak" });
  await charge(sim, "K1");
  assert.deepEqual(await people(), [["Karta 1", "Anna Kowalska", 1], ["Karta 1", "Bartek Nowak", 1]]);
  await edit({ holder: "Bartosz Nowak", fixHistory: true }); // poprawka nie rusza poprzedniej osoby
  assert.deepEqual(await people(), [["Karta 1", "Anna Kowalska", 1], ["Karta 1", "Bartosz Nowak", 1]]);

  await api(`/cards/${id}`, "PATCH", { blocked: true });
  const history = (await api(`/cards/${id}/history`)).body;
  assert.deepEqual(history.map((e: any) => e.change), [
    "zablokowana", "posiadacz: „Bartek Nowak” → „Bartosz Nowak”", "posiadacz: „Anna Kowalska” → „Bartek Nowak”",
    "posiadacz: „Anna Kowalzka” → „Anna Kowalska”", "posiadacz: „brak” → „Anna Kowalzka”", "dodana, numer K1",
  ]);
  assert.equal(history[0].login, "admin");
});

test("role: użytkownik widzi tylko swoje ładowania, a serwis nie widzi osób ani raportów", async () => {
  const sim = await connect("ROLE");
  const other = await connect("ROLE-OBCA");
  const org = await organization("role", ["ROLE"]);
  const [owner, user, service] = [await org.account("owner"), await org.account("user"), await org.account("service")];
  assert.equal((await api(`/organizations/${org.id}/users`, "POST", { login: "x@x.pl", role: "admin" })).status, 400);

  await api("/cards", "POST", { idTag: "MOJA", label: "Moja", holder: "Ula" }, owner);
  await api("/cards", "POST", { idTag: "CUDZA", label: "Cudza", holder: "Zenon" }, owner);
  const userId = (await state(owner)).users.find((u: any) => u.role === "user").id;
  await api(`/cards/${(await card("MOJA", owner)).id}`, "PATCH", { label: "Moja", holder: "Ula", userId }, owner);
  await charge(sim, "MOJA");

  await sim.plug();
  await sim.tap("CUDZA");
  for (const as of [user, service]) {
    const s = await state(as);
    assert.deepEqual([s.stations.map((x: any) => x.id), s.cards, s.unknownCards, s.users], [["ROLE"], [], [], undefined]);
    assert.doesNotMatch(JSON.stringify(s), /Cudza|CUDZA|Zenon/);
    assert.equal(s.stations[0].transactions.length, 1);
  }
  const foreign = (await state(owner)).stations[0].transactions[0].id;
  assert.equal((await api("/stations/ROLE/stop", "POST", { transactionId: foreign }, user)).status, 403);
  assert.equal((await api("/stations/ROLE/stop", "POST", { transactionId: foreign }, service)).status, 200);
  await until(async () => !(await state(owner)).stations[0].transactions.length, "koniec");
  await sim.unplug();

  // Ładowanie uruchomione z portalu też należy do użytkownika.
  await sim.plug();
  await api("/stations/ROLE/start", "POST", { connectorId: 1 }, user);
  const mine = await until(async () => (await state(user)).stations[0].transactions[0], "własna sesja");
  assert.equal(mine.mine, true);
  assert.equal((await api("/stations/ROLE/stop", "POST", { transactionId: mine.id }, user)).status, 200);
  const own = (await api("/transactions", "GET", undefined, user)).body;
  assert.deepEqual(own.map((t: any) => t.source), ["portal", "rfid"]);

  const denied: [string, string, string][] = [
    ["/report?" + PERIOD, "GET", user], ["/report.csv?" + PERIOD, "GET", user], ["/cards", "POST", user], ["/stations/ROLE/limit", "PUT", user], ["/stations/ROLE/logs.txt", "GET", user], ["/stations/ROLE/unlock", "POST", user], ["/stations/ROLE/reset", "POST", user], ["/profile", "PUT", user],
    ["/report?" + PERIOD, "GET", service], ["/transactions", "GET", service], ["/cards", "POST", service], ["/profile", "PUT", service], ["/stations/ROLE/secure", "POST", service], ["/audit", "GET", service], ["/organizations", "POST", service], ["/stations/ROLE", "PATCH", service],
  ];
  for (const [path, method, as] of denied) assert.equal((await api(path, method, method === "GET" ? undefined : {}, as)).status, 403, `${method} ${path}`);

  // Serwis obsługuje tylko stacje swojej organizacji i nie zmienia hasła stacji.
  assert.equal((await api("/stations/ROLE/config", "GET", undefined, service)).status, 200);
  for (const path of ["config", "messages", "logs.txt"]) assert.equal((await api(`/stations/ROLE-OBCA/${path}`, "GET", undefined, service)).status, 404);
  assert.equal((await api("/stations/ROLE-OBCA/reset", "POST", {}, service)).status, 404);
  assert.equal((await api("/stations/ROLE/config", "POST", { key: "authorizationkey", value: "x".repeat(20) }, service)).status, 403);
  assert.ok(other);
});

test("logi stacji: do pobrania dla właściciela, bez komunikatów sprzed przydziału", async () => {
  const sim = await connect("LOGI");
  await api("/stations/LOGI", "PATCH", { name: "Garaż", address: "Prosta 1, Warszawa" });
  await sim.tap("DAWNA-KARTA");
  const org = await organization("logi", ["LOGI"]);
  const owner = await org.account("owner");
  await sim.tap("NOWA-KARTA");
  const { text } = await until(async () => {
    const file = await download("/stations/LOGI/logs.txt?tz=Europe/Warsaw", owner);
    return file.text.includes("NOWA-KARTA") ? file : undefined;
  }, "wpis w logach");
  assert.match(text, /Adres: Prosta 1, Warszawa/);
  assert.match(text, /Połączenie: online/);
  assert.doesNotMatch(text, /DAWNA-KARTA/);
  assert.match((await download("/stations/LOGI/logs.txt")).text, /DAWNA-KARTA/);
  await until(async () => (await api("/audit")).body.some((a: any) => a.path === "/stations/LOGI/logs.txt" && a.login === "owner@logi.pl"), "dziennik");
});

test("CSV ma nazwy kolumn, status i nie uruchamia formuł", async () => {
  const sim = await connect("CSV");
  const org = await organization("csv", ["CSV"]);
  const owner = await org.account("owner");
  await api("/cards", "POST", { idTag: "C1", label: "=1+1", holder: 'Jan "Kowal"' }, owner);
  await charge(sim, "C1");
  const { text } = await download(`/report.csv?${PERIOD}&org=all`, owner);
  const lines = text.replace("\uFEFF", "").trim().split("\r\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], '"Rozpoczęcie ładowania";"Zakończenie ładowania";"Czas ładowania (h:min)";"Stacja";"Karta";"Posiadacz";"Numer karty";"Pobrana energia (kWh)";"Status"');
  assert.match(lines[1]!, /;"CSV";"'=1\+1";"Jan ""Kowal""";"C1";"\d+,\d\d";"Zatrzymane przy stacji"$/);
  await until(async () => (await api("/audit")).body.some((a: any) => a.path === "/report.csv" && a.detail.startsWith("CSV, csv,")), "dziennik");
  assert.equal((await download(`/report.pdf?${PERIOD}`, owner)).status, 404);
});

test("status sesji ma cztery wartości", () => {
  const status = (stop_reason: string | null, auth_status = "Accepted") => sessionStatus({ auth_status, stopped_at: stop_reason && "x", stop_reason }).state;
  assert.equal(status(null), "running");
  assert.equal(status("Remote"), "portal");
  for (const reason of ["Local", "EVDisconnected", "Other"]) assert.equal(status(reason), "station");
  for (const reason of ["PowerLoss", "Lost", "HardReset"]) assert.equal(status(reason), "error");
  assert.equal(status("Remote", "Invalid"), "error");
});

test("subskrypcja i dane do faktury: terminy ustawia administrator, właściciel prosi o przedłużenie", async () => {
  const fields = { name: "Abonent", subFrom: "2026-01-31", subTo: "2098-01-31", nip: "526-10-40-828" };
  assert.equal((await api("/organizations", "POST", { ...fields, nip: "5261040829" })).status, 400);
  assert.equal((await api("/organizations", "POST", { ...fields, subTo: "2026-02-30" })).status, 400);
  assert.equal((await api("/organizations", "POST", { ...fields, subTo: "" })).status, 400);
  const { id } = (await api("/organizations", "POST", fields)).body;
  const user = (await api(`/organizations/${id}/users`, "POST", { login: "abonent" })).body;
  const owner = (await login("abonent", user.password))!;
  const org = async () => (await state(owner)).organization;
  assert.deepEqual([(await org()).sub_from, (await org()).sub_to, (await org()).nip], ["2026-01-31", "2098-01-31", "5261040828"]);

  assert.equal((await api("/profile", "PUT", { invoiceName: "Abonent sp. z o.o.", nip: "5261040828", subTo: "2199-01-01" }, owner)).status, 200);
  assert.deepEqual([(await org()).invoice_name, (await org()).sub_to], ["Abonent sp. z o.o.", "2098-01-31"]);
  assert.equal((await api("/profile/renewal", "POST", {}, owner)).status, 200);
  assert.ok((await org()).renewal_requested_at);
  assert.equal((await api(`/organizations/${id}/renew`, "POST")).body.sub_to, "2099-01-31");
  assert.equal((await org()).renewal_requested_at, null);
  // Właściciel widzi w danych tylko swoją organizację.
  assert.doesNotMatch(JSON.stringify(await state(owner)), /@role\.pl/);
});

test("zmiana ID stacji zachowuje historię, a stacja łączy się pod nowym", async () => {
  const sim = await connect("POMYLKA");
  await connect("ZAJETE");
  const org = await organization("poprawka", ["POMYLKA"]);
  const [owner, service] = [await org.account("owner"), await org.account("service")];
  await api("/cards", "POST", { idTag: "P1", label: "Karta" }, owner);
  await api("/stations/POMYLKA/limit", "PUT", { installerMaxA: 16, limitA: 10 });
  await charge(sim, "P1");
  await sim.tap("P-NIEZNANA");
  const change = (id: string, as = admin, from = "POMYLKA") => api(`/stations/${from}`, "PATCH", { id }, as);
  assert.equal((await change("DOBRE", owner)).status, 403);
  assert.equal((await change("DOBRE", service)).status, 403);
  assert.equal((await change("ZAJETE")).status, 409);
  assert.equal((await change("zły numer")).status, 400);
  await sim.plug();
  await sim.tap("P1");
  assert.equal((await change("DOBRE")).status, 409); // trwa ładowanie
  await sim.tap("P1");
  await sim.unplug();

  assert.equal((await change("DOBRE")).status, 200);
  await until(async () => (await state()).unknownStations.some((s: any) => s.id === "POMYLKA"), "stare ID jest nieznane");
  sim.close();
  const s = (await state(owner)).stations[0];
  assert.deepEqual([s.id, s.limit_a, s.connectors.length], ["DOBRE", 10, 1]);
  assert.equal((await state(owner)).unknownCards[0].station_id, "DOBRE");
  assert.deepEqual((await api("/transactions", "GET", undefined, owner)).body.map((t: any) => t.station_id), ["DOBRE", "DOBRE"]);
  assert.ok((await api("/stations/DOBRE/messages")).body.length > 0);

  const fixed = new SimulatedStation({ url: `ws://127.0.0.1:${server.port}/ocpp/`, id: "DOBRE", reconnectMs: 50 });
  stations.push(fixed);
  fixed.connect();
  await until(() => fixed.limitA === 10, "limit pod nowym ID");
  assert.ok((await api("/audit")).body.some((a: any) => a.detail === "ID POMYLKA → DOBRE"));
});
