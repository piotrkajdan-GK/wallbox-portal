import { readFile } from "node:fs/promises";
import writeExcelFile from "write-excel-file/node";
import type { Db } from "./db.ts";

/** Nazwa stacji w sesji (s to stations, t to transactions). Przy kilku złączach mówi też, na którym z nich ktoś ładował. */
export const STATION_NAME = `s.name || case when (select count(*) from connectors n where n.station_id = s.id and n.connector_id > 0) > 1
  then ', złącze ' || t.connector_id else '' end`;

/** Nazwa i posiadacz karty (c to cards). Sesja sprzed zmiany posiadacza ma własną kopię obu pól. */
export const CARD = `coalesce(t.deleted_card_label, c.label) as card_label,
  case when t.deleted_card_label is null then c.holder else t.deleted_card_holder end as card_holder`;
export const JOIN_CARD = "left join cards c on c.id_tag = t.id_tag and c.org_id is not distinct from t.org_id";

/** Czyje sesje widać: wszystkie, jednej organizacji albo (null) te spoza organizacji. */
export type Scope = "all" | number | null;

export type SessionState = "running" | "portal" | "station" | "error";
export const SESSION_STATE: Record<SessionState, string> = { running: "Trwa", portal: "Zatrzymane z portalu", station: "Zatrzymane przy stacji", error: "Błąd" };

const ERROR_REASON: Record<string, string> = {
  DeAuthorized: "brak autoryzacji", Lost: "utracono dane o końcu", PowerLoss: "brak zasilania", EmergencyStop: "zatrzymanie awaryjne",
  SoftReset: "restart stacji", HardReset: "restart stacji", Reboot: "restart stacji",
};

/** Cztery stany zrozumiałe dla każdego. Przy błędzie dochodzi krótki powód. */
export function sessionStatus(t: { auth_status: string; stopped_at: unknown; stop_reason: string | null }): { state: SessionState; state_note: string | null } {
  if (t.auth_status === "Blocked") return { state: "error", state_note: "karta zablokowana" };
  if (t.auth_status !== "Accepted") return { state: "error", state_note: "brak autoryzacji" };
  if (!t.stopped_at) return { state: "running", state_note: null };
  const error = ERROR_REASON[t.stop_reason ?? ""];
  if (error) return { state: "error", state_note: error };
  return { state: t.stop_reason === "Remote" ? "portal" : "station", state_note: null };
}

export interface ReportSession {
  org: string;
  station: string;
  label: string;
  holder: string;
  card: string;
  startedAt: Date;
  stoppedAt: Date | null;
  energyWh: number;
  status: string;
}

export interface ReportCard {
  org: string;
  label: string;
  holder: string;
  card: string;
  sessions: number;
  energyWh: number;
}

export interface Report {
  cards: ReportCard[];
  sessions: ReportSession[];
  energyWh: number;
}

/** Sesja należy do okresu, w którym się zaczęła: od `from` włącznie do `to` wyłącznie. */
export async function buildReport(db: Db, from: Date, to: Date, scope: Scope): Promise<Report> {
  const rows = await db.query<any>(
    `select t.source, t.id_tag, t.started_at, t.stopped_at, t.auth_status, t.stop_reason, ${STATION_NAME} as station, coalesce(o.name, '') as org, ${CARD},
       coalesce(t.meter_stop, t.meter_last, t.meter_start) - t.meter_start as energy_wh
     from transactions t join stations s on s.id = t.station_id ${JOIN_CARD} left join organizations o on o.id = t.org_id
     where t.started_at >= $1 and t.started_at < $2 and ($3::boolean or t.org_id is not distinct from $4::int) order by t.started_at, t.id`,
    [from.toISOString(), to.toISOString(), scope === "all", scope === "all" ? null : scope],
  );
  const sessions = rows.map((r): ReportSession => {
    const portal = r.source === "portal";
    const { state, state_note: note } = sessionStatus(r);
    return {
      org: r.org,
      station: r.station,
      label: portal ? "Uruchomione z portalu" : (r.card_label ?? "Nieznana karta"),
      holder: portal ? "" : (r.card_holder ?? ""),
      card: portal ? "" : r.id_tag,
      startedAt: new Date(r.started_at),
      stoppedAt: r.stopped_at && new Date(r.stopped_at),
      energyWh: r.energy_wh,
      status: note ? `${SESSION_STATE[state]}: ${note}` : SESSION_STATE[state],
    };
  });

  // Karta, która zmieniła posiadacza, ma osobny wiersz dla każdej osoby.
  const cards = new Map<string, ReportCard>();
  for (const { org, label, holder, card, energyWh } of sessions) {
    const key = JSON.stringify([org, card, label, holder]);
    const row = cards.get(key) ?? { org, label, holder, card, sessions: 0, energyWh: 0 };
    row.sessions++;
    row.energyWh += energyWh;
    cards.set(key, row);
  }
  return {
    cards: [...cards.values()].sort((a, b) => b.energyWh - a.energyWh || a.label.localeCompare(b.label, "pl")),
    sessions,
    energyWh: sessions.reduce((sum, s) => sum + s.energyWh, 0),
  };
}

export const NO_ORG = "Bez organizacji";
const LOGO = { width: 640, height: 156, shownWidth: 180 };

