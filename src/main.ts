import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { OCPP_PATH } from "./central.ts";
import { openDb } from "./db.ts";
import { lanAddresses } from "./lan.ts";
import { startServer } from "./server.ts";

const { DATABASE_URL, ADMIN_PASSWORD, SESSION_SECRET, PORT = "3000", SIMULATOR } = process.env;
const demo = process.argv.includes("--demo");

if (!ADMIN_PASSWORD && !demo) {
  console.error("Ustaw ADMIN_PASSWORD, czyli hasło operatora do portalu.");
  process.exit(1);
}
const password = ADMIN_PASSWORD || localPassword();

// Dwa procesy na tych samych plikach uszkodziłyby bazę, więc najpierw sprawdzamy, czy port jest wolny.
if (!(await portFree(Number(PORT)))) {
  console.error(`Port ${PORT} jest zajęty. Portal prawdopodobnie już działa w innym oknie.`);
  process.exit(1);
}

const db = await openDb(DATABASE_URL, "data/db");
const server = await startServer(db, {
  port: Number(PORT),
  password,
  secret: SESSION_SECRET || randomBytes(32).toString("hex"),
  simulator: demo || SIMULATOR === "true",
});
console.log(`\nPortal: http://localhost:${server.port}`);
if (!ADMIN_PASSWORD) console.log(`Login: admin, hasło: ${password}`);
if (demo) {
  for (const ip of lanAddresses()) console.log(`Adres dla wallboxa: ws://${ip}:${server.port}${OCPP_PATH}`);
  console.log("Zostaw to okno otwarte. Zamknięcie okna wyłącza portal.\n");
  if (process.platform === "win32") spawn("cmd", ["/c", "start", "", `http://localhost:${server.port}`], { stdio: "ignore" }).on("error", () => {});
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, async () => {
    await server.close();
    await db.close();
    process.exit(0);
  });
}

/** Hasło trybu demo powstaje przy pierwszym uruchomieniu i zostaje w pliku, żeby się nie zmieniało. */
function localPassword(): string {
  const file = "data/haslo-operatora.txt";
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const created = randomBytes(4).toString("hex");
  mkdirSync("data", { recursive: true });
  writeFileSync(file, created);
  return created;
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, () => probe.close(() => resolve(true)));
  });
}
