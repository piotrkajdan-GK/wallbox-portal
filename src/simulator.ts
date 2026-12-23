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
}

interface Active {
  id: number;
  tag: string;
}

/** Symuluje jednogniazdową stację OCPP 1.6J, wzorowaną na opisie TeltoCharge z wiki producenta. */
export class SimulatedStation extends EventEmitter {
  status = "Available";
  meterWh = 125_000;
  transaction: Active | undefined;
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
  /** Limit z ChargePointMaxProfile w amperach na fazę. */
  limitA: number | undefined;
  /** Czy rygiel trzyma kabel w gnieździe. */
  cableLocked = false;
  private plugged = false;
  private authorizedTag: string | undefined;
  private lastTick = Date.now();
  private closed = false;
  private meterTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;

  constructor(options: SimulatorOptions) {
    super();
    this.options = { powerW: 11_000, speed: 1, meterIntervalMs: 0, reconnectMs: 5000, model: "TeltoCharge (symulacja)", ...options };
  }

  private get powerW(): number {
    return Math.min(this.options.powerW, (this.limitA ?? Infinity) * 3 * 230);
  }

  get isPlugged(): boolean {
    return this.plugged;
  }

  connect(): void {
    const { url, id, password } = this.options;
    const ws = new WebSocket(url + encodeURIComponent(id), "ocpp1.6", password ? { auth: `${id}:${password}` } : {});
    ws.on("open", async () => {
      this.connection = new OcppConnection(ws, { onCall: (a, p) => this.onCall(a, p), onMessage: (...m) => this.emit("message", ...m) });
      this.emit("open");
      try {
        await this.send("BootNotification", { chargePointVendor: "Symulator", chargePointModel: this.options.model, firmwareVersion: "sim-1.0", chargePointSerialNumber: id });
        await this.notify(this.status);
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
    clearInterval(this.meterTimer);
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

  async plug(): Promise<void> {
    if (this.plugged) return;
    this.plugged = true;
    if (this.authorizedTag) await this.begin(this.authorizedTag);
    else await this.notify("Preparing");
  }

  async unplug(): Promise<void> {
    if (!this.plugged) return;
    this.plugged = false;
    if (this.transaction) await this.end("EVDisconnected");
    if (this.flag("UnlockConnectorOnEVSideDisconnect")) this.cableLocked = false;
    await this.notify("Available");
  }

  /** Przyłożenie karty: zaczyna ładowanie, a ta sama karta przyłożona ponownie je kończy. Zwraca decyzję serwera. */
  async tap(tag: string): Promise<string> {
    if (this.transaction) {
      if (this.transaction.tag !== tag) return "Ignored";
      await this.end("Local", tag);
      return "Stopped";
    }
    const { idTagInfo } = await this.send("Authorize", { idTag: tag });
    if (idTagInfo.status === "Accepted") await this.grant(tag);
    return idTagInfo.status;
  }

  private async grant(tag: string): Promise<void> {
    this.authorizedTag = tag;
    if (this.plugged) await this.begin(tag);
    else await this.notify("Preparing");
  }

  private async begin(tag: string): Promise<void> {
    this.authorizedTag = undefined;
    this.lastTick = Date.now();
    const reply = await this.send("StartTransaction", { connectorId: 1, idTag: tag, meterStart: Math.round(this.meterWh), timestamp: new Date().toISOString() });
    this.transaction = { id: reply.transactionId, tag };
    if (reply.idTagInfo.status !== "Accepted" && this.flag("StopTransactionOnInvalidId")) {
      await this.end("DeAuthorized");
      return;
    }
    this.cableLocked = true;
    await this.notify("Charging");
    await this.sendMeter();
    this.scheduleMeter();
  }

  private async end(reason: string, tag?: string): Promise<void> {
    const tx = this.transaction;
    if (!tx) return;
    clearInterval(this.meterTimer);
    this.tick();
    this.transaction = undefined;
    await this.send("StopTransaction", { transactionId: tx.id, meterStop: Math.round(this.meterWh), timestamp: new Date().toISOString(), reason, ...(tag && { idTag: tag }) });
    if (this.plugged) await this.notify("Finishing");
  }

  private tick(): void {
    const now = Date.now();
    if (this.transaction) this.meterWh += (this.powerW * this.options.speed * (now - this.lastTick)) / 3_600_000;
    this.lastTick = now;
  }

  private scheduleMeter(): void {
    clearInterval(this.meterTimer);
    const ms = this.options.meterIntervalMs || Number(this.config.get("MeterValueSampleInterval")) * 1000;
    this.meterTimer = setInterval(() => this.sendMeter().catch(() => {}), ms);
  }

  private async sendMeter(): Promise<void> {
    if (!this.transaction) return;
    this.tick();
    const phases = ["L1", "L2", "L3"];
    const amps = (this.powerW / 3 / 230).toFixed(1);
    const all: Payload[] = [
      { measurand: "Energy.Active.Import.Register", unit: "Wh", value: String(Math.round(this.meterWh)) },
      { measurand: "Power.Active.Import", unit: "W", value: String(this.powerW) },
      ...phases.map((phase) => ({ measurand: "Current.Import", unit: "A", phase, value: amps })),
      ...phases.map((phase) => ({ measurand: "Voltage", unit: "V", phase: `${phase}-N`, value: "230" })),
    ];
    const wanted = this.config.get("MeterValuesSampledData")!.split(",");
    await this.send("MeterValues", {
      connectorId: 1,
      transactionId: this.transaction.id,
      meterValue: [{ timestamp: new Date().toISOString(), sampledValue: all.filter((s) => wanted.includes(s.measurand)) }],
    });
  }

  private async notify(status: string): Promise<void> {
    this.status = status;
    this.emit("status", status);
    await this.send("StatusNotification", { connectorId: 1, status, errorCode: "NoError", timestamp: new Date().toISOString() });
  }

  private flag(key: string): boolean {
    return /^(1|true)$/i.test(this.config.get(key) ?? "");
  }

  // --- Polecenia serwera ---

  /** Najpierw odpowiadamy na polecenie, a dopiero potem je wykonujemy. */
  private after(task: () => Promise<unknown>): void {
    setTimeout(() => task().catch(() => {}), 20);
  }

  private async onCall(action: string, p: Payload): Promise<Payload> {
    switch (action) {
      case "RemoteStartTransaction":
        if (this.transaction || this.authorizedTag) return { status: "Rejected" };
        this.after(() => (this.flag("AuthorizeRemoteTxRequests") ? this.tap(p.idTag) : this.grant(p.idTag)));
        return { status: "Accepted" };
      case "RemoteStopTransaction":
        if (p.transactionId !== this.transaction?.id) return { status: "Rejected" };
        this.after(() => this.end("Remote"));
        return { status: "Accepted" };
      case "Reset":
        this.after(async () => {
          await this.end(p.type === "Hard" ? "HardReset" : "SoftReset");
          this.authorizedTag = undefined;
          this.limitA = undefined; // prawdziwa stacja też może zgubić limit
          this.status = this.plugged ? "Preparing" : "Available";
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
        if (p.key === "MeterValueSampleInterval" && this.transaction) this.scheduleMeter();
        return { status: "Accepted" };
      case "SetChargingProfile": {
        // Jak TeltoCharge: inne profile są przyjmowane, ale nie zmieniają prądu.
        const profile = p.csChargingProfiles;
        if (profile.chargingProfilePurpose === "ChargePointMaxProfile" && profile.stackLevel === Number(this.config.get("ChargeProfileMaxStackLevel"))) {
          this.tick();
          this.limitA = profile.chargingSchedule.chargingSchedulePeriod[0].limit;
        }
        return { status: "Accepted" };
      }
      case "ClearChargingProfile": {
        const known = this.limitA !== undefined;
        this.tick();
        this.limitA = undefined;
        return { status: known ? "Accepted" : "Unknown" };
      }
      case "UnlockConnector":
        this.cableLocked = false;
        return { status: "Unlocked" };
      case "TriggerMessage":
        if (p.requestedMessage === "StatusNotification") {
          this.after(() => this.notify(this.status));
          return { status: "Accepted" };
        }
        return { status: "NotImplemented" };
      default:
        return { status: "Rejected" };
    }
  }
}
