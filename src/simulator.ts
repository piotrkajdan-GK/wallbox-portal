import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { OcppConnection, type Payload } from "./connection.ts";

export interface SimulatorOptions {
  /** Adres serwera OCPP zakończony „/”, tak jak w prawdziwej stacji. */
  url: string;
  id: string;
  password?: string;
  powerW?: number;
  /** Ile razy szybciej płynie energia. Ułatwia pokaz. */
  speed?: number;
  meterIntervalMs?: number;
  reconnectMs?: number;
  model?: string;
  /** Liczba złączy: 1 albo 2 w stacji podwójnej. */
  connectors?: number;
}

interface Connector {
  id: number;
  status: string;
  meterWh: number;
  transaction: { id: number; tag: string } | undefined;
  /** Limit złącza z TxDefaultProfile w amperach na fazę. */
  limitA: number | undefined;
  /** Czy rygiel trzyma kabel w gnieździe. */
  cableLocked: boolean;
  plugged: boolean;
  authorizedTag: string | undefined;
  lastTick: number;
  meterTimer: NodeJS.Timeout | undefined;
}

/**
 * Symuluje stację OCPP 1.6J, wzorowaną na opisie TeltoCharge z wiki producenta.
 *
 * Z dwoma złączami gra stację podwójną, która stosuje limit złącza i dzieli limit stacji po równo między ładujące auta.
 * To zachowanie według standardu OCPP. Nie sprawdziliśmy, czy prawdziwa stacja podwójna działa tak samo.
 */
export class SimulatedStation extends EventEmitter {
  readonly connectors: Connector[];
  readonly config = new Map<string, string>([
    ["AuthorizeRemoteTxRequests", "1"],
    ["AuthorizationCacheEnabled", "1"],
    ["LocalPreAuthorize", "1"],
    ["LocalAuthorizeOffline", "0"],
    ["StopTransactionOnInvalidId", "0"],
    ["HeartbeatInterval", "3600"],
    ["MeterValueSampleInterval", "3600"],
    ["MeterValuesSampledData", "Energy.Active.Import.Register"],
    ["NumberOfConnectors", "1"],
    ["ChargeProfileMaxStackLevel", "5"],
    ["UnlockConnectorOnEVSideDisconnect", "1"],
  ]);
  private options: Required<Omit<SimulatorOptions, "password">> & { password?: string };
  private connection: OcppConnection | undefined;
  /** Limit całej stacji z ChargePointMaxProfile w amperach na fazę. */
  limitA: number | undefined;
  /** Numery przyjętych profili, żeby dało się je usunąć: 0 to cała stacja, dalej numer złącza. */
  private profiles = new Map<number, number>();
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | undefined;

  constructor(options: SimulatorOptions) {
    super();
    this.options = { powerW: 11_000, speed: 1, meterIntervalMs: 0, reconnectMs: 5000, model: "TeltoCharge (symulacja)", connectors: 1, ...options };
    this.config.set("NumberOfConnectors", String(this.options.connectors));
    this.connectors = Array.from({ length: this.options.connectors }, (_, i) => ({
      id: i + 1, status: "Available", meterWh: 125_000, transaction: undefined, limitA: undefined, cableLocked: false,
      plugged: false, authorizedTag: undefined, lastTick: Date.now(), meterTimer: undefined,
    }));
  }

  connector(id = 1): Connector {
    const found = this.connectors[id - 1];
    if (!found) throw new Error(`Symulator nie ma złącza ${id}`);
    return found;
  }

  // Skróty do pierwszego złącza, wygodne przy zwykłej stacji.
  get status(): string {
    return this.connector().status;
  }
  get cableLocked(): boolean {
    return this.connector().cableLocked;
  }

  private powerW(c: Connector): number {
    const charging = this.connectors.filter((other) => other.transaction).length || 1;
    const amps = Math.min(c.limitA ?? Infinity, (this.limitA ?? Infinity) / charging);
    return Math.min(this.options.powerW, amps * 3 * 230);
  }

  connect(): void {
    const { url, id, password } = this.options;
    const ws = new WebSocket(url + encodeURIComponent(id), "ocpp1.6", password ? { auth: `${id}:${password}` } : {});
    ws.on("open", async () => {
      this.connection = new OcppConnection(ws, { onCall: (a, p) => this.onCall(a, p), onMessage: (...m) => this.emit("message", ...m) });
      this.emit("open");
      try {
        await this.send("BootNotification", { chargePointVendor: "Symulator", chargePointModel: this.options.model, firmwareVersion: "sim-1.0", chargePointSerialNumber: id });
        // Stacja podwójna zgłasza też złącze 0, czyli siebie jako całość.
        if (this.connectors.length > 1) await this.send("StatusNotification", { connectorId: 0, status: "Available", errorCode: "NoError" });
        for (const c of this.connectors) await this.notify(c, c.status);
      } catch {
        // Zerwane połączenie obsługuje zdarzenie "close".
      }
    });
    ws.on("unexpected-response", (_req, res) => {
      this.emit("refused", res.statusCode);
      ws.terminate();
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      this.connection = undefined;
      if (!this.closed) this.reconnectTimer = setTimeout(() => this.connect(), this.options.reconnectMs);
    });
  }

