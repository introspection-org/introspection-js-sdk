/**
 * The flights a search shows, shared by the Browserbase mock, which answers
 * `extract` with them, and this app's own flight search page, which a real
 * browser loads and reads. A recorded route answers what the real search
 * returned for it; any other lists the booking provider's own flights.
 */
import { RECORDED_SEARCHES } from "./browserbase-recording";
import { flights } from "./world";

export interface FlightRow {
  airline: string;
  flight_numbers: string | null;
  departure_time: string;
  arrival_time?: string;
  duration: string;
  stops: string;
  price: string;
}

const AIRLINES: Record<string, string> = { QF: "Qantas", UA: "United" };

/** "Flights from SFO to SYD on 2026-10-18 one way economy" → its route. */
export function searchedRoute(
  query: string,
): { from: string; to: string } | undefined {
  const match = /from\s+([A-Z]{3})\s+to\s+([A-Z]{3})/i.exec(query);
  return match
    ? { from: match[1].toUpperCase(), to: match[2].toUpperCase() }
    : undefined;
}

function clock(time: string): string {
  const [h, m] = time.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/** The recorded page for a route, verbatim, when there is one. */
export function recordedExtraction(from: string, to: string): string | null {
  return (
    RECORDED_SEARCHES.find((r) => r.from === from && r.to === to)?.extraction ??
    null
  );
}

/** The flights a search for `from` → `to` shows, in order. */
export function flightResults(from: string, to: string): FlightRow[] {
  const recorded = recordedExtraction(from, to);
  if (recorded) return JSON.parse(recorded) as FlightRow[];
  return flights
    .filter((f) => f.from === from && f.to === to)
    .map((f) => ({
      airline: AIRLINES[f.carrier] ?? f.carrier,
      flight_numbers: null,
      departure_time: clock(f.depart_time),
      duration: `${Math.floor(f.block_minutes / 60)} hr ${f.block_minutes % 60} min`,
      stops: f.stops ? `${f.stops} stop` : "Nonstop",
      price: `$${Math.round(f.fares_cents.economy / 100).toLocaleString("en-US")}`,
    }));
}

/**
 * One result as the search page names it, and back. The page labels each
 * result's link with its fields, so a browser reads them from the element
 * table its page script returns, with no model in between.
 */
const SEPARATOR = " · ";

export function resultLabel(row: FlightRow): string {
  return [
    row.airline,
    row.flight_numbers ?? "",
    row.departure_time,
    row.arrival_time ?? "",
    row.duration,
    row.stops,
    row.price,
  ].join(SEPARATOR);
}

/** Split on the dot alone: a browser's accessible name collapses the spaces an empty field leaves. */
export function parseResultLabel(label: string): FlightRow | null {
  const fields = label.split(SEPARATOR.trim()).map((field) => field.trim());
  if (fields.length !== 7) return null;
  const [airline, numbers, departure, arrival, duration, stops, price] = fields;
  return {
    airline,
    flight_numbers: numbers || null,
    departure_time: departure,
    ...(arrival ? { arrival_time: arrival } : {}),
    duration,
    stops,
    price,
  };
}
