import { readFile } from "node:fs/promises";
import writeExcelFile from "write-excel-file/node";
import type { Db } from "./db.ts";

export interface ReportSession {
  id: number;
  station: string;
  who: string;
  card: string;
  startedAt: Date;
  stoppedAt: Date | null;
  energyWh: number;
}

export interface ReportPerson {
  who: string;
  cards: string[];
  sessions: number;
  energyWh: number;
}

export interface Report {
  people: ReportPerson[];
  sessions: ReportSession[];
  energyWh: number;
}

/** Sesja należy do okresu, w którym się zaczęła: od `from` włącznie do `to` wyłącznie. */
export async function buildReport(db: Db, from: Date, to: Date): Promise<Report> {
  const rows = await db.query<any>(
    `select t.id, t.source, t.id_tag, t.started_at, t.stopped_at, s.name as station,
       coalesce(t.deleted_card_label, c.label) as label,
       coalesce(t.meter_stop, t.meter_last, t.meter_start) - t.meter_start as energy_wh
     from transactions t join stations s on s.id = t.station_id left join cards c on c.id_tag = t.id_tag
     where t.started_at >= $1 and t.started_at < $2 order by t.started_at, t.id`,
    [from.toISOString(), to.toISOString()],
  );
  const sessions = rows.map((r): ReportSession => {
    const portal = r.source === "portal";
    return {
      id: r.id,
      station: r.station,
      who: portal ? "Operator (portal)" : (r.label ?? `Nieznana karta ${r.id_tag}`),
      card: portal ? "" : r.id_tag,
      startedAt: new Date(r.started_at),
      stoppedAt: r.stopped_at && new Date(r.stopped_at),
      energyWh: r.energy_wh,
    };
  });

  // Kilka kart o tej samej nazwie to jedna osoba.
  const people = new Map<string, ReportPerson>();
  for (const s of sessions) {
    const person = people.get(s.who) ?? { who: s.who, cards: [], sessions: 0, energyWh: 0 };
    if (s.card && !person.cards.includes(s.card)) person.cards.push(s.card);
    person.sessions++;
    person.energyWh += s.energyWh;
    people.set(s.who, person);
  }
  return {
    people: [...people.values()].sort((a, b) => b.energyWh - a.energyWh || a.who.localeCompare(b.who, "pl")),
    sessions,
    energyWh: sessions.reduce((sum, s) => sum + s.energyWh, 0),
  };
}

const LOGO = { width: 640, height: 156, shownWidth: 180 };

/** Excel nie zna stref czasowych, więc zapisujemy czas taki, jaki pokazywał zegar w strefie operatora. */
function wallClock(date: Date, timeZone: string): Date {
  const text = date.toLocaleString("sv-SE", { timeZone, dateStyle: "short", timeStyle: "medium" });
  return new Date(`${text.replace(" ", "T")}Z`);
}

export async function reportToExcel(report: Report, from: Date, to: Date, timeZone: string): Promise<Buffer> {
  const bold = { fontWeight: "bold" as const };
  const header = (labels: string[]) => labels.map((value) => ({ value, ...bold, height: 20, alignVertical: "center" as const, textColor: "#FFFFFF", backgroundColor: "#005F50" }));
  const total = { ...bold, backgroundColor: "#E8F5F1" };
  const text = (value: string) => ({ value, type: String });
  const kwh = (wh: number, style = {}) => ({ value: wh / 1000, type: Number, format: "#,##0.00", ...style });
  const time = (date: Date) => ({ value: wallClock(date, timeZone), type: Date, format: "yyyy-mm-dd hh:mm" });
  const day = (date: Date) => date.toLocaleDateString("sv-SE", { timeZone });

  const summary = [
    [{ value: "", height: 48 }], // miejsce na logo
    [{ value: `Raport ładowania od ${day(from)} do ${day(new Date(to.getTime() - 1))}`, ...bold, fontSize: 14, textColor: "#005F50", height: 24 }],
    [],
    header(["Kto", "Numer karty", "Liczba ładowań", "Energia (kWh)"]),
    ...report.people.map((p) => [text(p.who), text(p.cards.join(", ")), { value: p.sessions, type: Number }, kwh(p.energyWh)]),
    [{ value: "Razem", ...total }, { value: "", ...total }, { value: report.sessions.length, type: Number, ...total }, kwh(report.energyWh, total)],
  ];
  const details = [
    header(["Początek", "Koniec", "Kto", "Numer karty", "Stacja", "Energia (kWh)"]),
    ...report.sessions.map((s) => [time(s.startedAt), s.stoppedAt ? time(s.stoppedAt) : text("trwa"), text(s.who), text(s.card), text(s.station), kwh(s.energyWh)]),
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
    { sheet: "Podsumowanie", data: summary, columns: [{ width: 26 }, { width: 20 }, { width: 15 }, { width: 14 }], images: [logo], showGridLines: false },
    { sheet: "Ładowania", data: details, columns: [{ width: 16 }, { width: 16 }, { width: 26 }, { width: 20 }, { width: 24 }, { width: 14 }], orientation: "landscape", stickyRowsCount: 1 },
  ], { fontFamily: "Calibri", fontSize: 11 }).toBuffer();
}
