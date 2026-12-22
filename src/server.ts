import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { CentralSystem, OCPP_PATH, type CentralOptions } from "./central.ts";
import type { Db } from "./db.ts";
import { createPortal } from "./portal.ts";
import { SimulatedStation } from "./simulator.ts";

const SIMULATOR_ID = "SYMULATOR-1";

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

  let simulator: { id: string; station: SimulatedStation } | undefined;
  if (options.simulator) {
    await db.query("insert into stations (id, name) values ($1, 'Stacja testowa (symulator)') on conflict do nothing", [SIMULATOR_ID]);
    simulator = { id: SIMULATOR_ID, station: new SimulatedStation({ url: `ws://127.0.0.1:${port}${OCPP_PATH}`, id: SIMULATOR_ID, speed: 60, meterIntervalMs: 5000 }) };
    simulator.station.connect();
  }
  server.on("request", createPortal(db, central, { password: options.password, secret: options.secret, simulator }));

  return {
    port,
    central,
    async close() {
      simulator?.station.close();
      await central.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