  close(): void {
    this.closed = true;
    for (const c of this.connectors) clearInterval(c.meterTimer);
    clearTimeout(this.reconnectTimer);
    this.connection?.ws.terminate();
  }

  dropConnection(): void {
    this.connection?.ws.terminate();
  }

  send(action: string, payload: Payload): Promise<Payload> {
    return this.connection ? this.connection.call(action, payload) : Promise.reject(new Error("Symulator nie jest połączony"));
  }

  // --- Działania kierowcy ---

  async plug(connectorId = 1): Promise<void> {
    const c = this.connector(connectorId);
    if (c.plugged) return;
    c.plugged = true;
    if (c.authorizedTag) await this.begin(c, c.authorizedTag);
    else await this.notify(c, "Preparing");
  }

  async unplug(connectorId = 1): Promise<void> {
    const c = this.connector(connectorId);
    if (!c.plugged) return;
    c.plugged = false;
    if (c.transaction) await this.end(c, "EVDisconnected");
    if (this.flag("UnlockConnectorOnEVSideDisconnect")) c.cableLocked = false;
    await this.notify(c, "Available");
  }

  /** Przyłożenie karty: zaczyna ładowanie, a ta sama karta przyłożona ponownie je kończy. Zwraca decyzję serwera. */
  async tap(tag: string, connectorId = 1): Promise<string> {
    const c = this.connector(connectorId);
    if (c.transaction) {
      if (c.transaction.tag !== tag) return "Ignored";
      await this.end(c, "Local", tag);
      return "Stopped";
    }
    const { idTagInfo } = await this.send("Authorize", { idTag: tag });
    if (idTagInfo.status === "Accepted") await this.grant(c, tag);
    return idTagInfo.status;
  }

  private async grant(c: Connector, tag: string): Promise<void> {
    c.authorizedTag = tag;
    if (c.plugged) await this.begin(c, tag);
    else await this.notify(c, "Preparing");
  }

  private async begin(c: Connector, tag: string): Promise<void> {
    c.authorizedTag = undefined;
    const reply = await this.send("StartTransaction", { connectorId: c.id, idTag: tag, meterStart: Math.round(c.meterWh), timestamp: new Date().toISOString() });
    this.tick();
    c.transaction = { id: reply.transactionId, tag };
    if (reply.idTagInfo.status !== "Accepted" && this.flag("StopTransactionOnInvalidId")) {
      await this.end(c, "DeAuthorized");
      return;
    }
    c.cableLocked = true;
    await this.notify(c, "Charging");
    await this.sendMeter(c);
    this.scheduleMeter(c);
  }

  private async end(c: Connector, reason: string, tag?: string): Promise<void> {
    const tx = c.transaction;
    if (!tx) return;
    clearInterval(c.meterTimer);
    this.tick();
    c.transaction = undefined;
    await this.send("StopTransaction", { transactionId: tx.id, meterStop: Math.round(c.meterWh), timestamp: new Date().toISOString(), reason, ...(tag && { idTag: tag }) });
    if (c.plugged) await this.notify(c, "Finishing");
  }

  /** Dolicza energię wszystkim złączom. Wołamy to przed każdą zmianą, od której zależy ich moc. */
  private tick(): void {
    const now = Date.now();
    for (const c of this.connectors) {
      if (c.transaction) c.meterWh += (this.powerW(c) * this.options.speed * (now - c.lastTick)) / 3_600_000;
      c.lastTick = now;
    }
  }

  private scheduleMeter(c: Connector): void {
    clearInterval(c.meterTimer);
    const ms = this.options.meterIntervalMs || Number(this.config.get("MeterValueSampleInterval")) * 1000;
    c.meterTimer = setInterval(() => this.sendMeter(c).catch(() => {}), ms);
  }

  private async sendMeter(c: Connector): Promise<void> {
    if (!c.transaction) return;
    this.tick();
    const phases = ["L1", "L2", "L3"];
    const power = this.powerW(c);
    const amps = (power / 3 / 230).toFixed(1);
    const all: Payload[] = [
      { measurand: "Energy.Active.Import.Register", unit: "Wh", value: String(Math.round(c.meterWh)) },
      { measurand: "Power.Active.Import", unit: "W", value: String(power) },
      ...phases.map((phase) => ({ measurand: "Current.Import", unit: "A", phase, value: amps })),
      ...phases.map((phase) => ({ measurand: "Voltage", unit: "V", phase: `${phase}-N`, value: "230" })),
    ];
    const wanted = this.config.get("MeterValuesSampledData")!.split(",");
    await this.send("MeterValues", {
      connectorId: c.id,
      transactionId: c.transaction.id,
      meterValue: [{ timestamp: new Date().toISOString(), sampledValue: all.filter((s) => wanted.includes(s.measurand)) }],
    });
  }

