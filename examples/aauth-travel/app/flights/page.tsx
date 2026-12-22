import {
  flightResults,
  resultLabel,
  searchedRoute,
} from "@/lib/flight-results";

export const metadata = { title: "Flight search" };

/**
 * A flight search site for the browser path (`FLIGHT_SEARCH=browser`): a real
 * page a real Chromium loads, types into and reads, so the demo searches
 * flights through a browser without depending on a live airline site.
 */
export default async function FlightSearch({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const { q = "" } = await searchParams;
  const route = searchedRoute(q);
  const results = route ? flightResults(route.from, route.to) : [];
  return (
    <main style={{ maxWidth: 720, margin: "2rem auto", padding: "0 1rem" }}>
      <h1>Flight search</h1>
      <form action="/flights" method="get" role="search">
        <input
          name="q"
          type="search"
          aria-label="Where to"
          placeholder="Flights from SFO to SYD"
          defaultValue={q}
          style={{ width: "70%" }}
        />{" "}
        <button type="submit">Search</button>
      </form>
      {route && (
        <section aria-label="Results">
          <h2>
            {route.from} to {route.to}: {results.length} flights
          </h2>
          <ol>
            {results.map((row, i) => (
              <li key={i}>
                <a href={`#flight-${i}`} aria-label={resultLabel(row)}>
                  {row.airline}, {row.departure_time}
                  {row.arrival_time ? ` to ${row.arrival_time}` : ""},{" "}
                  {row.duration}, {row.stops}, {row.price}
                </a>
              </li>
            ))}
          </ol>
        </section>
      )}
    </main>
  );
}
