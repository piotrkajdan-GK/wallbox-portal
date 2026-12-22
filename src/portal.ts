import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { type CentralSystem, OCPP_PATH, hashPassword, isStationId, normalizeTag } from "./central.ts";
import { OcppError } from "./connection.ts";
import type { Db } from "./db.ts";
import { lanAddresses } from "./lan.ts";
import { buildReport, reportToExcel } from "./report.ts";
import type { SimulatedStation } from "./simulator.ts";

const SESSION_MS = 12 * 3600_000;
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_ATTEMPTS = 10;

export interface PortalOptions {
  password: string;
  secret: string;
  simulator?: { id: string; station: SimulatedStation };
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createPortal(db: Db, central: CentralSystem, options: PortalOptions) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((_req, res, next) => {
    res.set({
      "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    next();
  });
  app.use(express.json({ limit: "20kb" }));
  app.get("/healthz", (_req, res) => void res.send("ok"));

  // --- Logowanie ---

  const sign = (expires: string) => createHmac("sha256", options.secret).update(expires).digest("hex");
  const same = (a: string, b: string) => {
    const digest = (v: string) => createHash("sha256").update(v).digest();
    return timingSafeEqual(digest(a), digest(b));
  };
  const loggedIn = (req: Request) => {
    const [, expires, signature] = /(?:^|;\s*)session=(\d+)\.([0-9a-f]+)/.exec(req.headers.cookie ?? "") ?? [];
    return !!expires && !!signature && same(signature, sign(expires)) && Number(expires) > Date.now();
  };
  const failures = new Map<string, { count: number; until: number }>();

  app.post("/api/login", (req, res) => {
    const ip = req.ip ?? "";
    const now = Date.now();
    for (const [key, value] of failures) if (value.until < now) failures.delete(key);
    const failed = failures.get(ip);
    if (failed && failed.count >= LOGIN_ATTEMPTS) throw new HttpError(429, "Za dużo prób. Spróbuj ponownie za kwadrans.");
    if (!same(String(req.body?.password ?? ""), options.password)) {
      failures.set(ip, { count: (failed?.count ?? 0) + 1, until: now + LOGIN_WINDOW_MS });
      throw new HttpError(401, "Nieprawidłowe hasło");
    }
    failures.delete(ip);
    const expires = String(now + SESSION_MS);
    res.cookie("session", `${expires}.${sign(expires)}`, { httpOnly: true, sameSite: "strict", secure: req.secure, maxAge: SESSION_MS });
    res.json({ ok: true });
  });
  app.post("/api/logout", (_req, res) => {
    res.clearCookie("session");
    res.json({ ok: true });
  });

  const api = express.Router();
  api.use((req: Request, _res: Response, next: NextFunction) => next(loggedIn(req) ? undefined : new HttpError(401, "Zaloguj się")));
  app.use("/api", api);

  // --- Stan i powiadomienia ---

  api.get("/state", async (req, res) => {
    const [stations, connectors, transactions, cards, unknownCards] = await Promise.all([
      db.query("select id, name, vendor, model, firmware, serial, booted_at, last_seen_at, password_hash is not null as has_password from stations order by name, id"),
      db.query("select * from connectors order by connector_id"),
      db.query("select t.*, coalesce(t.deleted_card_label, c.label) as card_label from transactions t left join cards c on c.id_tag = t.id_tag where stopped_at is null order by t.id"),
      db.query("select * from cards order by label, id_tag"),
      db.query("select u.*, s.name as station_name from unknown_cards u join stations s on s.id = u.station_id order by seen_at desc limit 10"),
    ]);
    res.json({
      ocppUrls: ocppUrls(req),
      stations: stations.map((s) => ({
        ...s,
        online: central.isOnline(s.id as string),
        connectors: connectors.filter((c) => c.station_id === s.id),
        transactions: transactions.filter((t) => t.station_id === s.id),
      })),
      cards,
      unknownCards,
      unknownStations: [...central.unknownStations].map(([id, at]) => ({ id, at })),
      simulator: options.simulator && { stationId: options.simulator.id, plugged: options.simulator.station.isPlugged },
    });
  });

  api.get("/events", (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
    res.write("retry: 3000\n\n");
    let timer: NodeJS.Timeout | undefined;
    const notify = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        res.write("data: change\n\n");
      }, 200);
    };
    const keepAlive = setInterval(() => res.write(": ping\n\n"), 25_000);
    central.on("change", notify);
    req.on("close", () => {
      central.off("change", notify);
      clearInterval(keepAlive);
      clearTimeout(timer);
    });
  });

  // --- Stacje ---

  api.post("/stations", async (req, res) => {
    const id = text(req.body?.id, "ID stacji", 64);
    if (!isStationId(id)) throw new HttpError(400, "ID stacji może zawierać litery, cyfry i znaki . _ : -");
    const name = optionalText(req.body?.name, 80) ?? id;
    const password = stationPassword(req.body?.password);
    const added = await db.query("insert into stations (id, name, password_hash) values ($1, $2, $3) on conflict do nothing returning id", [id, name, password && hashPassword(password)]);
    if (!added.length) throw new HttpError(409, "Stacja o tym ID już istnieje");
    central.unknownStations.delete(id);
    central.emit("change");
    res.status(201).json({ ok: true });
  });

  api.patch("/stations/:id", async (req, res) => {
    await requireStation(req.params.id);
    if (req.body?.name !== undefined) await db.query("update stations set name = $2 where id = $1", [req.params.id, text(req.body.name, "Nazwa", 80)]);
    if (req.body?.password !== undefined) {
      const password = stationPassword(req.body.password);
      await db.query("update stations set password_hash = $2 where id = $1", [req.params.id, password && hashPassword(password)]);
      central.disconnect(req.params.id);
    }
    central.emit("change");
    res.json({ ok: true });
  });

  api.delete("/stations/:id", async (req, res) => {
    const used = await db.query("select 1 from transactions where station_id = $1 limit 1", [req.params.id]);
    if (used.length) throw new HttpError(409, "Ta stacja ma historię sesji, więc nie można jej usunąć");
    central.disconnect(req.params.id);
    await db.query("delete from stations where id = $1", [req.params.id]);
    central.emit("change");
    res.json({ ok: true });
  });

  api.post("/stations/:id/start", async (req, res) => {
    const connectorId = Number(req.body?.connectorId ?? 1);
    if (!Number.isInteger(connectorId) || connectorId < 1) throw new HttpError(400, "Nieprawidłowy numer złącza");
    await requireStation(req.params.id);
    const open = await db.query("select 1 from transactions where station_id = $1 and connector_id = $2 and stopped_at is null", [req.params.id, connectorId]);
    if (open.length) throw new HttpError(409, "Na tym złączu trwa już ładowanie");
    res.json({ status: await central.remoteStart(req.params.id, connectorId) });
  });

  api.post("/stations/:id/stop", async (req, res) => {
    const transactionId = Number(req.body?.transactionId);
    if (!Number.isInteger(transactionId)) throw new HttpError(400, "Brak numeru sesji");
    res.json({ status: await central.remoteStop(req.params.id, transactionId) });
  });

  api.post("/stations/:id/reset", async (req, res) => {
    res.json(await central.call(req.params.id, "Reset", { type: "Soft" }));
  });

  api.get("/stations/:id/config", async (req, res) => {
    const { configurationKey } = await central.call(req.params.id, "GetConfiguration", {});
    const keys = (Array.isArray(configurationKey) ? configurationKey : []).map((k) => (k.key === "AuthorizationKey" ? { ...k, value: "***" } : k));
    res.json(keys);
  });

  api.post("/stations/:id/config", async (req, res) => {
    const key = text(req.body?.key, "Klucz", 50);
    const value = String(req.body?.value ?? "").slice(0, 500);
    res.json(await central.call(req.params.id, "ChangeConfiguration", { key, value }));
  });

  api.get("/stations/:id/messages", async (req, res) => {
    res.json(await db.query("select id, at, direction, kind, action, payload from messages where station_id = $1 order by id desc limit 200", [req.params.id]));
  });

  // --- Sesje ---

  api.get("/transactions", async (_req, res) => {
    res.json(
      await db.query(
        `select t.*, s.name as station_name, coalesce(t.deleted_card_label, c.label) as card_label from transactions t
         join stations s on s.id = t.station_id left join cards c on c.id_tag = t.id_tag
         order by t.started_at desc, t.id desc limit 200`,
      ),
    );
  });

  // --- Raport ---

  api.get("/report", async (req, res) => {
    const { from, to } = period(req);
    const { people, energyWh, sessions } = await buildReport(db, from, to);
    res.json({ people, energyWh, sessions: sessions.length });
  });

  api.get("/report.xlsx", async (req, res) => {
    const { from, to, timeZone } = period(req);
    const file = await reportToExcel(await buildReport(db, from, to), from, to, timeZone);
    const day = (date: Date) => date.toLocaleDateString("sv-SE", { timeZone });
    res.attachment(`raport-ladowania-${day(from)}-${day(new Date(to.getTime() - 1))}.xlsx`).send(file);
  });

  // --- Karty RFID ---

  api.post("/cards", async (req, res) => {
    const idTag = normalizeTag(req.body?.idTag);
    if (!/^[\x21-\x7e]{1,20}$/.test(idTag)) throw new HttpError(400, "Numer karty musi mieć od 1 do 20 znaków, bez spacji");
    const added = await db.query("insert into cards (id_tag, label) values ($1, $2) on conflict do nothing returning id_tag", [idTag, text(req.body?.label, "Nazwa karty", 80)]);
    if (!added.length) throw new HttpError(409, "Ta karta jest już na liście");
    await db.query("delete from unknown_cards where id_tag = $1", [idTag]);
    central.emit("change");
    res.status(201).json({ ok: true });
  });

  api.patch("/cards/:idTag", async (req, res) => {
    if (typeof req.body?.blocked !== "boolean") throw new HttpError(400, "Brak pola blocked");
    await db.query("update cards set blocked = $2 where id_tag = $1", [req.params.idTag, req.body.blocked]);
    central.emit("change");
    res.json({ ok: true });
  });

  api.delete("/cards/:idTag", async (req, res) => {
    await db.query(
      "update transactions t set deleted_card_label = c.label from cards c where c.id_tag = $1 and t.id_tag = c.id_tag and t.source = 'rfid' and t.deleted_card_label is null",
      [req.params.idTag],
    );
    await db.query("delete from cards where id_tag = $1", [req.params.idTag]);
    central.emit("change");
    res.json({ ok: true });
  });

  api.delete("/unknown-cards/:idTag", async (req, res) => {
    await db.query("delete from unknown_cards where id_tag = $1", [req.params.idTag]);
    central.emit("change");
    res.json({ ok: true });
  });

  // --- Symulator (tylko gdy jest włączony) ---

  api.post("/simulator/:action", async (req, res) => {
    const station = options.simulator?.station;
    if (!station) throw new HttpError(404, "Symulator jest wyłączony");
    const { action } = req.params;
    let result = "Accepted";
    if (action === "plug") await station.plug();
    else if (action === "unplug") await station.unplug();
    else if (action === "tap") result = await station.tap(normalizeTag(text(req.body?.idTag, "Numer karty", 20)));
    else throw new HttpError(404, "Nieznane działanie");
    central.emit("change");
    res.json({ status: result });
  });

  api.use((_req, _res, next) => next(new HttpError(404, "Nie znaleziono")));
  app.use(express.static(fileURLToPath(new URL("../public", import.meta.url))));

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof OcppError ? 502 : (err.status ?? 500);
    if (status === 500) console.error(err);
    res.status(status).json({ error: status === 500 ? "Błąd serwera" : err.message });
  });

  async function requireStation(id: string): Promise<void> {
    if (!(await db.query("select 1 from stations where id = $1", [id])).length) throw new HttpError(404, "Nie ma takiej stacji");
  }

  return app;
}

