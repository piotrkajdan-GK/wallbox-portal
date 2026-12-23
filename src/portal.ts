import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { type CentralSystem, OCPP_PATH, hashPassword, isStationId, normalizeTag, verifyPassword } from "./central.ts";
import { OcppError } from "./connection.ts";
import type { Db } from "./db.ts";
import { lanAddresses } from "./lan.ts";
import { detectOutlet } from "./outlet.ts";
import { buildReport, NO_ORG, reportToExcel, type Scope } from "./report.ts";
import type { SimulatedStation } from "./simulator.ts";

const SESSION_MS = 12 * 3600_000;
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_ATTEMPTS = 10;
/** Suma prób z jednego adresu na wszystkie konta. Wyższa, bo całe biuro ma zwykle jeden adres. */
const ADDRESS_ATTEMPTS = 50;
const AUDIT_KEPT = "12 months";
const ADMIN = "admin";
/** Poniżej 6 A auta nie ładują (IEC 61851-1). */
const MIN_CURRENT_A = 6;
const CARD_LABEL = "coalesce(t.deleted_card_label, c.label) as card_label";
const JOIN_CARD = "left join cards c on c.id_tag = t.id_tag and c.org_id is not distinct from t.org_id";

/** Zalogowane konto. Administrator nie ma `id` ani `orgId`. */
interface Account {
  id?: number;
  login: string;
  orgId: number | undefined;
  orgName?: string;
}