/** Excel nie zna stref czasowych, więc zapisujemy czas taki, jaki pokazywał zegar w strefie operatora. */
function wallClock(date: Date, timeZone: string): Date {
  const text = date.toLocaleString("sv-SE", { timeZone, dateStyle: "short", timeStyle: "medium" });
  return new Date(`${text.replace(" ", "T")}Z`);
}

/** Czas ładowania jako godziny i minuty, na przykład „2:05”. */
function hours(s: ReportSession): string {
  if (!s.stoppedAt) return "";
  const minutes = Math.max(0, Math.floor((s.stoppedAt.getTime() - s.startedAt.getTime()) / 60_000));
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
}

const SESSION_COLUMNS = ["Rozpoczęcie ładowania", "Zakończenie ładowania", "Czas ładowania (h:min)"];
const CARD_COLUMNS = ["Karta", "Posiadacz", "Numer karty"];

/** Średnik, przecinek dziesiętny i BOM, bo tak otwiera CSV polski Excel. */
export function reportToCsv(report: Report, timeZone: string, showOrg: boolean): string {
  // Apostrof wyłącza formuły, które ktoś mógłby wpisać w nazwę karty.
  const cell = (value: string) => `"${(/^[=+\-@\t\r]/.test(value) ? `'${value}` : value).replaceAll('"', '""')}"`;
  const time = (date: Date) => date.toLocaleString("sv-SE", { timeZone, dateStyle: "short", timeStyle: "short" });
  const rows = [
    [...SESSION_COLUMNS, ...(showOrg ? ["Organizacja"] : []), "Stacja", ...CARD_COLUMNS, "Pobrana energia (kWh)", "Status"],
    ...report.sessions.map((s) => [
      time(s.startedAt), s.stoppedAt ? time(s.stoppedAt) : "", hours(s), ...(showOrg ? [s.org || NO_ORG] : []), s.station,
      s.label, s.holder, s.card, (s.energyWh / 1000).toFixed(2).replace(".", ","), s.status,
    ]),
  ];
  return `\uFEFF${rows.map((row) => row.map(cell).join(";")).join("\r\n")}\r\n`;
}

export async function reportToExcel(report: Report, timeZone: string, title: string, showOrg: boolean): Promise<Buffer> {
  const bold = { fontWeight: "bold" as const };
  const header = (labels: string[]) => labels.map((value) => ({ value, ...bold, height: 20, alignVertical: "center" as const, textColor: "#FFFFFF", backgroundColor: "#005F50" }));
  const org = <T>(cell: T): T[] => (showOrg ? [cell] : []);
  const total = { ...bold, backgroundColor: "#E8F5F1" };
  const text = (value: string) => ({ value, type: String });
  const kwh = (wh: number, style = {}) => ({ value: wh / 1000, type: Number, format: "#,##0.00", ...style });
  const time = (date: Date) => ({ value: wallClock(date, timeZone), type: Date, format: "yyyy-mm-dd hh:mm" });

  const summary = [
    [{ value: "", height: 48 }], // miejsce na logo
    [{ value: title, ...bold, fontSize: 14, textColor: "#005F50", height: 24 }],
    [],
    header([...org("Organizacja"), ...CARD_COLUMNS, "Liczba ładowań", "Pobrana energia (kWh)"]),
    ...report.cards.map((c) => [...org(text(c.org || NO_ORG)), text(c.label), text(c.holder), text(c.card), { value: c.sessions, type: Number }, kwh(c.energyWh)]),
    [{ value: "Razem", ...total }, ...org({ value: "", ...total }), { value: "", ...total }, { value: "", ...total }, { value: report.sessions.length, type: Number, ...total }, kwh(report.energyWh, total)],
  ];
  const details = [
    header([...SESSION_COLUMNS, ...org("Organizacja"), "Stacja", ...CARD_COLUMNS, "Pobrana energia (kWh)", "Status"]),
    ...report.sessions.map((s) => [
      time(s.startedAt), s.stoppedAt ? time(s.stoppedAt) : text(""), { ...text(hours(s)), align: "right" as const }, ...org(text(s.org || NO_ORG)), text(s.station),
      text(s.label), text(s.holder), text(s.card), kwh(s.energyWh), text(s.status),
    ]),
  ];
  const logo = {
    content: await readFile(new URL("../public/brand/logo.png", import.meta.url)),
    contentType: "image/png",
    width: LOGO.width,
    height: LOGO.height,
    dpi: Math.round((96 * LOGO.width) / LOGO.shownWidth),
    anchor: { row: 1, column: 1 },
    title: "Greenkick",
  };
  return writeExcelFile([
    { sheet: "Podsumowanie", data: summary, columns: [...org({ width: 22 }), { width: 22 }, { width: 22 }, { width: 18 }, { width: 15 }, { width: 23 }], images: [logo], showGridLines: false, orientation: "landscape" },
    { sheet: "Sesje", data: details, columns: [{ width: 23 }, { width: 23 }, { width: 23 }, ...org({ width: 24 }), { width: 34 }, { width: 26 }, { width: 24 }, { width: 22 }, { width: 23 }, { width: 32 }], orientation: "landscape", stickyRowsCount: 1 },
  ], { fontFamily: "Calibri", fontSize: 11 }).toBuffer();
}
