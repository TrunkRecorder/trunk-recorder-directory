// Search by anything: a system's name, who holds its licenses, an FCC call
// sign, a frequency (857.9875), an identity (BEE00.3A9), or a place (a county
// or city, to browse it). Filtered by kind of system, like every view.

import { useEffect, useState } from "react";
import { AddButton } from "./Add.tsx";
import { get, titleCase, type PlaceHit, type SearchHit } from "./api.ts";
import { TypeFilter, typesOf, typesParam, typesValue, withQuery } from "./filters.tsx";
import { Page } from "./Page.tsx";
import { go, Link } from "./router.tsx";

/** The map at a place found: a city or ZIP code close in, a county wider, a state whole. */
export const placeOnMap = (p: PlaceHit) => `/?at=${p.lat},${p.lon}&z=${p.kind === "state" ? 6.5 : p.kind === "county" ? 9 : 10.5}`;

const KIND: Record<string, string> = { system: "System", site: "Site", talkgroup: "Talkgroup", frequency: "Frequency", license: "FCC license", identity: "Identity" };

export function SearchPage(props: { query: URLSearchParams }) {
  const q = props.query.get("q") ?? "";
  const types = typesOf(props.query);
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [places, setPlaces] = useState<PlaceHit[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setHits(null);
    setError(null);
    if (!q.trim()) return setHits([]);
    const t = typesParam(types);
    get<{ hits: SearchHit[]; places: PlaceHit[] }>(`/search?q=${encodeURIComponent(q)}${t ? `&${t}` : ""}`).then(
      (r) => {
        setHits(r.hits);
        setPlaces(r.places ?? []);
      },
      (e) => setError(String(e.message ?? e)),
    );
  }, [q, types.join(",")]);

  const browse = (p: PlaceHit) => withQuery(p.kind === "state" ? `/browse/${p.state}` : p.kind === "county" ? `/browse/${p.state}/${p.geoid}` : `/browse/${p.state}/${p.county}/${p.geoid}`, new URLSearchParams(), { types: typesValue(types) });
  // One line per system (its best hit), in the order found.
  const bySystem = new Map<string, SearchHit[]>();
  for (const h of hits ?? []) bySystem.set(h.systemId, [...(bySystem.get(h.systemId) ?? []), h]);

  return (
    <Page title={q ? <>Search: “{q}”</> : "Search"} label={q ? `Search: “${q}”` : "Search"} self="/search">
      <p className="muted">Try a city, county or ZIP code, a system's name, a call sign, or a frequency (857.9875).</p>
      <TypeFilter types={types} onChange={(t) => go(withQuery("/search", props.query, { types: typesValue(t) }), true)} />
      {error && <div className="banner bad">{error}</div>}
      {places.length > 0 && (
        <section className="stack">
          <h2>Places</h2>
          <ul className="place-list">
            {places.map((p) => (
              <li key={p.geoid}>
                {p.kind === "zip" ? <Link to={placeOnMap(p)}>{p.name}</Link> : p.kind !== "place" || p.county ? <Link to={browse(p)}>{p.name}, {p.state}</Link> : <span>{p.name}, {p.state}</span>}
                <span className="muted small">
                  {p.kind === "zip" ? "Show on the map" : p.transmitters ? `${p.transmitters} transmitter${p.transmitters === 1 ? "" : "s"} shared` : "nothing shared yet"}
                  {p.kind !== "zip" && p.lat != null && p.lon != null && (
                    <>
                      {" · "}
                      <Link to={placeOnMap(p)}>Show on the map</Link>
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {hits === null && !error && <p className="muted">Searching…</p>}
      {hits && q && (
        <section className="stack">
          <h2>Systems</h2>
          {!bySystem.size && <p className="muted">Nothing found.</p>}
          <ul className="cards">
            {[...bySystem].map(([id, hs]) => (
              <li key={id} className="card click sys-row" onClick={(e) => !(e.target as HTMLElement).closest("a, button") && go(`/systems/${id}`)}>
                <div className="sys-main">
                  <Link to={`/systems/${id}`} className="card-title">
                    {titleCase(hs[0].systemName) || "Unnamed system"}
                  </Link>
                  <div className="facts">
                    {/* (A system's own hit is its name, licensee or call signs: the title says it.) */}
                    {hs.filter((h) => h.kind !== "system").slice(0, 3).map((h) => `${KIND[h.kind] ?? h.kind}: ${h.label}`).join(" · ") || "Its name, licensee or call signs"}
                  </div>
                </div>
                <AddButton id={id} name={titleCase(hs[0].systemName) || "this system"} compact />
              </li>
            ))}
          </ul>
        </section>
      )}
    </Page>
  );
}
