import { createInterface } from "node:readline";
import { SimulatedStation } from "./simulator.ts";

const [url, id, password] = process.argv.slice(2);
if (!url?.endsWith("/") || !id) {
  console.error('Użycie: npm run simulator -- <adres zakończony "/"> <ID stacji> [hasło]\nPrzykład: npm run simulator -- ws://localhost:3000/ocpp/ TEST-1');
  process.exit(1);
}

const station = new SimulatedStation({ url, id, password });
station.on("open", () => console.log("Połączono. Polecenia: plug, unplug, tap <karta>, drop, quit"));
station.on("refused", (code) => console.log(code === 404 ? "Serwer nie zna tej stacji. Dodaj ją w portalu." : `Serwer odmówił połączenia (${code}).`));
station.on("status", (status) => console.log(`Status: ${status}`));
station.on("message", (direction, kind, action, payload) => console.log(direction === "out" ? "→" : "←", kind, action ?? "", JSON.stringify(payload)));
station.connect();

createInterface({ input: process.stdin }).on("line", async (line) => {
  const [command, argument] = line.trim().split(/\s+/);
  try {
    if (command === "plug") await station.plug();
    else if (command === "unplug") await station.unplug();
    else if (command === "tap" && argument) console.log("Karta:", await station.tap(argument));
    else if (command === "drop") station.dropConnection();
    else if (command === "quit") process.exit(0);
    else if (command) console.log("Polecenia: plug, unplug, tap <karta>, drop, quit");
  } catch (err) {
    console.log("Błąd:", (err as Error).message);
  }
});
