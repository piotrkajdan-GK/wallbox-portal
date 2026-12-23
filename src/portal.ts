import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { type CentralSystem, OCPP_PATH, hashPassword, isStationId, normalizeTag, verifyPassword } from "./central.ts";
import { OcppError } from "./connection.ts";
import type { Db } from "./db.ts";
import { lanAddresses } from "./lan.ts";
import { detectOutlet } from "./outlet.ts";
import { stationLog } from "./log.ts";
import { buildReport, CARD, JOIN_CARD, NO_ORG, reportToCsv, reportToExcel, sessionStatus, STATION_NAME, type Scope } from "./report.ts";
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
const ORG_FIELDS = "id, name, invoice_name, nip, invoice_address, invoice_email, sub_from::text, sub_to::text, renewal_requested_at";
const ROLES = { owner: "właściciel", user: "użytkownik", service: "serwis" };

/**
 * Role wzorowane na Zaptec (https://docs.zaptec.com/docs/roles-and-permissions):
 * właściciel prowadzi organizację, użytkownik tylko ładuje i widzi swoje sesje, serwis obsługuje stacje od strony technicznej.
 */
type Role = "admin" | keyof typeof ROLES;

/** Zalogowane konto. Administrator nie ma `id` ani `orgId`. */
interface Account {
  id?: number;
  login: string;
  role: Role;
  orgId: number | undefined;
  orgName?: string;
}

interface StoredUser {
  id: number;
  login: string;
  password_hash: string;
  role: keyof typeof ROLES;
  org_id: number;
  org_name: string;
}

interface StoredCard {
  id: number;
  id_tag: string;
  label: string;
  holder: string | null;
  blocked: boolean;
  org_id: number | null;
  user_id: number | null;
}

