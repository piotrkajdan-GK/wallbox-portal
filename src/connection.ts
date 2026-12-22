import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";

export type Payload = Record<string, any>;
export type Direction = "in" | "out";
export type Kind = "call" | "result" | "error";

export class OcppError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ConnectionHooks {
  onCall(action: string, payload: Payload): Promise<Payload>;
  onMessage(direction: Direction, kind: Kind, action: string | undefined, payload: unknown): void;
}

interface Pending {
  action: string;
  resolve(payload: Payload): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

/** Jedno połączenie OCPP-J: ramki [2, id, akcja, dane], [3, id, dane] i [4, id, kod, opis, szczegóły]. */
export class OcppConnection {
  readonly ws: WebSocket;
  private hooks: ConnectionHooks;
  private callTimeoutMs: number;
  private pending = new Map<string, Pending>();
  private incoming: Promise<unknown> = Promise.resolve();
  private outgoing: Promise<unknown> = Promise.resolve();

  constructor(ws: WebSocket, hooks: ConnectionHooks, callTimeoutMs = 30_000) {
    this.ws = ws;
    this.hooks = hooks;
    this.callTimeoutMs = callTimeoutMs;
    ws.on("message", (data) => this.receive(data.toString()));
    ws.on("close", () => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new OcppError("Disconnected", "Połączenie zostało przerwane"));
      }
      this.pending.clear();
    });
  }

  /** OCPP dopuszcza jedno nieodpowiedziane wywołanie naraz, dlatego kolejne czekają. */
  call(action: string, payload: Payload = {}): Promise<Payload> {
    const result = this.outgoing.then(() => this.sendCall(action, payload));
    this.outgoing = result.catch(() => {});
    return result;
  }

  private sendCall(action: string, payload: Payload): Promise<Payload> {
    if (this.ws.readyState !== this.ws.OPEN) {
      return Promise.reject(new OcppError("Disconnected", "Stacja nie jest połączona"));
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new OcppError("Timeout", `Brak odpowiedzi na ${action}`));
      }, this.callTimeoutMs);
      this.pending.set(id, { action, resolve, reject, timer });
      this.hooks.onMessage("out", "call", action, payload);
      this.ws.send(JSON.stringify([2, id, action, payload]));
    });
  }

  private receive(text: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      this.hooks.onMessage("in", "error", undefined, { invalidJson: text.slice(0, 500) });
      return;
    }
    if (!Array.isArray(frame) || typeof frame[1] !== "string") {
      this.hooks.onMessage("in", "error", undefined, { invalidFrame: text.slice(0, 500) });
      return;
    }
    const [type, id] = frame as [unknown, string];
    if (type === 2) {
      // Kolejność ma znaczenie (np. StartTransaction przed MeterValues), więc obsługujemy po jednym.
      this.incoming = this.incoming.then(() => this.answer(id, frame[2], frame[3]));
    } else if (type === 3 || type === 4) {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      if (type === 3) {
        this.hooks.onMessage("in", "result", p.action, frame[2]);
        p.resolve(isObject(frame[2]) ? frame[2] : {});
      } else {
        this.hooks.onMessage("in", "error", p.action, frame.slice(2));
        p.reject(new OcppError(String(frame[2]), `Stacja odpowiedziała błędem ${frame[2]}: ${frame[3] ?? ""}`));
      }
    }
  }

  private async answer(id: string, action: unknown, payload: unknown): Promise<void> {
    const name = String(action);
    this.hooks.onMessage("in", "call", name, payload);
    try {
      if (!isObject(payload)) throw new OcppError("FormationViolation", "Payload must be an object");
      const result = await this.hooks.onCall(name, payload);
      this.hooks.onMessage("out", "result", name, result);
      this.send([3, id, result]);
    } catch (err) {
      const known = err instanceof OcppError;
      if (!known) console.error(`Błąd obsługi ${name}:`, err);
      const code = known ? err.code : "InternalError";
      const description = known ? err.message : "Internal error";
      this.hooks.onMessage("out", "error", name, [code, description]);
      this.send([4, id, code, description, {}]);
    }
  }

  private send(frame: unknown[]): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(frame));
  }
}

function isObject(value: unknown): value is Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
