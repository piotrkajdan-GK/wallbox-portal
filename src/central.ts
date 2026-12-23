import { randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { WebSocketServer, type WebSocket } from "ws";
import { OcppConnection, OcppError, type Direction, type Kind, type Payload } from "./connection.ts";
import type { Db } from "./db.ts";
import { parseTime, readMeter } from "./meter.ts";

export const OCPP_PATH = "/ocpp/";
const HEARTBEAT_S = 300;
const PORTAL_TAG_VALID_MS = 10 * 60_000;
const MESSAGES_KEPT = 2000;
const MAX_UNKNOWN_STATIONS = 20;
const LIMIT_PROFILE_ID = 1;
/** Wartość false zostawia kabel w gnieździe po odłączeniu go od auta. */
const CABLE_KEY = "UnlockConnectorOnEVSideDisconnect";
const DAY_MS = 86_400_000;

/** Ustawienia wysyłane do stacji po starcie. Stacja może je zgubić po restarcie, więc sprawdzamy je za każdym razem. */
export const DESIRED_CONFIG: Record<string, string> = {
  MeterValuesSampledData: "Energy.Active.Import.Register,Power.Active.Import,Current.Import,Voltage",
  MeterValueSampleInterval: "30",
  HeartbeatInterval: String(HEARTBEAT_S),
  // O każdej karcie decyduje serwer, dzięki czemu blokada karty działa od razu.
  LocalPreAuthorize: "false",
  AuthorizationCacheEnabled: "false",
  StopTransactionOnInvalidId: "true",
};

export type AuthStatus = "Accepted" | "Blocked" | "Invalid";
/** Zamyka sesję, której końca nie znamy, na ostatnim odczycie licznika. */
const LOST = "stopped_at = coalesce(meter_at, started_at), meter_stop = coalesce(meter_last, meter_start), stop_reason = 'Lost', power_w = null";
type Source = "portal" | "rfid" | "unknown";

interface Session {
  connection: OcppConnection;
  connectedAt: Date;
  alive: boolean;
  booted: boolean;
}

export interface CentralOptions {
  callTimeoutMs?: number;
  /** Po tylu ms bez BootNotification prosimy o nią stację. */
  bootWaitMs?: number;
  /** Po tylu ms zatrzymujemy sesję, której stacja nie przerwała mimo odmowy autoryzacji. */
  invalidStopMs?: number;
}

export function normalizeTag(value: unknown): string {
  return String(value ?? "").trim().toUpperCase();
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${scryptSync(password, salt, 32).toString("hex")}`;
}

const scryptAsync = promisify<string, Buffer, number, Buffer>(scrypt);

/** Liczy w tle, żeby seria prób logowania nie zatrzymała obsługi stacji. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt = "", hash = ""] = stored.split(":");
  return timingSafeEqual(await scryptAsync(password, Buffer.from(salt, "hex"), 32), Buffer.from(hash, "hex"));
}

/** 40 znaków szesnastkowych mieści się w limicie OCPP i w zakresie 32-40 znaków, który podaje Teltonika. */
export function newStationPassword(): string {
  return randomBytes(20).toString("hex").toUpperCase();
}

/** Sprawdza nagłówek Basic. Część stacji wysyła klucz jako tekst, a część jako bajty zapisane w nim szesnastkowo. */
async function validStationAuth(header: string | undefined, id: string, stored: string): Promise<boolean> {
  const [scheme, encoded = ""] = (header ?? "").split(" ");
  const decoded = Buffer.from(encoded, "base64");
  const separator = Buffer.from(`${id}:`);
  if (scheme?.toLowerCase() !== "basic" || !decoded.subarray(0, separator.length).equals(separator)) return false;
  const key = decoded.subarray(separator.length);
  return (await verifyPassword(key.toString(), stored)) || (key.length === 20 && (await verifyPassword(key.toString("hex").toUpperCase(), stored)));
}

/** Klucza stacji nie zapisujemy w dzienniku. */
function redact(payload: any): unknown {
  if (payload?.key === "AuthorizationKey") return { ...payload, value: "***" };
  if (Array.isArray(payload?.configurationKey)) {
    return { ...payload, configurationKey: payload.configurationKey.map((k: any) => (k?.key === "AuthorizationKey" ? { ...k, value: "***" } : k)) };
  }
  return payload;
}

/** Porównuje ustawienia bez względu na zapis logiczny (1/true) i kolejność listy. */
function sameSetting(a: string, b: string): boolean {
  const norm = (v: string) =>
    v.split(",").map((x) => x.trim().toLowerCase()).map((x) => (x === "true" ? "1" : x === "false" ? "0" : x)).sort().join(",");
  return norm(a) === norm(b);
}

/** Część stacji zapisuje wartości logiczne jako 0/1, więc odpowiadamy w tym samym formacie. */
function inFormatOf(current: string, desired: string): string {
  const numeric = /^[01]$/.test(current) && /^(true|false)$/.test(desired);
  return numeric ? (desired === "true" ? "1" : "0") : desired;
}

/** Serwer centralny OCPP 1.6J. Emituje "change", gdy zmienia się coś widocznego w portalu. */
export class CentralSystem extends EventEmitter {
  readonly unknownStations = new Map<string, Date>();
  private db: Db;
  private options: Required<CentralOptions>;
  private sessions = new Map<string, Session>();
  private wss: WebSocketServer;
  private logQueue: Promise<unknown> = Promise.resolve();
  private logCount = 0;
  private closing = false;
  private pingTimer: NodeJS.Timeout;
  private timers = new Set<NodeJS.Timeout>();

  constructor(db: Db, options: CentralOptions = {}) {
    super();
    this.db = db;
    this.options = { callTimeoutMs: 30_000, bootWaitMs: 10_000, invalidStopMs: 10_000, ...options };
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 256 * 1024,
      handleProtocols: (offered) => (offered.has("ocpp1.6") ? "ocpp1.6" : false),
    });
    this.pingTimer = setInterval(() => this.pingAll(), 45_000);
  }

  isOnline(stationId: string): boolean {
    return this.sessions.has(stationId);
  }

  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.pingTimer);
    for (const t of this.timers) clearTimeout(t);
    for (const s of this.sessions.values()) s.connection.ws.close(1012, "Restart serwera");
    this.sessions.clear();
    this.wss.close();
    await this.logQueue;
  }

  // --- Połączenia ---

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on("error", () => socket.destroy());
    const reject = (status: string, header = "") => {
      socket.end(`HTTP/1.1 ${status}\r\n${header}Connection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    const id = stationIdFromUrl(req.url ?? "");
    if (!id) return reject("404 Not Found");

    const [station] = await this.db.query<{ password_hash: string | null; password_confirmed: boolean }>("select password_hash, password_confirmed from stations where id = $1", [id]);
    if (!station) {
      if (this.unknownStations.size < MAX_UNKNOWN_STATIONS || this.unknownStations.has(id)) {
        this.unknownStations.set(id, new Date());
        this.emit("change");
      }
      return reject("404 Not Found");
    }
    if (station.password_hash) {
      const ok = await validStationAuth(req.headers.authorization, id, station.password_hash);
      if (ok && !station.password_confirmed) {
        await this.db.query("update stations set password_confirmed = true where id = $1 and password_hash = $2", [id, station.password_hash]);
      }
      if (!ok && station.password_confirmed) {
        console.warn(`Stacja ${id}: błędne hasło`);
        return reject("401 Unauthorized", 'WWW-Authenticate: Basic realm="ocpp"\r\n');
      }
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(id, ws));
  }

  private accept(id: string, ws: WebSocket): void {
    this.sessions.get(id)?.connection.ws.terminate();
    const session: Session = {
      connectedAt: new Date(),
      alive: true,
      booted: false,
      connection: new OcppConnection(
        ws,
        {
          onCall: (action, payload) => this.onCall(id, session, action, payload),
          onMessage: (direction, kind, action, payload) => this.log(id, direction, kind, action, payload),
        },
        this.options.callTimeoutMs,
      ),
    };
    this.sessions.set(id, session);
    console.log(`Stacja ${id}: połączona`);
    ws.on("pong", () => (session.alive = true));
    ws.on("message", () => (session.alive = true));
    ws.on("error", (err) => console.warn(`Stacja ${id}: ${err.message}`));
    ws.on("close", (code) => {
      console.log(`Stacja ${id}: rozłączona (${code})`);
      if (this.sessions.get(id) === session) this.sessions.delete(id);
      this.touch(id);
    });
    // Po zerwaniu samego połączenia stacja nie musi wysyłać BootNotification ani statusu, więc o nie prosimy.
    this.later(this.options.bootWaitMs, async () => {
      if (session.booted || this.sessions.get(id) !== session) return;
      await session.connection.call("TriggerMessage", { requestedMessage: "BootNotification" }).catch(() => {});
      await session.connection.call("TriggerMessage", { requestedMessage: "StatusNotification" }).catch(() => {});
    });
    this.touch(id);
  }

  private pingAll(): void {
    for (const session of this.sessions.values()) {
      if (!session.alive) {
        session.connection.ws.terminate();
        continue;
      }
      session.alive = false;
      session.connection.ws.ping();
    }
  }

  private later(ms: number, task: () => Promise<unknown>): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      task().catch((err) => console.error("Błąd zadania w tle:", err.message));
    }, ms);
    this.timers.add(timer);
  }

  private touch(id: string): void {
    if (this.closing) return;
    this.db.query("update stations set last_seen_at = now() where id = $1", [id]).then(
      () => this.emit("change"),
      (err) => console.error("Błąd bazy:", err.message),
    );
  }

  private log(id: string, direction: Direction, kind: Kind, action: string | undefined, payload: unknown): void {
    if (this.closing) return;
    const text = JSON.stringify(redact(payload) ?? null);
    const prune = ++this.logCount % 200 === 0;
    this.logQueue = this.logQueue
      .then(() =>
        this.db.query("insert into messages (station_id, direction, kind, action, payload) values ($1, $2, $3, $4, $5)", [id, direction, kind, action ?? null, text]),
      )
      .then(() =>
        prune
          ? this.db.query(
              "delete from messages where station_id = $1 and id < (select min(id) from (select id from messages where station_id = $1 order by id desc limit $2) kept)",
              [id, MESSAGES_KEPT],
            )
          : undefined,
      )
      .catch((err) => console.error("Błąd zapisu dziennika:", err.message));
  }

  // --- Komunikaty od stacji ---

  private async onCall(id: string, session: Session, action: string, p: Payload): Promise<Payload> {
    const response = await this.dispatch(id, session, action, p);
    this.touch(id);
    return response;
  }

  private async dispatch(id: string, session: Session, action: string, p: Payload): Promise<Payload> {
    switch (action) {
      case "BootNotification":
        return this.onBoot(id, session, p);
      case "Heartbeat":
        return { currentTime: new Date().toISOString() };
      case "StatusNotification":
        return this.onStatus(id, p);
      case "Authorize":
        return { idTagInfo: { status: (await this.authorize(id, p.idTag, new Date())).status } };
      case "StartTransaction":
        return this.onStart(id, p);
      case "MeterValues":
        return this.onMeterValues(id, p);
      case "StopTransaction":
        return this.onStop(id, p);
      case "DataTransfer":
        return { status: "UnknownVendorId" };
      case "SignCertificate":
        return { status: "Rejected" };
      case "DiagnosticsStatusNotification":
      case "FirmwareStatusNotification":
      case "LogStatusNotification":
      case "SecurityEventNotification":
      case "SignedFirmwareStatusNotification":
        return {};
      default:
        throw new OcppError("NotImplemented", `${action} is not supported`);
    }
  }

  private async onBoot(id: string, session: Session, p: Payload): Promise<Payload> {
    await this.db.query(
      "update stations set vendor = $2, model = $3, firmware = $4, serial = $5, booted_at = now() where id = $1",
      [id, p.chargePointVendor ?? null, p.chargePointModel ?? null, p.firmwareVersion ?? null, p.chargePointSerialNumber ?? p.chargeBoxSerialNumber ?? null],
    );
    session.booted = true;
    // Chwila przerwy, żeby odpowiedź na BootNotification dotarła przed naszymi wywołaniami.
    this.later(500, async () => {
      await this.configure(session).catch((err) => console.warn(`Stacja ${id}: ustawienia: ${err.message}`));
      await this.sendLimit(id);
      await this.sendConnectorLimits(id);
      await this.sendCableLock(id);
    });
    return { status: "Accepted", currentTime: new Date().toISOString(), interval: HEARTBEAT_S };
  }

  private async configure(session: Session): Promise<void> {
    const current = await session.connection.call("GetConfiguration", { key: Object.keys(DESIRED_CONFIG) });
    for (const item of Array.isArray(current.configurationKey) ? current.configurationKey : []) {
      const desired = DESIRED_CONFIG[item?.key];
      const value = String(item?.value ?? "");
      if (desired === undefined || item.readonly === true || sameSetting(value, desired)) continue;
      await session.connection.call("ChangeConfiguration", { key: item.key, value: inFormatOf(value, desired) });
    }
  }

  /**
   * Wysyła limit prądu zapisany w bazie albo go usuwa. Stacja może zgubić limit po restarcie, więc wołamy to po każdym jej starcie.
   * Złącze 0 oznacza całą stację, czyli sumę wszystkich złączy.
   *
   * TeltoCharge stosuje limit tylko z ChargePointMaxProfile na najwyższym poziomie stosu. Inne profile przyjmuje, ale ignoruje:
   * https://community.teltonika.lt/t/teltocharge-evc16150-fw-v1-16-4-ocpp-txdefaultprofile-txprofile-accepted-but-not-applied/22369
   */
  async sendLimit(stationId: string, connectorId = 0): Promise<void> {
    const [table, where] = connectorId === 0 ? ["stations", "id = $1 and $2::int = 0"] : ["connectors", "station_id = $1 and connector_id = $2::int"];
    const [saved] = await this.db.query<{ limit_a: number | null; limit_state: string | null }>(`select limit_a, limit_state from ${table} where ${where}`, [stationId, connectorId]);
    if (!saved || (saved.limit_a === null && saved.limit_state === null) || !this.isOnline(stationId)) return;
    const limit = saved.limit_a;
    let accepted: boolean;
    try {
      if (limit === null) {
        // "Unknown" znaczy, że stacja nie ma już tego profilu, czyli limit i tak nie działa.
        const { status } = await this.call(stationId, "ClearChargingProfile", { id: LIMIT_PROFILE_ID + connectorId });
        accepted = status === "Accepted" || status === "Unknown";
      } else {
        accepted = await this.setLimitProfile(stationId, connectorId, limit);
      }
    } catch (err) {
      // Rozłączenie lub brak odpowiedzi: limit czeka na kolejne połączenie. Błąd zwrócony przez stację to odmowa.
      if (err instanceof OcppError && (err.code === "Disconnected" || err.code === "Timeout")) return;
      accepted = false;
    }
    // Warunek na limit_a chroni przed nadpisaniem stanu, gdy operator zdążył wpisać inną wartość.
    await this.db.query(
      `update ${table} set limit_state = $4, limit_at = now() where ${where} and limit_a is not distinct from $3::int`,
      [stationId, connectorId, limit, accepted ? (limit === null ? null : "applied") : "rejected"],
    );
    this.emit("change");
  }

  private async sendConnectorLimits(stationId: string): Promise<void> {
    const limited = await this.db.query<{ connector_id: number }>(
      "select connector_id from connectors where station_id = $1 and connector_id > 0 and limit_state is not null order by connector_id",
      [stationId],
    );
    for (const { connector_id } of limited) await this.sendLimit(stationId, connector_id);
  }

  /** Uzgadnia ze stacją stałą blokadę kabla zapisaną w bazie. */
  async sendCableLock(stationId: string): Promise<void> {
    const [station] = await this.db.query<{ cable_lock: boolean | null }>("select cable_lock from stations where id = $1", [stationId]);
    if (!station || station.cable_lock === null || !this.isOnline(stationId)) return;
    let state: "applied" | "reboot" | "rejected";
    try {
      const { configurationKey } = await this.call(stationId, "GetConfiguration", { key: [CABLE_KEY] });
      const item = (Array.isArray(configurationKey) ? configurationKey : []).find((k) => k?.key === CABLE_KEY);
      const desired = String(!station.cable_lock);
      if (!item) state = "rejected";
      else if (sameSetting(String(item.value ?? ""), desired)) state = "applied";
      else {
        const { status } = await this.call(stationId, "ChangeConfiguration", { key: CABLE_KEY, value: inFormatOf(String(item.value ?? ""), desired) });
        state = status === "Accepted" ? "applied" : status === "RebootRequired" ? "reboot" : "rejected";
      }
    } catch (err) {
      if (err instanceof OcppError && (err.code === "Disconnected" || err.code === "Timeout")) return;
      state = "rejected";
    }
    await this.db.query("update stations set cable_lock_state = $3 where id = $1 and cable_lock = $2", [stationId, station.cable_lock, state]);
    this.emit("change");
  }

  /** Według OCPP limit całej stacji to ChargePointMaxProfile na złączu 0, a limit jednego złącza to TxDefaultProfile na tym złączu. */
  private async setLimitProfile(stationId: string, connectorId: number, limit: number): Promise<boolean> {
    const { configurationKey } = await this.call(stationId, "GetConfiguration", { key: ["ChargeProfileMaxStackLevel"] });
    const stackLevel = Number.parseInt(configurationKey?.[0]?.value, 10) || 0;
    const send = async (kind: Payload, schedule: Payload) => {
      const { status } = await this.call(stationId, "SetChargingProfile", {
        connectorId,
        csChargingProfiles: {
          chargingProfileId: LIMIT_PROFILE_ID + connectorId,
          stackLevel,
          chargingProfilePurpose: connectorId === 0 ? "ChargePointMaxProfile" : "TxDefaultProfile",
          ...kind,
          chargingSchedule: { ...schedule, chargingRateUnit: "A", chargingSchedulePeriod: [{ startPeriod: 0, limit }] },
        },
      });
      return status === "Accepted";
    };
    // Początek dobę wstecz, żeby limit działał od razu także na stacji z przestawionym zegarem.
    const startSchedule = new Date(Date.now() - DAY_MS).toISOString();
    return (await send({ chargingProfileKind: "Absolute" }, { startSchedule })) || (await send({ chargingProfileKind: "Relative" }, {}));
  }

  private async onStatus(id: string, p: Payload): Promise<Payload> {
    if (!Number.isInteger(p.connectorId) || typeof p.status !== "string") {
      throw new OcppError("FormationViolation", "connectorId and status are required");
    }
    await this.db.query(
      `insert into connectors (station_id, connector_id, status, error_code, info, updated_at) values ($1, $2, $3, $4, $5, now())
       on conflict (station_id, connector_id) do update set status = $3, error_code = $4, info = $5, updated_at = now()`,
      [id, p.connectorId, p.status, p.errorCode === "NoError" ? null : (p.errorCode ?? null), p.info ?? null],
    );
    // Na wolnym złączu nic się nie ładuje. Jeśli StopTransaction dotrze później, onStop poprawi dane sesji.
    if (p.status === "Available") {
      await this.db.query(`update transactions set ${LOST} where station_id = $1 and connector_id = $2 and stopped_at is null`, [id, p.connectorId]);
    }
    return {};
  }

  /** Jedyne miejsce, w którym zapada decyzja, czy dany identyfikator może ładować. */
  private async authorize(stationId: string, rawTag: unknown, at: Date): Promise<{ tag: string; status: AuthStatus; source: Source; userId?: number | null }> {
    const tag = normalizeTag(rawTag);
    const [portal] = await this.db.query<{ station_id: string; created_at: Date; user_id: number | null }>("select station_id, created_at, user_id from portal_tags where id_tag = $1", [tag]);
    if (portal) {
      // Zegar stacji bywa przestawiony, a sesja może dotrzeć z opóźnieniem, więc wystarczy, że zgadza się jeden z czasów.
      const issued = new Date(portal.created_at).getTime();
      const fresh = [Date.now(), at.getTime()].some((t) => Math.abs(t - issued) <= PORTAL_TAG_VALID_MS);
      const valid = portal.station_id === stationId && fresh;
      return { tag, status: valid ? "Accepted" : "Invalid", source: "portal", userId: portal.user_id };
    }
    const card = await this.findCard(stationId, tag);
    if (card) return { tag, status: card.blocked ? "Blocked" : "Accepted", source: "rfid", userId: card.user_id };
    if (tag && tag.length <= 20) {
      await this.db.query(
        "insert into unknown_cards (id_tag, station_id) values ($1, $2) on conflict (station_id, id_tag) do update set seen_at = now()",
        [tag, stationId],
      );
    }
    return { tag, status: "Invalid", source: "unknown" };
  }

  /** Karta działa tylko na stacjach swojej organizacji, a karta bez organizacji tylko na stacjach bez organizacji. */
  private async findCard(stationId: string, tag: string): Promise<{ blocked: boolean; user_id: number | null } | undefined> {
    const [card] = await this.db.query<{ blocked: boolean; user_id: number | null }>(
      "select c.blocked, c.user_id from cards c join stations s on s.org_id is not distinct from c.org_id where s.id = $1 and c.id_tag = $2",
      [stationId, tag],
    );
    return card;
  }

  private async onStart(id: string, p: Payload): Promise<Payload> {
    if (!Number.isInteger(p.connectorId) || typeof p.idTag !== "string" || !Number.isFinite(p.meterStart)) {
      throw new OcppError("FormationViolation", "connectorId, idTag and meterStart are required");
    }
    const startedAt = parseTime(p.timestamp);
    const meterStart = Math.round(p.meterStart);
    const { tag, status, source, userId } = await this.authorize(id, p.idTag, startedAt);

    // Stacja ponawia StartTransaction, gdy nie dostanie odpowiedzi. Ta sama sesja musi dostać ten sam numer.
    const key = [id, p.connectorId, tag, startedAt.toISOString(), meterStart];
    const [created] = await this.db.query<{ id: number }>(
      `insert into transactions (station_id, connector_id, id_tag, started_at, meter_start, source, auth_status, user_id, org_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, (select org_id from stations where id = $1)) on conflict do nothing returning id`,
      [...key, source, status, userId ?? null],
    );
    if (!created) {
      const [existing] = await this.db.query<{ id: number; auth_status: AuthStatus }>(
        "select id, auth_status from transactions where station_id = $1 and connector_id = $2 and id_tag = $3 and started_at = $4 and meter_start = $5",
        key,
      );
      return { transactionId: existing!.id, idTagInfo: { status: existing!.auth_status } };
    }
    // Na złączu trwa najwyżej jedna sesja. Jeśli wcześniejsza nie ma końca, jego komunikat przepadł.
    await this.db.query(
      `update transactions set ${LOST}
       where station_id = $1 and connector_id = $2 and stopped_at is null and id <> $4 and started_at <= $3`,
      [id, p.connectorId, startedAt.toISOString(), created.id],
    );
    if (status !== "Accepted") this.later(this.options.invalidStopMs, () => this.stopIfOpen(id, created.id));
    return { transactionId: created.id, idTagInfo: { status } };
  }

  private async stopIfOpen(stationId: string, transactionId: number): Promise<void> {
    const open = await this.db.query("select 1 from transactions where id = $1 and stopped_at is null", [transactionId]);
    if (open.length) await this.call(stationId, "RemoteStopTransaction", { transactionId });
  }

  private async onMeterValues(id: string, p: Payload): Promise<Payload> {
    await this.saveReading(id, p.transactionId, p.connectorId, p.meterValue);
    return {};
  }

  private async saveReading(id: string, transactionId: unknown, connectorId: unknown, meterValue: unknown): Promise<void> {
    const r = readMeter(meterValue);
    if (!r) return;
    await this.db.query(
      `update transactions set
         meter_last = coalesce($4, meter_last), power_w = coalesce($5, power_w),
         current_a = coalesce($6, current_a), voltage_v = coalesce($7, voltage_v), meter_at = $8
       where station_id = $1 and stopped_at is null and (id = $2 or ($2::int is null and connector_id = $3))`,
      [
        id,
        Number.isInteger(transactionId) ? transactionId : null,
        Number.isInteger(connectorId) ? connectorId : null,
        r.energyWh === undefined ? null : Math.round(r.energyWh),
        r.powerW ?? null,
        r.currentA ?? null,
        r.voltageV ?? null,
        r.at.toISOString(),
      ],
    );
  }

  private async onStop(id: string, p: Payload): Promise<Payload> {
    if (!Number.isInteger(p.transactionId) || !Number.isFinite(p.meterStop)) {
      throw new OcppError("FormationViolation", "transactionId and meterStop are required");
    }
    // Sesję uznaną wcześniej za utraconą poprawiamy, gdy stacja jednak dośle jej prawdziwy koniec.
    const updated = await this.db.query(
      `update transactions set stopped_at = $3, meter_stop = $4, stop_reason = $5, power_w = null
       where id = $1 and station_id = $2 and (stopped_at is null or stop_reason = 'Lost') returning id`,
      [p.transactionId, id, parseTime(p.timestamp).toISOString(), Math.round(p.meterStop), p.reason ?? "Local"],
    );
    if (!updated.length) console.warn(`Stacja ${id}: koniec nieznanej lub już zamkniętej sesji ${p.transactionId}`);
    // Koniec sesji przyjmujemy zawsze. Inaczej stacja ponawiałaby go bez końca.
    return p.idTag ? { idTagInfo: { status: await this.authorizeForStop(id, p.idTag) } } : {};
  }

  private async authorizeForStop(stationId: string, rawTag: unknown): Promise<AuthStatus> {
    const card = await this.findCard(stationId, normalizeTag(rawTag));
    if (card) return card.blocked ? "Blocked" : "Accepted";
    const [portal] = await this.db.query("select 1 from portal_tags where id_tag = $1", [normalizeTag(rawTag)]);
    return portal ? "Accepted" : "Invalid";
  }

  // --- Polecenia z portalu ---

  call(stationId: string, action: string, payload: Payload): Promise<Payload> {
    const session = this.sessions.get(stationId);
    if (!session) return Promise.reject(new OcppError("Disconnected", "Stacja nie jest połączona"));
    return session.connection.call(action, payload);
  }

  /** Autoryzuje ładowanie z portalu. Każda autoryzacja dostaje jednorazowy identyfikator ważny 10 minut. */
  async remoteStart(stationId: string, connectorId: number, userId?: number): Promise<string> {
    const tag = `PORTAL${randomBytes(7).toString("hex").toUpperCase()}`; // 20 znaków, limit OCPP
    await this.db.query("insert into portal_tags (id_tag, station_id, connector_id, user_id) values ($1, $2, $3, $4)", [tag, stationId, connectorId, userId ?? null]);
    const { status } = await this.call(stationId, "RemoteStartTransaction", { connectorId, idTag: tag });
    if (status !== "Accepted") await this.db.query("delete from portal_tags where id_tag = $1", [tag]);
    return String(status);
  }

  async remoteStop(stationId: string, transactionId: number): Promise<string> {
    return String((await this.call(stationId, "RemoteStopTransaction", { transactionId })).status);
  }

  /**
   * Nadaje stacji nowe hasło i próbuje je do niej wysłać. Do czasu, aż stacja się nim przedstawi, wpuszczamy ją po staremu,
   * bo nie każda stacja zaczyna używać hasła od razu i nie wolno jej odciąć od serwera.
   */
  async secure(stationId: string): Promise<{ password: string; sent: string | null }> {
    const password = newStationPassword();
    await this.db.query("update stations set password_hash = $2, password_confirmed = false where id = $1", [stationId, hashPassword(password)]);
    this.emit("change");
    if (!this.isOnline(stationId)) return { password, sent: null };
    try {
      const { status } = await this.call(stationId, "ChangeConfiguration", { key: "AuthorizationKey", value: password });
      return { password, sent: String(status) };
    } catch (err) {
      if (err instanceof OcppError) return { password, sent: "Rejected" };
      throw err;
    }
  }

  disconnect(stationId: string): void {
    this.sessions.get(stationId)?.connection.ws.close(1000);
  }
}

export function stationIdFromUrl(url: string): string | undefined {
  const path = url.split("?")[0]!.replace(/\/{2,}/g, "/");
  if (!path.startsWith(OCPP_PATH)) return undefined;
  try {
    const id = decodeURIComponent(path.slice(OCPP_PATH.length)).replace(/\/$/, "");
    return isStationId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

export function isStationId(id: string): boolean {
  return /^[\w.:-]{1,64}$/.test(id);
}