export interface PortalOptions {
  password: string;
  secret: string;
  simulators?: Map<string, SimulatedStation>;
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
      `select u.id, u.login, u.password_hash, u.role, u.org_id, o.name as org_name from users u join organizations o on o.id = u.org_id where u.${column} = $1`,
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
    if (id === ADMIN) return same(signature, sign(id, expires, options.password)) ? { login: ADMIN, role: "admin", orgId: undefined } : undefined;
    const user = await findUser("id", Number(id));
    return user && same(signature, sign(id, expires, user.password_hash)) ? { id: user.id, login: user.login, role: user.role, orgId: user.org_id, orgName: user.org_name } : undefined;
  };

  const audit = (login: string, req: Request, method = req.method, detail?: string) => {
    db.query("insert into audit (login, ip, method, path, detail) values ($1, $2, $3, $4, $5)", [login, req.ip ?? null, method, req.originalUrl.split("?")[0]!.replace(/^\/api/, "").slice(0, 300), detail?.slice(0, 500) ?? null])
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
        if (res.statusCode < 400) audit(account.login, req, req.method, res.locals.detail);
      });
    }
    next();
  });
  app.use("/api", api);

  const accountOf = (res: Response) => res.locals.account as Account;
  /** Dopuszcza podane role. Administrator może wszystko. */
  const only = (...roles: Role[]) => (_req: Request<any>, res: Response, next: NextFunction) => {
    const { role } = accountOf(res);
    next(role === "admin" || roles.includes(role) ? undefined : new HttpError(403, "Twoje konto nie ma dostępu do tej funkcji"));
  };
  /** Opis do dziennika działań. */
  const describe = (res: Response, detail: string) => void (res.locals.detail = detail);
  /** Zakres danych konta: administrator widzi wszystko, pozostali tylko swoją organizację. */
  const scopeOf = (res: Response): Scope => accountOf(res).orgId ?? "all";
  const inScope = (scope: Scope) => [scope === "all", scope === "all" ? null : scope];

  /** Cudza stacja wygląda tak samo jak nieistniejąca. */
  async function requireStation(res: Response, id: string): Promise<void> {
    const found = await db.query("select 1 from stations where id = $1 and ($2::boolean or org_id is not distinct from $3::int)", [id, ...inScope(scopeOf(res))]);
    if (!found.length) throw new HttpError(404, "Nie ma takiej stacji");
  }

  // ===== Dostępne dla kont organizacji, zawsze w zakresie konta i roli =====

  api.get("/state", async (req, res) => {
    const account = accountOf(res);
    const admin = account.role === "admin";
    const managesCards = admin || account.role === "owner";
    const scope = inScope(scopeOf(res));
    const [stations, connectors, transactions, cards, unknownCards, organizations, users] = await Promise.all([
      db.query(
        `select s.id, s.name, s.address, s.vendor, s.model, s.firmware, s.serial, s.booted_at, s.last_seen_at, s.installer_max_a, s.limit_a, s.limit_state, s.limit_at, s.outlet, s.cable_lock, s.cable_lock_state, s.org_id, o.name as org_name
         from stations s left join organizations o on o.id = s.org_id where $1::boolean or s.org_id is not distinct from $2::int order by s.name, s.id`,
        scope,
      ),
      db.query("select * from connectors order by connector_id"),
      db.query(`select t.*, ${CARD} from transactions t ${JOIN_CARD} where t.stopped_at is null and ($1::boolean or t.org_id is not distinct from $2::int) order by t.id`, scope),
      managesCards ? db.query("select c.*, o.name as org_name from cards c left join organizations o on o.id = c.org_id where $1::boolean or c.org_id is not distinct from $2::int order by c.label, c.id_tag", scope) : [],
      managesCards ? db.query(
        `select u.*, s.name as station_name, s.org_id from unknown_cards u join stations s on s.id = u.station_id
         where $1::boolean or s.org_id is not distinct from $2::int order by u.seen_at desc limit 10`,
        scope,
      ) : [],
      db.query(`select ${ORG_FIELDS} from organizations where $1::boolean or id is not distinct from $2::int order by name`, scope),
      managesCards ? db.query("select id, login, role, org_id from users where $1::boolean or org_id is not distinct from $2::int order by login", scope) : [],
    ]);
    // Kto ładuje, widzi administrator i właściciel. Użytkownik rozpoznaje tylko własną sesję.
    const visible = (t: Record<string, unknown>) => {
      const mine = account.id !== undefined && t.user_id === account.id;
      if (managesCards || mine) return { ...t, mine };
      return { ...t, id_tag: undefined, source: undefined, user_id: undefined, card_label: undefined, card_holder: undefined, deleted_card_label: undefined, deleted_card_holder: undefined, hidden: true };
    };
    res.json({
      account: { id: account.id, login: account.login, role: account.role, orgName: account.orgName },
      ...(account.role === "owner" && { organization: organizations[0], users }),
      stations: stations.map((s) => ({
        ...s,
        // Wybór administratora ma pierwszeństwo przed rozpoznaniem po modelu.
        outlet_detected: detectOutlet(s.model as string | null) ?? null,
        outlet: s.outlet ?? detectOutlet(s.model as string | null) ?? null,
        outlet_manual: s.outlet !== null,
        online: central.isOnline(s.id as string),
        connectors: connectors.filter((c) => c.station_id === s.id),
        transactions: transactions.filter((t) => t.station_id === s.id).map(visible),
      })),
      cards,
      unknownCards,
      ...(admin && {
        organizations: organizations.map((o) => ({ ...o, users: users.filter((u) => u.org_id === o.id) })),
        ocppUrls: ocppUrls(req),
        unknownStations: [...central.unknownStations].map(([id, at]) => ({ id, at })),
        simulators: Object.fromEntries([...(options.simulators ?? [])].map(([id, station]) => [id, station.connectors.map((c) => ({ id: c.id, plugged: c.plugged }))])),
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
    res.json({ status: await central.remoteStart(req.params.id, connectorId, accountOf(res).id) });
  });

  api.post("/stations/:id/stop", async (req, res) => {
    const transactionId = Number(req.body?.transactionId);
    if (!Number.isInteger(transactionId)) throw new HttpError(400, "Brak numeru sesji");
    await requireStation(res, req.params.id);
    const account = accountOf(res);
    if (account.role === "user" && !(await db.query("select 1 from transactions where id = $1 and station_id = $2 and user_id = $3", [transactionId, req.params.id, account.id])).length) {
      throw new HttpError(403, "Możesz zatrzymać tylko własne ładowanie");
    }
    res.json({ status: await central.remoteStop(req.params.id, transactionId) });
  });

  /**
   * Limit tylko w dół: nie może przekroczyć prądu, który ustawił instalator.
   * Tę górną granicę wpisuje administrator lub serwis, a właściciel zmienia sam limit.
   */
  api.put("/stations/:id/limit", only("owner", "service"), async (req, res) => {
    const { id } = req.params;
    await requireStation(res, id);
    let max: number;
    if (accountOf(res).role !== "owner") {
      max = amps(req.body?.installerMaxA, MIN_CURRENT_A, 80, "Prąd ustawiony przez instalatora");
    } else {
      const [station] = await db.query<{ installer_max_a: number | null }>("select installer_max_a from stations where id = $1", [id]);
      if (!station?.installer_max_a) throw new HttpError(409, "Administrator musi najpierw wpisać prąd ustawiony przez instalatora");
      max = station.installer_max_a;
    }
    const limitA = req.body?.limitA;
    const limit = limitA === null || limitA === "" ? null : amps(limitA, MIN_CURRENT_A, max, "Limit");
    const [above] = await db.query<{ connector_id: number; limit_a: number }>("select connector_id, limit_a from connectors where station_id = $1 and limit_a > $2 order by connector_id", [id, max]);
    if (above) throw new HttpError(409, `Złącze ${above.connector_id} ma limit ${above.limit_a} A. Najpierw go zmniejsz.`);
    await db.query("update stations set installer_max_a = $2, limit_a = $3, limit_state = 'pending', limit_at = now() where id = $1", [id, max, limit]);
    await central.sendLimit(id);
    central.emit("change");
    const [saved] = await db.query("select limit_a, limit_state from stations where id = $1", [id]);
    res.json(saved);
  });

  /** Osobny limit złącza ma sens tylko w stacji z kilkoma złączami. W zwykłej stacji wystarcza limit stacji. */
  api.put("/stations/:id/connectors/:connector/limit", only("owner", "service"), async (req, res) => {
    const { id } = req.params;
    await requireStation(res, id);
    const connector = Number(req.params.connector);
    const connectors = await db.query<{ connector_id: number }>("select connector_id from connectors where station_id = $1 and connector_id > 0", [id]);
    if (!connectors.some((c) => c.connector_id === connector)) throw new HttpError(404, "Stacja nie ma takiego złącza");
    if (connectors.length < 2) throw new HttpError(409, "Ta stacja ma jedno złącze. Ustaw limit całej stacji.");
    const [station] = await db.query<{ installer_max_a: number | null }>("select installer_max_a from stations where id = $1", [id]);
    if (!station?.installer_max_a) throw new HttpError(409, "Administrator musi najpierw wpisać prąd ustawiony przez instalatora");
    const limitA = req.body?.limitA;
    const limit = limitA === null || limitA === "" ? null : amps(limitA, MIN_CURRENT_A, station.installer_max_a, "Limit");
    const key = [id, connector];
    await db.query("update connectors set limit_a = $3, limit_state = 'pending', limit_at = now() where station_id = $1 and connector_id = $2", [...key, limit]);
    await central.sendLimit(id, connector);
    central.emit("change");
    const [saved] = await db.query("select limit_a, limit_state from connectors where station_id = $1 and connector_id = $2", key);
    res.json(saved);
  });

  // --- Kabel w gnieździe ---

  async function requireSocket(res: Response, id: string): Promise<void> {
    await requireStation(res, id);
    const [station] = await db.query<{ outlet: string | null; model: string | null }>("select outlet, model from stations where id = $1", [id]);
    if ((station?.outlet ?? detectOutlet(station?.model ?? null)) !== "socket") throw new HttpError(409, "Ta stacja nie jest oznaczona jako stacja z gniazdem");
  }

  api.put("/stations/:id/cable-lock", only("owner", "service"), async (req, res) => {
    const { id } = req.params;
    await requireSocket(res, id);
    if (typeof req.body?.locked !== "boolean") throw new HttpError(400, "Brak pola locked");
    await db.query("update stations set cable_lock = $2, cable_lock_state = 'pending' where id = $1", [id, req.body.locked]);
    await central.sendCableLock(id);
    central.emit("change");
    const [saved] = await db.query("select cable_lock, cable_lock_state from stations where id = $1", [id]);
    res.json(saved);
  });

  api.post("/stations/:id/unlock", only("owner", "service"), async (req, res) => {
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

  api.get("/transactions", only("owner", "user"), async (_req, res) => {
    const account = accountOf(res);
    const list = await db.query<any>(
      `select t.*, ${STATION_NAME} as station_name, o.name as org_name, ${CARD} from transactions t
       join stations s on s.id = t.station_id left join organizations o on o.id = t.org_id ${JOIN_CARD}
       where ($1::boolean or t.org_id is not distinct from $2::int) and ($3::int is null or t.user_id = $3)
       order by t.started_at desc, t.id desc limit 200`,
      [...inScope(scopeOf(res)), account.role === "user" ? account.id : null],
    );
    res.json(list.map((t) => ({ ...t, ...sessionStatus(t) })));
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

  api.get("/report", only("owner"), async (req, res) => {
    const { from, to } = period(req);
    const { cards, energyWh, sessions } = await buildReport(db, from, to, (await reportScope(req, res)).scope);
    res.json({ cards, energyWh, sessions: sessions.length });
  });

  api.get("/report.:format", only("owner"), async (req, res) => {
    const { format } = req.params;
    if (format !== "xlsx" && format !== "csv") throw new HttpError(404, "Nie znaleziono");
    const { from, to, timeZone } = period(req);
    const { scope, name } = await reportScope(req, res);
    const report = await buildReport(db, from, to, scope);
    const day = (date: Date) => date.toLocaleDateString("sv-SE", { timeZone });
    const [first, last] = [day(from), day(new Date(to.getTime() - 1))];
    const title = `Raport ładowania${name && `: ${name},`} od ${first} do ${last}`;
    const file = format === "csv" ? reportToCsv(report, timeZone, scope === "all") : await reportToExcel(report, timeZone, title, scope === "all");
    audit(accountOf(res).login, req, "GET", `${format === "csv" ? "CSV" : "Excel"}, ${name || "wszystkie organizacje"}, od ${first} do ${last}`);
    res.attachment(`raport-ladowania-${first}-${last}.${format}`).send(file);
  });

  // --- Karty RFID ---

  /** Organizacja karty: właściciel dodaje tylko do swojej, administrator wskazuje dowolną albo żadną. */
  async function cardOrg(res: Response, requested: unknown): Promise<number | null> {
    return accountOf(res).orgId ?? (await optionalOrg(res, requested))?.id ?? null;
  }

  async function requireCard(res: Response, rawId: string): Promise<StoredCard> {
    const [card] = await db.query<StoredCard>("select id, id_tag, label, holder, blocked, org_id, user_id from cards where id = $1 and ($2::boolean or org_id is not distinct from $3::int)", [numericId(rawId), ...inScope(scopeOf(res))]);
    if (!card) throw new HttpError(404, "Nie ma takiej karty");
    return card;
  }

  /** Zapisuje w dotychczasowych sesjach nazwę i posiadacza karty, zanim karta zmieni posiadacza albo zniknie z organizacji. */
  const keepLabel = (cardId: number) =>
    db.query(
      `update transactions t set deleted_card_label = c.label, deleted_card_holder = c.holder from cards c
       where c.id = $1 and t.id_tag = c.id_tag and t.org_id is not distinct from c.org_id and t.source = 'rfid' and t.deleted_card_label is null`,
      [cardId],
    );
  /** Dopisuje zmianę do historii karty i do dziennika działań. */
  async function logCard(res: Response, card: { id: number; label: string; org_id: number | null }, change: string): Promise<void> {
    await db.query("insert into card_history (card_id, org_id, login, change) values ($1, $2, $3, $4)", [card.id, card.org_id, accountOf(res).login, change]);
    describe(res, `${card.label}: ${change}`);
  }
  /** Konto, które zobaczy sesje z tej karty. Musi należeć do tej samej organizacji. */
  async function cardUser(value: unknown, orgId: number | null): Promise<{ id: number; login: string } | null> {
    if (value === undefined || value === null || value === "") return null;
    const [user] = await db.query<{ id: number; login: string }>("select id, login from users where id = $1 and org_id is not distinct from $2::int", [numericId(String(value)), orgId]);
    if (!user) throw new HttpError(400, "To konto nie należy do organizacji karty");
    return user;
  }
  const forgetUnknown = (idTag: string, orgId: number | null) =>
    db.query("delete from unknown_cards u using stations s where s.id = u.station_id and u.id_tag = $1 and s.org_id is not distinct from $2::int", [idTag, orgId]);

  api.use(["/cards", "/unknown-cards"], only("owner"));

  api.post("/cards", async (req, res) => {
    const idTag = normalizeTag(req.body?.idTag);
    if (!/^[\x21-\x7e]{1,20}$/.test(idTag)) throw new HttpError(400, "Numer karty musi mieć od 1 do 20 znaków, bez spacji");
    const label = text(req.body?.label, "Nazwa karty", 80);
    const holder = optionalText(req.body?.holder, 80) ?? null;
    const orgId = await cardOrg(res, req.body?.orgId);
    const [added] = await db.query<{ id: number }>("insert into cards (id_tag, label, holder, org_id) values ($1, $2, $3, $4) on conflict do nothing returning id", [idTag, label, holder, orgId]);
    if (!added) throw new HttpError(409, "Ta karta jest już na liście");
    await logCard(res, { id: added.id, label, org_id: orgId }, `dodana, numer ${idTag}${holder ? `, posiadacz ${holder}` : ""}`);
    await forgetUnknown(idTag, orgId);
    central.emit("change");
    res.status(201).json({ ok: true });
  });

  /**
   * Blokada albo zmiana danych. Po zmianie posiadacza wcześniejsze sesje zostają przy poprzedniej osobie.
   * `fixHistory` oznacza poprawkę, na przykład literówki, która ma objąć też sesje tego samego posiadacza.
   */
  api.patch("/cards/:id", async (req, res) => {
    const card = await requireCard(res, req.params.id);
    const { blocked } = req.body ?? {};
    if (typeof blocked === "boolean") {
      await db.query("update cards set blocked = $2 where id = $1", [card.id, blocked]);
      if (blocked !== card.blocked) await logCard(res, card, blocked ? "zablokowana" : "odblokowana");
    } else {
      const label = text(req.body?.label, "Nazwa karty", 80);
      const holder = optionalText(req.body?.holder, 80) ?? null;
      const user = await cardUser(req.body?.userId, card.org_id);
      const changes: string[] = [];
      const note = (field: string, before: string | null, next: string | null) => void (before !== next && changes.push(`${field}: „${before ?? "brak"}” → „${next ?? "brak"}”`));
      note("nazwa", card.label, label);
      note("posiadacz", card.holder, holder);
      if (user?.id !== (card.user_id ?? undefined)) changes.push(user ? `konto w portalu: ${user.login}` : "konto w portalu: odłączone");
      if (changes.length) {
        // Pierwsze wpisanie posiadacza tylko uzupełnia dane, więc nie dzieli historii na dwie osoby.
        const completed = card.label === label && card.holder === null;
        if ((card.label !== label || card.holder !== holder) && !completed && req.body?.fixHistory !== true) await keepLabel(card.id);
        await db.query("update cards set label = $2, holder = $3, user_id = $4 where id = $1", [card.id, label, holder, user?.id ?? null]);
        await logCard(res, card, changes.join(", "));
      }
    }
    central.emit("change");
    res.json({ ok: true });
  });

  api.get("/cards/:id/history", async (req, res) => {
    const card = await requireCard(res, req.params.id);
    // Karta mogła wcześniej należeć do innej organizacji, a jej historia jest cudza.
    res.json(await db.query("select at, login, change from card_history where card_id = $1 and ($2::boolean or org_id is not distinct from $3::int) order by id desc limit 200", [card.id, ...inScope(scopeOf(res))]));
  });

  api.delete("/cards/:id", async (req, res) => {
    const card = await requireCard(res, req.params.id);
    await keepLabel(card.id);
    await db.query("delete from cards where id = $1", [card.id]);
    await logCard(res, card, `usunięta, numer ${card.id_tag}`);
    central.emit("change");
    res.json({ ok: true });
  });

  api.delete("/unknown-cards/:stationId/:idTag", async (req, res) => {
    await requireStation(res, req.params.stationId);
    await db.query("delete from unknown_cards where station_id = $1 and id_tag = $2", [req.params.stationId, req.params.idTag]);
    central.emit("change");
    res.json({ ok: true });
  });

  // --- Profil organizacji i subskrypcja ---

  api.put("/profile", only("owner"), async (req, res) => {
    const { orgId } = accountOf(res);
    if (orgId === undefined) throw new HttpError(400, "Dane organizacji zmieniasz na stronie Organizacje");
    await db.query("update organizations set invoice_name = $2, nip = $3, invoice_address = $4, invoice_email = $5 where id = $1", [orgId, ...invoiceData(req.body)]);
    central.emit("change");
    res.json({ ok: true });
  });

  /** Prośba trafia do administratora. Portal nie pobiera płatności ani sam nie przedłuża subskrypcji. */
  api.post("/profile/renewal", only("owner"), async (_req, res) => {
    const { orgId, orgName } = accountOf(res);
    const [org] = await db.query("update organizations set renewal_requested_at = now() where id = $1 and sub_to is not null returning id", [orgId ?? null]);
    if (!org) throw new HttpError(409, "Ta organizacja nie ma ustawionej subskrypcji");
    describe(res, orgName!);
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

  // --- Obsługa techniczna stacji ---

  api.put("/stations/:id/outlet", only("service"), async (req, res) => {
    await requireStation(res, req.params.id);
    const outlet = req.body?.outlet || null;
    if (outlet !== null && outlet !== "socket" && outlet !== "cable") throw new HttpError(400, "Wybierz gniazdo albo kabel");
    await db.query("update stations set outlet = $2 where id = $1", [req.params.id, outlet]);
    central.emit("change");
    res.json({ ok: true });
  });

  api.post("/stations/:id/reset", only("service"), async (req, res) => {
    await requireStation(res, req.params.id);
    res.json(await central.call(req.params.id, "Reset", { type: "Soft" }));
  });

  api.get("/stations/:id/config", only("service"), async (req, res) => {
    await requireStation(res, req.params.id);
    const { configurationKey } = await central.call(req.params.id, "GetConfiguration", {});
    const keys = (Array.isArray(configurationKey) ? configurationKey : []).map((k) => (k.key === "AuthorizationKey" ? { ...k, value: "***" } : k));
    res.json(keys);
  });

  api.post("/stations/:id/config", only("service"), async (req, res) => {
    await requireStation(res, req.params.id);
    const key = text(req.body?.key, "Klucz", 50);
    // Klucz logowania stacji zmienia tylko administrator, bo inny serwer mógłby go wymagać.
    if (/^AuthorizationKey$/i.test(key) && accountOf(res).role !== "admin") throw new HttpError(403, "Klucz AuthorizationKey zmienia tylko administrator");
    const value = String(req.body?.value ?? "").slice(0, 500);
    res.json(await central.call(req.params.id, "ChangeConfiguration", { key, value }));
  });

  api.get("/stations/:id/messages", only("service"), async (req, res) => {
    await requireStation(res, req.params.id);
    res.json((await stationMessages(res, req.params.id, 200)).reverse());
  });

  /** Komunikaty od najstarszego. Konto organizacji widzi tylko te z czasu, gdy stacja do niej należy. */
  const stationMessages = (res: Response, id: string, limit: number) =>
    db.query<any>(
      `select * from (select m.id, m.at, m.direction, m.kind, m.action, m.payload from messages m join stations s on s.id = m.station_id
       where m.station_id = $1 and ($2::boolean or m.at >= s.org_at) order by m.id desc limit $3) latest order by id`,
      [id, accountOf(res).role === "admin", limit],
    );

  api.get("/stations/:id/logs.txt", only("owner", "service"), async (req, res) => {
    const { id } = req.params;
    await requireStation(res, id);
    const timeZone = timeZoneOf(req);
    const [station] = await db.query<any>("select s.*, o.name as org_name from stations s left join organizations o on o.id = s.org_id where s.id = $1", [id]);
    const connectors = await db.query<any>("select * from connectors where station_id = $1 order by connector_id", [id]);
    const file = stationLog({ ...station, online: central.isOnline(id) }, connectors, await stationMessages(res, id, 5000), timeZone);
    audit(accountOf(res).login, req);
    res.attachment(`logi-${id.replace(/[^\w.-]/g, "_")}-${new Date().toLocaleDateString("sv-SE", { timeZone })}.txt`).send(file);
  });

  // ===== Od tego miejsca tylko administrator =====

  api.use(only());

  // --- Organizacje i konta ---

  async function optionalOrg(res: Response, value: unknown): Promise<{ id: number; name: string } | null> {
    if (value === undefined || value === null || value === "") return null;
    return requireOrg(res, String(value));
  }

  async function requireOrg(res: Response, rawId: string): Promise<{ id: number; name: string }> {
    const [org] = await db.query<{ id: number; name: string }>("select id, name from organizations where id = $1", [numericId(rawId)]);
    if (!org) throw new HttpError(404, "Nie ma takiej organizacji");
    describe(res, org.name);
    return org;
  }

  api.post("/organizations", async (req, res) => {
    const name = text(req.body?.name, "Nazwa", 80);
    const added = await db.query<{ id: number }>(
      `insert into organizations (name, invoice_name, nip, invoice_address, invoice_email, sub_from, sub_to) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict do nothing returning id`,
      [name, ...invoiceData(req.body), ...subscription(req.body)],
    );
    if (!added.length) throw new HttpError(409, "Organizacja o tej nazwie już istnieje");
    describe(res, name);
    central.emit("change");
    res.status(201).json({ id: added[0]!.id });
  });

  api.patch("/organizations/:id", async (req, res) => {
    const { id } = await requireOrg(res, req.params.id);
    const name = text(req.body?.name, "Nazwa", 80);
    if ((await db.query("select 1 from organizations where name = $1 and id <> $2", [name, id])).length) throw new HttpError(409, "Organizacja o tej nazwie już istnieje");
    const [subFrom, subTo] = subscription(req.body);
    // Zmiana daty końca załatwia prośbę o przedłużenie.
    await db.query(
      `update organizations set name = $2, invoice_name = $3, nip = $4, invoice_address = $5, invoice_email = $6, sub_from = $7,
         renewal_requested_at = case when sub_to is distinct from $8::date then null else renewal_requested_at end, sub_to = $8::date where id = $1`,
      [id, name, ...invoiceData(req.body), subFrom, subTo],
    );
    describe(res, name);
    central.emit("change");
    res.json({ ok: true });
  });

  /** Przedłuża o rok od końca obecnego okresu, a po jego upływie od dziś. */
  api.post("/organizations/:id/renew", async (req, res) => {
    const { id, name } = await requireOrg(res, req.params.id);
    const [org] = await db.query<{ sub_to: string }>(
      `update organizations set sub_from = coalesce(sub_from, current_date), sub_to = (greatest(coalesce(sub_to, current_date), current_date) + interval '1 year')::date, renewal_requested_at = null
       where id = $1 returning sub_to::text`,
      [id],
    );
    describe(res, `${name}, do ${org!.sub_to}`);
    central.emit("change");
    res.json(org);
  });

  api.delete("/organizations/:id", async (req, res) => {
    const { id } = await requireOrg(res, req.params.id);
    const used = await db.query(
      "select 1 from stations where org_id = $1 union all select 1 from cards where org_id = $1 union all select 1 from transactions where org_id = $1 limit 1",
      [id],
    );
    if (used.length) throw new HttpError(409, "Organizacja ma stacje, karty lub historię ładowań, więc nie można jej usunąć. Możesz usunąć jej konta.");
    await db.query("delete from organizations where id = $1", [id]);
    central.emit("change");
    res.json({ ok: true });
  });

  /** Ustawia dokładnie taki zestaw stacji organizacji, jaki zaznaczył administrator. */
  api.put("/organizations/:id/stations", async (req, res) => {
    const { id: orgId, name } = await requireOrg(res, req.params.id);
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
      await db.query("update stations set org_id = $2, org_at = now() where id = $1", [s.id, wanted.includes(s.id) ? orgId : null]);
      // Karty przyłożone wcześniej nie dotyczą nowej organizacji.
      await db.query("delete from unknown_cards where station_id = $1", [s.id]);
    }
    const names = (list: typeof stations) => list.map((s) => s.name).join(", ");
    const [given, taken] = [changed.filter((s) => wanted.includes(s.id)), changed.filter((s) => !wanted.includes(s.id))];
    describe(res, [name, given.length && `przydzielone: ${names(given)}`, taken.length && `zabrane: ${names(taken)}`].filter(Boolean).join(", "));
    central.emit("change");
    res.json({ ok: true });
  });

  api.post("/organizations/:id/users", async (req, res) => {
    const org = await requireOrg(res, req.params.id);
    const role = req.body?.role ?? "owner";
    if (!Object.hasOwn(ROLES, role)) throw new HttpError(400, "Wybierz rolę konta");
    const login = normalizeLogin(req.body?.login);
    if (!/^[a-z0-9._@+-]{3,100}$/.test(login) || login === ADMIN) throw new HttpError(400, "Login musi mieć od 3 do 100 znaków, bez spacji i polskich liter. Może to być adres e-mail.");
    const password = newPassword();
    const added = await db.query("insert into users (login, password_hash, org_id, role) values ($1, $2, $3, $4) on conflict do nothing returning id", [login, hashPassword(password), org.id, role]);
    if (!added.length) throw new HttpError(409, "Ten login jest już zajęty");
    describe(res, `${org.name}, ${login} (${ROLES[role as keyof typeof ROLES]})`);
    central.emit("change");
    res.status(201).json({ login, password });
  });

  api.post("/users/:id/password", async (req, res) => {
    const password = newPassword();
    const [user] = await db.query<{ login: string }>("update users set password_hash = $2 where id = $1 returning login", [numericId(req.params.id), hashPassword(password)]);
    if (!user) throw new HttpError(404, "Nie ma takiego konta");
    describe(res, user.login);
    res.json({ login: user.login, password });
  });

  api.delete("/users/:id", async (req, res) => {
    const [user] = await db.query<{ login: string }>("delete from users where id = $1 returning login", [numericId(req.params.id)]);
    if (user) describe(res, user.login);
    central.emit("change");
    res.json({ ok: true });
  });

  api.put("/cards/:id/organization", async (req, res) => {
    const card = await requireCard(res, req.params.id);
    const { id } = card;
    const org = await optionalOrg(res, req.body?.orgId);
    const orgId = org?.id ?? null;
    const [clash] = await db.query("select 1 from cards a join cards b on b.id_tag = a.id_tag and b.id <> a.id where a.id = $1 and b.org_id is not distinct from $2::int", [id, orgId]);
    if (clash) throw new HttpError(409, "Ta karta jest już w wybranej organizacji");
    await keepLabel(id);
    await db.query("update cards set org_id = $2, user_id = null where id = $1", [id, orgId]);
    await forgetUnknown(card.id_tag, orgId);
    await logCard(res, card, "przeniesiona do innej organizacji");
    await logCard(res, { ...card, org_id: orgId }, `przydzielona: ${org?.name ?? NO_ORG}`);
    central.emit("change");
    res.json({ ok: true });
  });

  // --- Stacje ---

  api.post("/stations", async (req, res) => {
    const id = stationId(req.body?.id);
    const name = optionalText(req.body?.name, 80) ?? id;
    const added = await db.query("insert into stations (id, name, address) values ($1, $2, $3) on conflict do nothing returning id", [id, name, optionalText(req.body?.address, 200) ?? null]);
    if (!added.length) throw new HttpError(409, "Stacja o tym ID już istnieje");
    describe(res, name === id ? id : `${name} (${id})`);
    central.unknownStations.delete(id);
    central.emit("change");
    res.status(201).json({ ok: true });
  });

  api.patch("/stations/:id", async (req, res) => {
    const { id } = req.params;
    await requireStation(res, id);
    if (req.body?.name !== undefined) await db.query("update stations set name = $2 where id = $1", [id, text(req.body.name, "Nazwa", 80)]);
    if (req.body?.address !== undefined) await db.query("update stations set address = $2 where id = $1", [id, optionalText(req.body.address, 200) ?? null]);
    const newId = req.body?.id === undefined ? id : stationId(req.body.id);
    describe(res, id);
    if (newId !== id) {
      if (options.simulators?.has(id)) throw new HttpError(409, "ID wirtualnej stacji nie można zmienić");
      if ((await db.query("select 1 from stations where id = $1", [newId])).length) throw new HttpError(409, "Stacja o tym ID już istnieje");
      const open = await db.query("select 1 from transactions where station_id = $1 and stopped_at is null", [id]);
      if (open.length && central.isOnline(id)) throw new HttpError(409, "Na tej stacji trwa ładowanie. Zakończ je, a potem zmień ID.");
      await db.query("update stations set id = $2 where id = $1", [id, newId]);
      // Połączenie działa jeszcze pod starym ID. Stacja wróci, gdy przedstawi się nowym.
      central.disconnect(id);
      central.unknownStations.delete(newId);
      describe(res, `ID ${id} → ${newId}`);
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

  // --- Dziennik działań ---

  api.get("/audit", async (_req, res) => {
    res.json(await db.query("select id, at, login, ip, method, path, detail from audit order by id desc limit 300"));
  });

  // --- Symulator (tylko gdy jest włączony) ---

  api.post("/simulator/:id/:connector/:action", async (req, res) => {
    const station = options.simulators?.get(req.params.id);
    const connector = Number(req.params.connector);
    if (!station?.connectors.some((c) => c.id === connector)) throw new HttpError(404, "Nie ma takiego złącza w symulatorze");
    const { action } = req.params;
    let result = "Accepted";
    if (action === "plug") await station.plug(connector);
    else if (action === "unplug") await station.unplug(connector);
    else if (action === "tap") result = await station.tap(normalizeTag(text(req.body?.idTag, "Numer karty", 20)), connector);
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
  return { from, to, timeZone: timeZoneOf(req) };
}

function timeZoneOf(req: Request): string {
  const timeZone = String(req.query.tz ?? "Europe/Warsaw");
  try {
    new Intl.DateTimeFormat("pl", { timeZone });
  } catch {
    throw new HttpError(400, "Nieznana strefa czasowa");
  }
  return timeZone;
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

/** Nazwa firmy, NIP, adres i e-mail do faktury. Puste pola są dozwolone. */
function invoiceData(body: any): (string | null)[] {
  const nip = optionalText(body?.nip, 30)?.replace(/[\s-]/g, "").toUpperCase() ?? null;
  if (nip !== null && !validNip(nip)) throw new HttpError(400, "NIP jest nieprawidłowy. Sprawdź, czy ma 10 cyfr i nie ma w nim pomyłki.");
  const email = optionalText(body?.invoiceEmail, 200) ?? null;
  if (email !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "Adres e-mail do faktur jest nieprawidłowy");
  return [optionalText(body?.invoiceName, 200) ?? null, nip, optionalText(body?.invoiceAddress, 300) ?? null, email];
}

/** Polski NIP z cyfrą kontrolną albo zagraniczny numer z kodem kraju. */
function validNip(nip: string): boolean {
  if (/^[A-Z]{2}[0-9A-Z]{2,13}$/.test(nip) && !nip.startsWith("PL")) return true;
  const digits = nip.replace(/^PL/, "");
  if (!/^\d{10}$/.test(digits)) return false;
  const sum = [6, 5, 7, 2, 3, 4, 5, 6, 7].reduce((total, weight, i) => total + weight * Number(digits[i]), 0);
  return sum % 11 === Number(digits[9]);
}

/** Obie daty albo żadna. */
function subscription(body: any): [string | null, string | null] {
  const [from, to] = [body?.subFrom, body?.subTo].map((value) => {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || new Date(`${value}T00:00Z`).toJSON()?.slice(0, 10) !== value) throw new HttpError(400, "Nieprawidłowa data subskrypcji");
    return value;
  }) as [string | null, string | null];
  if ((from === null) !== (to === null)) throw new HttpError(400, "Wpisz obie daty subskrypcji albo zostaw oba pola puste");
  if (from !== null && to !== null && from > to) throw new HttpError(400, "Koniec subskrypcji nie może być przed jej początkiem");
  return [from, to];
}

function stationId(value: unknown): string {
  const id = text(value, "ID stacji", 64);
  if (!isStationId(id)) throw new HttpError(400, "ID stacji może zawierać litery, cyfry i znaki . _ : -");
  return id;
}
