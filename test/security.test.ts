import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { openDb, type Db } from "../src/db.ts";
import { startServer } from "../src/server.ts";
import { SimulatedStation } from "../src/simulator.ts";

let db: Db;
let server: Awaited<ReturnType<typeof startServer>>;
let cookie = "";
const stations: SimulatedStation[] = [];

before(async () => {
  db = await openDb(undefined);
  server = await startServer(db, { port: 0, password: "tajne", secret: "s", central: { callTimeoutMs: 1000, bootWaitMs: 100 } });
  cookie = (await login("admin", "tajne")).headers.get("set-cookie")!.split(";")[0]!;
});
after(async () => {
  for (const s of stations) s.close();
  await server.close();
  await db.close();
});

const login = (name: string, password: string, ip = "10.0.0.1") =>
  fetch(`http://127.0.0.1:${server.port}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": ip }, body: JSON.stringify({ login: name, password }) });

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

/** Wynik próby połączenia: 101 albo kod odmowy. */
function attempt(id: string, key?: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers = key && { Authorization: `Basic ${Buffer.concat([Buffer.from(`${id}:`), key]).toString("base64")}` };
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ocpp/${id}`, "ocpp1.6", { headers });
    ws.on("open", () => (ws.terminate(), resolve(101)));
    ws.on("unexpected-response", (_req, res) => (ws.terminate(), resolve(res.statusCode!)));
    ws.on("error", reject);
  });
}

test("stacja z hasłem z wcześniejszej wersji łączy się z hasłem i bez niego", async () => {
  await api("/stations", "POST", { id: "SEJF" });
  await db.query("update stations set password_hash = 'aa:bb', password_confirmed = true where id = 'SEJF'");
  assert.equal(await attempt("SEJF"), 101);
  assert.equal(await attempt("SEJF", Buffer.from("dawne-haslo-stacji")), 101);
  assert.equal(await attempt("OBCA"), 404);
});

test("dziennik działań zapisuje zmiany i logowania, ale nie odczyty", async () => {
  await login("ktos@firma.pl", "zle", "10.0.0.2");
  await api("/organizations", "POST", { name: "Dziennikowa" });
  await api("/organizations", "POST", { name: "Dziennikowa" }); // odrzucone, więc nie trafia do dziennika
  const list = await until(async () => {
    const { body } = await api("/audit");
    return body.some((a: any) => a.path === "/organizations") && body.some((a: any) => a.method === "FAILED") && body;
  }, "wpisy");
  assert.equal(list.filter((a: any) => a.path === "/organizations").length, 1);
  assert.equal(list.find((a: any) => a.method === "FAILED").login, "(nieznany login)");
  assert.equal(list.find((a: any) => a.method === "FAILED").ip, "10.0.0.2");
  assert.ok(list.some((a: any) => a.path === "/login" && a.method === "POST" && a.login === "admin"));
  assert.ok(!list.some((a: any) => a.method === "GET"));
});

test("jeden adres nie może zgadywać haseł do wielu kont", async () => {
  const codes = await Promise.all(Array.from({ length: 50 }, (_, i) => login(`konto${i}`, "zle", "10.0.0.3").then((r) => r.status)));
  assert.ok(codes.every((c) => c === 401));
  assert.equal((await login("admin", "tajne", "10.0.0.3")).status, 429);
  assert.equal((await login("admin", "tajne", "10.0.0.4")).status, 200);
});
