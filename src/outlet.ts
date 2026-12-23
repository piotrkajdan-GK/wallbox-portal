export type Outlet = "socket" | "cable";

/**
 * Rozpoznaje gniazdo lub kabel po kodzie modelu. OCPP nie ma pola z tą informacją, więc przy nieznanym kodzie wybiera administrator.
 *
 * Morek: litera N przed T2 to gniazdo, cyfra to długość kabla (MEV22DREWNNT2, MEV22DREWN6T2):
 * https://wiki.morek.eu/en/support/solutions/articles/204000027768-smart-ac-charger-specifications-and-product-codes
 * Podwójne CORE mają C44 zamiast mocy (MEVC44DREWGNT2S, MEVC44DREWG6T2P):
 * https://wiki.morek.eu/en/support/solutions/articles/204000081072-core-series-2x22-kw-ac-wall-charger-with-t2-plugs
 * Teltonika: EVC120x sprzedawano z gniazdem, EVC121x z kablem. To wniosek z kodów produktów, producent nie opisuje ich budowy.
 */
export function detectOutlet(model: string | null): Outlet | undefined {
  const code = (model ?? "").toUpperCase().replace(/[\s-]/g, "");
  const morek = /MEVC?\d{2}[A-Z]{4}[NG]?([N\d])T2/.exec(code);
  if (morek) return morek[1] === "N" ? "socket" : "cable";
  const teltonika = /EVC12([01])\d/.exec(code);
  if (teltonika) return teltonika[1] === "0" ? "socket" : "cable";
  return undefined;
}
