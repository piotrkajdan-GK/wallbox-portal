import { createInterface } from "node:readline";
import { SimulatedStation } from "./simulator.ts";

const [url, id, password, connectors] = process.argv.slice(2);
if (!url?.endsWith("/") || !id) {
  console.error('Użycie: npm run simulator -- <adres zakończony "/"> <ID stacji> [hasło] [liczba złączy]\nPrzykład: npm run simulator -- ws://localhost:3000/ocpp/ TEST-1');
  process.exit(1);
}

const station = new SimulatedStation({ url, id, password: password || undefined, connectors: Number(connectors) || 1 });
const HELP = "Polecenia: plug [złącze], unplug [złącze], tap <karta> [złącze], drop, quit";
station.on("open", () => console.log(`Połączono. ${HELP}`));
station.on("refused", (code) => console.log(code === 404 ? "Serwer nie zna tej stacji. Dodaj ją w portalu." : `Serwer odmówił połączenia (${code}).`));
station.on("status", (status, connector) => console.log(`Złącze ${connector}: ${status}`));
station.on("message", (direction, kind, action, payload) => console.log(direction === "out" ? "→" : "←", kind, action ?? "", JSON.stringify(payload)));
station.connect();

createInterface({ input: process.stdin }).on("line", async (line) => {
  const [command, argument, third] = line.trim().split(/\s+/);
  try {
    if (command === "plug") await station.plug(Number(argument ?? 1));
    else if (command === "unplug") await station.unplug(Number(argument ?? 1));
    else if (command === "tap" && argument) console.log("Karta:", await station.tap(argument, Number(third ?? 1)));
    else if (command === "drop") station.dropConnection();
    else if (command === "quit") process.exit(0);
    else if (command) console.log(HELP);
  } catch (err) {
    console.log("Błąd:", (err as Error).message);
  }
});
