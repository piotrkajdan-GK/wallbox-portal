export interface Reading {
  at: Date;
  energyWh?: number;
  powerW?: number;
  currentA?: number;
  voltageV?: number;
}

interface Sample {
  value: number;
  unit: string | undefined;
  phase: string | undefined;
}

export function parseTime(value: unknown, fallback = new Date()): Date {
  const date = typeof value === "string" ? new Date(value) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date : fallback;
}

/** Wartość bez fazy ma pierwszeństwo. Jeśli stacja podaje tylko fazy, łączymy je funkcją `combine`. */
function pick(samples: Sample[] | undefined, combine: (values: number[]) => number): number | undefined {
  if (!samples?.length) return undefined;
  const total = samples.find((s) => !s.phase);
  if (total) return total.value;
  // L1-N i L1 to ten sam pomiar. Napięcia międzyfazowe (L1-L2) i przewód N pomijamy.
  const phases = new Map<string, number>();
  for (const s of samples) {
    const match = /^(L[123])(-N)?$/.exec(s.phase ?? "");
    if (match) phases.set(match[1]!, s.value);
  }
  return phases.size ? combine([...phases.values()]) : undefined;
}

const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);

/** Zamienia `meterValue` z OCPP na najnowszy odczyt w Wh, W, A i V. */
export function readMeter(meterValue: unknown): Reading | undefined {
  if (!Array.isArray(meterValue)) return undefined;
  let latest: Reading | undefined;
  for (const entry of meterValue) {
    const sampled = entry?.sampledValue;
    if (!Array.isArray(sampled)) continue;
    const by = new Map<string, Sample[]>();
    for (const s of sampled) {
      if (s?.format === "SignedData") continue;
      const raw = Number.parseFloat(s?.value);
      if (!Number.isFinite(raw)) continue;
      const kilo = s.unit === "kWh" || s.unit === "kW";
      const measurand = s.measurand ?? "Energy.Active.Import.Register";
      const list = by.get(measurand) ?? [];
      list.push({ value: kilo ? raw * 1000 : raw, unit: s.unit, phase: s.phase });
      by.set(measurand, list);
    }
    const reading: Reading = {
      at: parseTime(entry.timestamp),
      energyWh: pick(by.get("Energy.Active.Import.Register"), sum),
      powerW: pick(by.get("Power.Active.Import"), sum),
      currentA: pick(by.get("Current.Import"), (v) => Math.max(...v)),
      voltageV: pick(by.get("Voltage"), (v) => sum(v) / v.length),
    };
    if (!latest || reading.at >= latest.at) latest = reading;
  }
  return latest;
}
