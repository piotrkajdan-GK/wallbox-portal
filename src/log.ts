/** Plik z logami stacji do zgłoszenia serwisowego: najpierw dane stacji, potem komunikaty OCPP od najstarszego. */
export function stationLog(station: any, connectors: any[], messages: any[], timeZone: string): string {
  const time = (value: unknown) => (value ? new Date(value as string).toLocaleString("sv-SE", { timeZone }) : "brak");
  const facts: [string, unknown][] = [
    ["Stacja", station.name], ["ID", station.id], ["Organizacja", station.org_name], ["Adres", station.address],
    ["Producent i model", [station.vendor, station.model].filter(Boolean).join(" ")], ["Firmware", station.firmware], ["Numer seryjny", station.serial],
    ["Połączenie", station.online ? "online" : "offline"], ["Ostatni start", time(station.booted_at)], ["Ostatni kontakt", time(station.last_seen_at)],
    ["Prąd od instalatora", station.installer_max_a && `${station.installer_max_a} A`], ["Limit prądu", station.limit_a && `${station.limit_a} A (${station.limit_state})`],
    ...connectors.map((c): [string, string] => [
      c.connector_id === 0 ? "Status stacji" : `Złącze ${c.connector_id}`,
      [c.status, c.error_code && `błąd ${c.error_code}`, c.info, `od ${time(c.updated_at)}`].filter(Boolean).join(", "),
    ]),
  ];
  const kinds: Record<string, string> = { call: "", result: " (odpowiedź)", error: " (błąd)" };
  return [
    `Logi stacji, GreenCloudEV. Pobrano ${time(new Date())}, strefa ${timeZone}`,
    "",
    ...facts.map(([name, value]) => `${name}: ${value || "brak"}`),
    "",
    `Komunikaty OCPP: ${messages.length}`,
    ...messages.map((m) => `${time(m.at)}  ${m.direction === "in" ? "od stacji" : "do stacji"}  ${m.action ?? "?"}${kinds[m.kind] ?? ""}  ${m.payload}`),
    "",
  ].join("\r\n");
}