interface StoredUser {
  id: number;
  login: string;
  password_hash: string;
  org_id: number;
  org_name: string;
}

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

  // Administrator loguje się hasłem z ADMIN_PASSWORD. Właściciele organizacji mają konta w bazie.
  const failures = new Map<string, { count: number; until: number }>();
  const noUserHash = hashPassword(randomBytes(16).toString("hex"));

  const findUser = async (column: "id" | "login", value: string | number): Promise<StoredUser | undefined> => {
    const [user] = await db.query<StoredUser>(
      `select u.id, u.login, u.password_hash, u.org_id, o.name as org_name from users u join organizations o on o.id = u.org_id where u.${column} = $1`,
      [value],
    );
    return user;
  };
  // Podpis zależy od hasła, więc jego zmiana od razu kończy wszystkie sesje tego konta.
  const sign = (id: string, expires: string, credential: string) =>
    createHmac("sha256", options.secret).update(`${id}.${expires}.${credential}`).digest("hex");
  const startSession = (req: Request, res: Response, id: string, credential: string) => {
    const expires = String(Date.now() + SESSION_MS);
    res.cookie("session", `${id}.${expires}.${sign(id, expires, credential)}`, { httpOnly: true, sameSite: "strict", secure: req.secure, maxAge: SESSION_MS });
  };
  const readSession = async (req: Request): Promise<Account | undefined> => {
    const [, id, expires, signature] = /(?:^|;\s*)session=(admin|\d{1,9})\.(\d+)\.([0-9a-f]+)/.exec(req.headers.cookie ?? "") ?? [];
    if (!id || !expires || !signature || Number(expires) <= Date.now()) return undefined;
    if (id === ADMIN) return same(signature, sign(id, expires, options.password)) ? { login: ADMIN, orgId: undefined } : undefined;
    const user = await findUser("id", Number(id));
    return user && same(signature, sign(id, expires, user.password_hash)) ? { id: user.id, login: user.login, orgId: user.org_id, orgName: user.org_name } : undefined;
  };

  const audit = (login: string, req: Request, method = req.method) => {
    db.query("insert into audit (login, ip, method, path) values ($1, $2, $3, $4)", [login, req.ip ?? null, method, req.originalUrl.split("?")[0]!.replace(/^\/api/, "").slice(0, 300)])
      .then(() => db.query("delete from audit where at < now() - $1::interval", [AUDIT_KEPT]))
      .catch((err) => console.error("Błąd zapisu dziennika działań:", err.message));
  };

  app.post("/api/login", async (req, res) => {
    const login = normalizeLogin(req.body?.login) || ADMIN;
    const password = String(req.body?.password ?? "").slice(0, 200);
    const now = Date.now();
    for (const [key, value] of failures) if (value.until < now) failures.delete(key);
    // Limit na adres i konto osobno, żeby jedna osoba w biurze nie zablokowała pozostałych.
    const attempt = `${req.ip} ${login}`;
    const address = String(req.ip);
    const count = (key: string) => failures.get(key)?.count ?? 0;
    if (count(attempt) >= LOGIN_ATTEMPTS || count(address) >= ADDRESS_ATTEMPTS) throw new HttpError(429, "Za dużo prób. Spróbuj ponownie za kwadrans.");

    const user = login === ADMIN ? undefined : await findUser("login", login);
    const valid = login === ADMIN ? same(password, options.password) : (await verifyPassword(password, user?.password_hash ?? noUserHash)) && !!user;
    if (!valid) {
      if (failures.size > 10_000) failures.clear();
      for (const key of [attempt, address]) failures.set(key, { count: count(key) + 1, until: now + LOGIN_WINDOW_MS });
      // Nieznanego loginu nie zapisujemy, bo ktoś mógł wpisać w to pole hasło.
      audit(login === ADMIN || user ? login : "(nieznany login)", req, "FAILED");
      throw new HttpError(401, "Nieprawidłowy login lub hasło");
    }
    failures.delete(attempt);
    audit(login, req);
    startSession(req, res, user ? String(user.id) : ADMIN, user?.password_hash ?? options.password);
    res.json({ ok: true });
  });
  app.post("/api/logout", (_req, res) => {
    res.clearCookie("session");
    res.json({ ok: true });
  });

  const api = express.Router();
  api.use(async (req: Request, res: Response, next: NextFunction) => {
    const account = await readSession(req);
    if (!account) throw new HttpError(401, "Zaloguj się");
    res.locals.account = account;
    if (req.method !== "GET" && !req.path.startsWith("/simulator/")) {
      res.on("finish", () => {
        if (res.statusCode < 400) audit(account.login, req);
      });
    }
    next();
  });
  app.use("/api", api);

  const accountOf = (res: Response) => res.locals.account as Account;
  /** Zakres danych konta: administrator widzi wszystko, właściciel tylko swoją organizację. */
  const scopeOf = (res: Response): Scope => accountOf(res).orgId ?? "all";
  const inScope = (scope: Scope) => [scope === "all", scope === "all" ? null : scope];

  /** Cudza stacja wygląda dla właściciela tak samo jak nieistniejąca. */
  async function requireStation(res: Response, id: string): Promise<void> {
    const found = await db.query("select 1 from stations where id = $1 and ($2::boolean or org_id is not distinct from $3::int)", [id, ...inScope(scopeOf(res))]);
    if (!found.length) throw new HttpError(404, "Nie ma takiej stacji");
  }

  // ===== Dostępne dla administratora i właścicieli, zawsze w zakresie konta =====

  api.get("/state", async (req, res) => {
    const account = accountOf(res);
    const admin = account.orgId === undefined;
    const scope = inScope(scopeOf(res));
    const [stations, connectors, transactions, cards, unknownCards, organizations, users] = await Promise.all([
      db.query(
        `select s.id, s.name, s.vendor, s.model, s.firmware, s.serial, s.booted_at, s.last_seen_at, s.installer_max_a, s.limit_a, s.limit_state, s.limit_at, s.outlet, s.cable_lock, s.cable_lock_state, s.org_id, o.name as org_name, s.password_hash is not null as has_password, s.password_confirmed
         from stations s left join organizations o on o.id = s.org_id where $1::boolean or s.org_id is not distinct from $2::int order by s.name, s.id`,
        scope,
      ),
      db.query("select * from connectors order by connector_id"),
      db.query(`select t.*, ${CARD_LABEL} from transactions t ${JOIN_CARD} where t.stopped_at is null and ($1::boolean or t.org_id is not distinct from $2::int) order by t.id`, scope),
      db.query("select c.*, o.name as org_name from cards c left join organizations o on o.id = c.org_id where $1::boolean or c.org_id is not distinct from $2::int order by c.label, c.id_tag", scope),
      db.query(
        `select u.*, s.name as station_name, s.org_id from unknown_cards u join stations s on s.id = u.station_id
         where $1::boolean or s.org_id is not distinct from $2::int order by u.seen_at desc limit 10`,
        scope,
      ),
      admin ? db.query("select id, name from organizations order by name") : [],
      admin ? db.query("select id, login, org_id from users order by login") : [],
    ]);
    res.json({
      account: { login: account.login, admin, orgName: account.orgName },
      stations: stations.map((s) => ({
        ...s,
        // Wybór administratora ma pierwszeństwo przed rozpoznaniem po modelu.
        outlet_detected: detectOutlet(s.model as string | null) ?? null,
        outlet: s.outlet ?? detectOutlet(s.model as string | null) ?? null,
        outlet_manual: s.outlet !== null,
        online: central.isOnline(s.id as string),
        connectors: connectors.filter((c) => c.station_id === s.id),
        transactions: transactions.filter((t) => t.station_id === s.id),
      })),
      cards,
      unknownCards,
      ...(admin && {
        organizations: organizations.map((o) => ({ ...o, users: users.filter((u) => u.org_id === o.id) })),
        ocppUrls: ocppUrls(req),
        unknownStations: [...central.unknownStations].map(([id, at]) => ({ id, at })),
        simulator: options.simulator && { stationId: options.simulator.id, plugged: options.simulator.station.isPlugged },
      }),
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

  // --- Ładowanie ---

  api.post("/stations/:id/start", async (req, res) => {
    const connectorId = Number(req.body?.connectorId ?? 1);
    if (!Number.isInteger(connectorId) || connectorId < 1) throw new HttpError(400, "Nieprawidłowy numer złącza");
    await requireStation(res, req.params.id);
    const open = await db.query("select 1 from transactions where station_id = $1 and connector_id = $2 and stopped_at is null", [req.params.id, connectorId]);
    if (open.length) throw new HttpError(409, "Na tym złączu trwa już ładowanie");
    res.json({ status: await central.remoteStart(req.params.id, connectorId) });
  });

  api.post("/stations/:id/stop", async (req, res) => {
    const transactionId = Number(req.body?.transactionId);
    if (!Number.isInteger(transactionId)) throw new HttpError(400, "Brak numeru sesji");
    await requireStation(res, req.params.id);
    res.json({ status: await central.remoteStop(req.params.id, transactionId) });
  });

  /**
   * Limit tylko w dół: nie może przekroczyć prądu, który ustawił instalator.
   * Tę górną granicę wpisuje administrator, a właściciel zmienia sam limit.
   */
  api.put("/stations/:id/limit", async (req, res) => {
    const { id } = req.params;
    await requireStation(res, id);
    let max: number;
    if (accountOf(res).orgId === undefined) {
      max = amps(req.body?.installerMaxA, MIN_CURRENT_A, 80, "Prąd ustawiony przez instalatora");
    } else {
      const [station] = await db.query<{ installer_max_a: number | null }>("select installer_max_a from stations where id = $1", [id]);
      if (!station?.installer_max_a) throw new HttpError(409, "Administrator musi najpierw wpisać prąd ustawiony przez instalatora");
      max = station.installer_max_a;
    }
    const limitA = req.body?.limitA;
    const limit = limitA === null || limitA === "" ? null : amps(limitA, MIN_CURRENT_A, max, "Limit");
    await db.query("update stations set installer_max_a = $2, limit_a = $3, limit_state = 'pending', limit_at = now() where id = $1", [id, max, limit]);
    await central.sendLimit(id);
    central.emit("change");
    const [saved] = await db.query("select limit_a, limit_state from stations where id = $1", [id]);
    res.json(saved);
  });

  // --- Kabel w gnieździe ---

  async function requireSocket(res: Response, id: string): Promise<void> {
    await requireStation(res, id);
    const [station] = await db.query<{ outlet: string | null; model: string | null }>("select outlet, model from stations where id = $1", [id]);
    if ((station?.outlet ?? detectOutlet(station?.model ?? null)) !== "socket") throw new HttpError(409, "Ta stacja nie jest oznaczona jako stacja z gniazdem");
  }

  api.put("/stations/:id/cable-lock", async (req, res) => {
    const { id } = req.params;
    await requireSocket(res, id);
    if (typeof req.body?.locked !== "boolean") throw new HttpError(400, "Brak pola locked");
    await db.query("update stations set cable_lock = $2, cable_lock_state = 'pending' where id = $1", [id, req.body.locked]);
    await central.sendCableLock(id);
    central.emit("change");
    const [saved] = await db.query("select cable_lock, cable_lock_state from stations where id = $1", [id]);
    res.json(saved);
  });

  api.post("/stations/:id/unlock", async (req, res) => {
    const { id } = req.params;
    await requireSocket(res, id);
    const connectorId = Number(req.body?.connectorId ?? 1);
    if (!Number.isInteger(connectorId) || connectorId < 1) throw new HttpError(400, "Nieprawidłowy numer złącza");
    // Według OCPP odblokowanie w trakcie ładowania kończy sesję, więc wymagamy, żeby ktoś zrobił to świadomie.
    const open = await db.query("select 1 from transactions where station_id = $1 and connector_id = $2 and stopped_at is null", [id, connectorId]);
    if (open.length) throw new HttpError(409, "Trwa ładowanie. Najpierw je zatrzymaj, a potem zwolnij kabel.");
    res.json(await central.call(id, "UnlockConnector", { connectorId }));
  });

  // --- Sesje i raport ---

  api.get("/transactions", async (_req, res) => {
    res.json(
      await db.query(
        `select t.*, s.name as station_name, o.name as org_name, ${CARD_LABEL} from transactions t
         join stations s on s.id = t.station_id left join organizations o on o.id = t.org_id ${JOIN_CARD}
         where $1::boolean or t.org_id is not distinct from $2::int
         order by t.started_at desc, t.id desc limit 200`,
        inScope(scopeOf(res)),
      ),
    );
  });

  /** Właściciel zawsze dostaje raport swojej organizacji. Wybór organizacji ma znaczenie tylko dla administratora. */
  async function reportScope(req: Request, res: Response): Promise<{ scope: Scope; name: string }> {
    const { orgId, orgName } = accountOf(res);
    if (orgId !== undefined) return { scope: orgId, name: orgName! };
    const org = String(req.query.org ?? "all");
    if (org === "all") return { scope: "all", name: "" };
    if (org === "none") return { scope: null, name: NO_ORG };
    const [found] = await db.query<{ id: number; name: string }>("select id, name from organizations where id = $1", [numericId(org)]);
    if (!found) throw new HttpError(404, "Nie ma takiej organizacji");
    return { scope: found.id, name: found.name };
  }

  api.get("/report", async (req, res) => {
    const { from, to } = period(req);
    const { people, energyWh, sessions } = await buildReport(db, from, to, (await reportScope(req, res)).scope);
    res.json({ people, energyWh, sessions: sessions.length });
  });

  api.get("/report.xlsx", async (req, res) => {
    const { from, to, timeZone } = period(req);
    const { scope, name } = await reportScope(req, res);
    const report = await buildReport(db, from, to, scope);
    const title = name ? `Raport ładowania: ${name},` : "Raport ładowania";
    const file = await reportToExcel(report, from, to, timeZone, title, scope === "all");
    const day = (date: Date) => date.toLocaleDateString("sv-SE", { timeZone });
    res.attachment(`raport-ladowania-${day(from)}-${day(new Date(to.getTime() - 1))}.xlsx`).send(file);
  });

  // --- Karty RFID ---

  /** Organizacja karty: właściciel dodaje tylko do swojej, administrator wskazuje dowolną albo żadną. */
  async function cardOrg(res: Response, requested: unknown): Promise<number | null> {
    return accountOf(res).orgId ?? (await optionalOrg(requested));
  }

  async function requireCard(res: Response, rawId: string): Promise<number> {
    const [card] = await db.query<{ id: number }>("select id from cards where id = $1 and ($2::boolean or org_id is not distinct from $3::int)", [numericId(rawId), ...inScope(scopeOf(res))]);
    if (!card) throw new HttpError(404, "Nie ma takiej karty");
    return card.id;
  }

  /** Zapisuje nazwę karty w jej sesjach, zanim karta zniknie z organizacji. */
  const keepLabel = (cardId: number) =>
    db.query(
      `update transactions t set deleted_card_label = c.label from cards c
       where c.id = $1 and t.id_tag = c.id_tag and t.org_id is not distinct from c.org_id and t.source = 'rfid' and t.deleted_card_label is null`,
      [cardId],
    );
  const forgetUnknown = (idTag: string, orgId: number | null) =>
    db.query("delete from unknown_cards u using stations s where s.id = u.station_id and u.id_tag = $1 and s.org_id is not distinct from $2::int", [idTag, orgId]);

  api.post("/cards", async (req, res) => {
    const idTag = normalizeTag(req.body?.idTag);
    if (!/^[\x21-\x7e]{1,20}$/.test(idTag)) throw new HttpError(400, "Numer karty musi mieć od 1 do 20 znaków, bez spacji");
    const label = text(req.body?.label, "Nazwa karty", 80);
    const orgId = await cardOrg(res, req.body?.orgId);
    const added = await db.query("insert into cards (id_tag, label, org_id) values ($1, $2, $3) on conflict do nothing returning id", [idTag, label, orgId]);
    if (!added.length) throw new HttpError(409, "Ta karta jest już na liście");
    await forgetUnknown(idTag, orgId);
    central.emit("change");
    res.status(201).json({ ok: true });
  });

  api.patch("/cards/:id", async (req, res) => {
    const id = await requireCard(res, req.params.id);
    if (typeof req.body?.blocked !== "boolean") throw new HttpError(400, "Brak pola blocked");
    await db.query("update cards set blocked = $2 where id = $1", [id, req.body.blocked]);
    central.emit("change");
    res.json({ ok: true });
  });

  api.delete("/cards/:id", async (req, res) => {
    const id = await requireCard(res, req.params.id);
    await keepLabel(id);
    await db.query("delete from cards where id = $1", [id]);
    central.emit("change");
    res.json({ ok: true });
  });

  api.delete("/unknown-cards/:stationId/:idTag", async (req, res) => {
    await requireStation(res, req.params.stationId);
    await db.query("delete from unknown_cards where station_id = $1 and id_tag = $2", [req.params.stationId, req.params.idTag]);
    central.emit("change");
    res.json({ ok: true });
  });

  // --- Własne hasło ---

  api.post("/password", async (req, res) => {
    const account = accountOf(res);
    if (account.id === undefined) throw new HttpError(400, "Hasło administratora zmienia się w ustawieniach serwera (ADMIN_PASSWORD)");
    const user = await findUser("id", account.id);
    if (!user || !(await verifyPassword(String(req.body?.current ?? "").slice(0, 200), user.password_hash))) throw new HttpError(400, "Obecne hasło jest nieprawidłowe");
    const next = String(req.body?.next ?? "");
    if (next.length < 10 || next.length > 200) throw new HttpError(400, "Nowe hasło musi mieć co najmniej 10 znaków");
    const hash = hashPassword(next);
    await db.query("update users set password_hash = $2 where id = $1", [user.id, hash]);
    startSession(req, res, String(user.id), hash);
    res.json({ ok: true });
  });

  // ===== Od tego miejsca tylko administrator =====

  api.use((_req, res, next) => next(accountOf(res).orgId === undefined ? undefined : new HttpError(403, "Ta funkcja jest dostępna tylko dla administratora")));

  // --- Organizacje i konta ---

  async function optionalOrg(value: unknown): Promise<number | null> {
    if (value === undefined || value === null || value === "") return null;
    return requireOrg(String(value));
  }

  async function requireOrg(rawId: string): Promise<number> {
    const [org] = await db.query<{ id: number }>("select id from organizations where id = $1", [numericId(rawId)]);
    if (!org) throw new HttpError(404, "Nie ma takiej organizacji");
    return org.id;
  }

  api.post("/organizations", async (req, res) => {
    const added = await db.query<{ id: number }>("insert into organizations (name) values ($1) on conflict do nothing returning id", [text(req.body?.name, "Nazwa", 80)]);
    if (!added.length) throw new HttpError(409, "Organizacja o tej nazwie już istnieje");
    central.emit("change");
    res.status(201).json({ id: added[0]!.id });
  });

  api.patch("/organizations/:id", async (req, res) => {
    const id = await requireOrg(req.params.id);
    const name = text(req.body?.name, "Nazwa", 80);
    if ((await db.query("select 1 from organizations where name = $1 and id <> $2", [name, id])).length) throw new HttpError(409, "Organizacja o tej nazwie już istnieje");
    await db.query("update organizations set name = $2 where id = $1", [id, name]);
    central.emit("change");
    res.json({ ok: true });
  });

  api.delete("/organizations/:id", async (req, res) => {
    const id = await requireOrg(req.params.id);
    const used = await db.query(
      "select 1 from stations where org_id = $1 union all select 1 from cards where org_id = $1 union all select 1 from transactions where org_id = $1 limit 1",
      [id],
    );
    if (used.length) throw new HttpError(409, "Organizacja ma stacje, karty lub historię ładowań, więc nie można jej usunąć. Możesz usunąć konta jej właścicieli.");
    await db.query("delete from organizations where id = $1", [id]);
    central.emit("change");
    res.json({ ok: true });
  });

  /** Ustawia dokładnie taki zestaw stacji organizacji, jaki zaznaczył administrator. */
  api.put("/organizations/:id/stations", async (req, res) => {
    const orgId = await requireOrg(req.params.id);
    const wanted: unknown = req.body?.stationIds;
    if (!Array.isArray(wanted) || !wanted.every((v) => typeof v === "string")) throw new HttpError(400, "Brak listy stacji");
    const stations = await db.query<{ id: string; name: string; org_id: number | null }>("select id, name, org_id from stations where org_id = $1 or id = any($2)", [orgId, wanted]);
    const foreign = stations.find((s) => s.org_id !== null && s.org_id !== orgId);
    if (foreign) throw new HttpError(409, `Stacja ${foreign.name} należy już do innej organizacji`);
    const changed = stations.filter((s) => (s.org_id === orgId) !== wanted.includes(s.id));
    for (const s of changed) {
      const open = await db.query("select 1 from transactions where station_id = $1 and stopped_at is null", [s.id]);
      if (open.length && central.isOnline(s.id)) throw new HttpError(409, `Na stacji ${s.name} trwa ładowanie. Zakończ je, a potem zmień przydział.`);
    }
    for (const s of changed) {
      await db.query("update stations set org_id = $2 where id = $1", [s.id, wanted.includes(s.id) ? orgId : null]);
      // Karty przyłożone wcześniej nie dotyczą nowej organizacji.
      await db.query("delete from unknown_cards where station_id = $1", [s.id]);
    }
    central.emit("change");
    res.json({ ok: true });
  });

  api.post("/organizations/:id/users", async (req, res) => {
    const orgId = await requireOrg(req.params.id);
    const login = normalizeLogin(req.body?.login);
    if (!/^[a-z0-9._@+-]{3,100}$/.test(login) || login === ADMIN) throw new HttpError(400, "Login musi mieć od 3 do 100 znaków, bez spacji i polskich liter. Może to być adres e-mail.");
    const password = newPassword();
    const added = await db.query("insert into users (login, password_hash, org_id) values ($1, $2, $3) on conflict do nothing returning id", [login, hashPassword(password), orgId]);
    if (!added.length) throw new HttpError(409, "Ten login jest już zajęty");
    central.emit("change");
    res.status(201).json({ login, password });
  });

  api.post("/users/:id/password", async (req, res) => {
    const password = newPassword();
    const [user] = await db.query<{ login: string }>("update users set password_hash = $2 where id = $1 returning login", [numericId(req.params.id), hashPassword(password)]);
    if (!user) throw new HttpError(404, "Nie ma takiego konta");
    res.json({ login: user.login, password });
  });

  api.delete("/users/:id", async (req, res) => {
    await db.query("delete from users where id = $1", [numericId(req.params.id)]);
    central.emit("change");
    res.json({ ok: true });
  });

  api.put("/cards/:id/organization", async (req, res) => {
    const id = await requireCard(res, req.params.id);
    const orgId = await optionalOrg(req.body?.orgId);
    const [clash] = await db.query("select 1 from cards a join cards b on b.id_tag = a.id_tag and b.id <> a.id where a.id = $1 and b.org_id is not distinct from $2::int", [id, orgId]);
    if (clash) throw new HttpError(409, "Ta karta jest już w wybranej organizacji");
    await keepLabel(id);
    const [card] = await db.query<{ id_tag: string }>("update cards set org_id = $2 where id = $1 returning id_tag", [id, orgId]);
    await forgetUnknown(card!.id_tag, orgId);
    central.emit("change");
    res.json({ ok: true });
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
    await requireStation(res, req.params.id);
    if (req.body?.name !== undefined) await db.query("update stations set name = $2 where id = $1", [req.params.id, text(req.body.name, "Nazwa", 80)]);
    if (req.body?.password !== undefined) {
      const password = stationPassword(req.body.password);
      await db.query("update stations set password_hash = $2, password_confirmed = true where id = $1", [req.params.id, password && hashPassword(password)]);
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

  api.put("/stations/:id/outlet", async (req, res) => {
    await requireStation(res, req.params.id);
    const outlet = req.body?.outlet || null;
    if (outlet !== null && outlet !== "socket" && outlet !== "cable") throw new HttpError(400, "Wybierz gniazdo albo kabel");
    await db.query("update stations set outlet = $2 where id = $1", [req.params.id, outlet]);
    central.emit("change");
    res.json({ ok: true });
  });

  api.post("/stations/:id/secure", async (req, res) => {
    await requireStation(res, req.params.id);
    res.json(await central.secure(req.params.id));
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

  // --- Dziennik działań ---

  api.get("/audit", async (_req, res) => {
    res.json(await db.query("select id, at, login, ip, method, path from audit order by id desc limit 300"));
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

function same(a: string, b: string): boolean {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function normalizeLogin(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase().slice(0, 200) : "";
}

/** 16 znaków bez podobnych do siebie (0/o, 1/l/i), żeby dało się je przepisać. */
function newPassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789+"; // 32 znaki, więc każdy jest tak samo prawdopodobny
  return [...randomBytes(16)].map((b) => alphabet[b % 32]).join("");
}

function amps(value: unknown, min: number, max: number, field: string): number {
  const number = value === "" || value === null ? Number.NaN : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new HttpError(400, `${field}: wpisz pełną liczbę od ${min} do ${max} A`);
  return number;
}

function numericId(value: string): number {
  if (!/^\d{1,9}$/.test(value)) throw new HttpError(404, "Nie znaleziono");
  return Number(value);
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
