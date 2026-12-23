import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { CentralSystem, OCPP_PATH, type CentralOptions } from "./central.ts";
import type { Db } from "./db.ts";
import { createPortal } from "./portal.ts";
import { SimulatedStation } from "./simulator.ts";

const SIMULATORS = [
  { id: "SYMULATOR-1", name: "Stacja testowa (symulator)" },
  { id: "SYMULATOR-2", name: "Stacja podwójna (symulator)", connectors: 2, model: "MEVC44DREWG6T2P (symulacja)" },
];

export interface ServerOptions {
  port: number;
  password: string;
  secret: string;
  simulator?: boolean;
  central?: CentralOptions;
}

/** Portal i serwer OCPP na jednym porcie, bo darmowy hosting udostępnia tylko jeden. */
export async function startServer(db: Db, options: ServerOptions) {
  const central = new CentralSystem(db, options.central);
  const server = createServer();
  server.on("upgrade", (req, socket, head) => {
    central.handleUpgrade(req, socket, head).catch((err) => {
      console.error("Błąd połączenia stacji:", err.message);
      socket.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(options.port, resolve));
  const port = (server.address() as AddressInfo).port;

  const simulators = new Map<string, SimulatedStation>();
  if (options.simulator) {
    for (const { name, ...sim } of SIMULATORS) {
      await db.query("insert into stations (id, name) values ($1, $2) on conflict do nothing", [sim.id, name]);
      const station = new SimulatedStation({ url: `ws://127.0.0.1:${port}${OCPP_PATH}`, speed: 60, meterIntervalMs: 5000, ...sim });
      station.connect();
      simulators.set(sim.id, station);
    }
  }
  server.on("request", createPortal(db, central, { password: options.password, secret: options.secret, simulators }));

  return {
    port,
    central,
    async close() {
      for (const station of simulators.values()) station.close();
      await central.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