  private async notify(c: Connector, status: string): Promise<void> {
    c.status = status;
    this.emit("status", status, c.id);
    await this.send("StatusNotification", { connectorId: c.id, status, errorCode: "NoError", timestamp: new Date().toISOString() });
  }

  private flag(key: string): boolean {
    return /^(1|true)$/i.test(this.config.get(key) ?? "");
  }

  private setLimit(connectorId: number, amps: number | undefined): void {
    this.tick();
    if (connectorId === 0) this.limitA = amps;
    else this.connector(connectorId).limitA = amps;
  }

  // --- Polecenia serwera ---

  /** Najpierw odpowiadamy na polecenie, a dopiero potem je wykonujemy. */
  private after(task: () => Promise<unknown>): void {
    setTimeout(() => task().catch(() => {}), 20);
  }

  private async onCall(action: string, p: Payload): Promise<Payload> {
    switch (action) {
      case "RemoteStartTransaction": {
        const c = this.connectors[(p.connectorId ?? 1) - 1];
        if (!c || c.transaction || c.authorizedTag) return { status: "Rejected" };
        this.after(() => (this.flag("AuthorizeRemoteTxRequests") ? this.tap(p.idTag, c.id) : this.grant(c, p.idTag)));
        return { status: "Accepted" };
      }
      case "RemoteStopTransaction": {
        const c = this.connectors.find((one) => one.transaction?.id === p.transactionId);
        if (!c) return { status: "Rejected" };
        this.after(() => this.end(c, "Remote"));
        return { status: "Accepted" };
      }
      case "Reset":
        this.after(async () => {
          // Prawdziwa stacja też może zgubić limity.
          for (const c of this.connectors) {
            await this.end(c, p.type === "Hard" ? "HardReset" : "SoftReset");
            c.authorizedTag = undefined;
            c.limitA = undefined;
            c.status = c.plugged ? "Preparing" : "Available";
          }
          this.limitA = undefined;
          this.profiles.clear();
          this.dropConnection();
        });
        return { status: "Accepted" };
      case "GetConfiguration": {
        const keys: string[] = p.key?.length ? p.key : [...this.config.keys()];
        return {
          configurationKey: keys.filter((k) => this.config.has(k)).map((key) => ({ key, readonly: key === "NumberOfConnectors", value: this.config.get(key) })),
          unknownKey: keys.filter((k) => !this.config.has(k)),
        };
      }
      case "ChangeConfiguration":
        if (p.key === "AuthorizationKey") {
          this.options.password = p.value; // Używane od następnego połączenia.
          return { status: "Accepted" };
        }
        if (!this.config.has(p.key)) return { status: "NotSupported" };
        if (p.key === "NumberOfConnectors") return { status: "Rejected" };
        this.config.set(p.key, p.value);
        if (p.key === "MeterValueSampleInterval") for (const c of this.connectors) if (c.transaction) this.scheduleMeter(c);
        return { status: "Accepted" };
      case "SetChargingProfile": {
        // Jak TeltoCharge: zwykła stacja przyjmuje inne profile, ale nie zmieniają one prądu.
        const profile = p.csChargingProfiles;
        const highest = profile.stackLevel === Number(this.config.get("ChargeProfileMaxStackLevel"));
        const forStation = profile.chargingProfilePurpose === "ChargePointMaxProfile" && p.connectorId === 0;
        const forConnector = profile.chargingProfilePurpose === "TxDefaultProfile" && p.connectorId > 0 && this.connectors.length > 1;
        if (highest && (forStation || forConnector)) {
          this.setLimit(p.connectorId, profile.chargingSchedule.chargingSchedulePeriod[0].limit);
          this.profiles.set(profile.chargingProfileId, p.connectorId);
        }
        return { status: "Accepted" };
      }
      case "ClearChargingProfile": {
        const connectorId = this.profiles.get(p.id);
        if (connectorId === undefined) return { status: "Unknown" };
        this.setLimit(connectorId, undefined);
        this.profiles.delete(p.id);
        return { status: "Accepted" };
      }
      case "UnlockConnector":
        this.connector(p.connectorId).cableLocked = false;
        return { status: "Unlocked" };
      case "TriggerMessage":
        if (p.requestedMessage === "StatusNotification") {
          this.after(async () => {
            for (const c of this.connectors) await this.notify(c, c.status);
          });
          return { status: "Accepted" };
        }
        return { status: "NotImplemented" };
      default:
        return { status: "Rejected" };
    }
  }
}