/** Granice okresu liczy przeglądarka, bo to ona zna strefę czasową operatora. */
function period(req: Request): { from: Date; to: Date; timeZone: string } {
  const from = new Date(String(req.query.from));
  const to = new Date(String(req.query.to));
  if (!(from < to)) throw new HttpError(400, "Data początkowa musi być wcześniejsza niż końcowa");
  const timeZone = String(req.query.tz ?? "Europe/Warsaw");
  try {
    new Intl.DateTimeFormat("pl", { timeZone });
  } catch {
    throw new HttpError(400, "Nieznana strefa czasowa");
  }
  return { from, to, timeZone };
}

/** „localhost” działa tylko na tym komputerze, więc wallboxowi podajemy adres w sieci lokalnej. */
function ocppUrls(req: Request): string[] {
  const host = req.get("host") ?? "";
  const lan = /^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? lanAddresses() : [];
  const hosts = lan.length ? lan.map((ip) => host.replace(/^[^:]+/, ip)) : [host];
  return hosts.map((h) => `${req.secure ? "wss" : "ws"}://${h}${OCPP_PATH}`);
}

function text(value: unknown, field: string, max: number): string {
  const result = optionalText(value, max);
  if (!result) throw new HttpError(400, `Uzupełnij pole: ${field}`);
  return result;
}

function optionalText(value: unknown, max: number): string | undefined {
  return typeof value === "string" ? value.trim().slice(0, max) || undefined : undefined;
}

/** Puste hasło oznacza stację bez hasła. Wiki Teltoniki podaje 32-40 znaków dla AuthorizationKey. */
function stationPassword(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length < 16 || value.length > 40) throw new HttpError(400, "Hasło stacji musi mieć od 16 do 40 znaków");
  return value;
}
