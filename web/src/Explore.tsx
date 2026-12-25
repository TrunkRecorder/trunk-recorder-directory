// The map: every shared system's towers, and a panel that lists what the map
// shows. It works two ways, switched at the top of the panel. "Shared": the
// systems Trunk Recorder Pro users share, ready to add. "Not shared yet": the
// trunked systems licensed here that no one has shared, to be the first to
// record. Either way the list is what's in view, so moving the map is how you
// look around; each row adds its system to Trunk Recorder Pro in a click
// (Add.tsx). Zoomed out there's too much to list: shared, a count and the
// states to jump to; not shared, a prompt to zoom in.
//
// Your location is an extra, never asked for: the locate button on the map, or
// a right click ("Set my location here"). With it each row says how far and
// which way, nearest first, and "Signal estimate" says how well each would be
// heard and shades where the one pointed at reaches. Only a location rounded
// to ~3 km is sent to the directory, and only for the estimate; distances are
// worked out here. A click on a tower rings every tower of its system (a
// system can have many). Where the map is and every choice are in the URL.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FeatureCollection, Point } from "geojson";
import { AddButton } from "./Add.tsx";
import { dist, get, nameOf, titleCase, TYPE, type MapSite, type NearSystem } from "./api.ts";
import { KIND_LABEL, licensedShown, TypeBadge, TypeFilter, typesOf, typesParam, typesValue, withQuery, ALL_TYPES, type LicensedKind } from "./filters.tsx";
import { MapView, sitePoints, type Picked, type View } from "./MapView.tsx";
import { best, coverage, distanceKm, level, LEVELS } from "./reception.ts";
import { CloseButton } from "./Page.tsx";
import { go, Link, setHere } from "./router.tsx";
import { licensedId } from "../../src/ids.ts";

const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
/** The lower 48, fitted beside the panel. */
const US: View = { center: [39.5, -97.5], zoom: 3.4, fit: [-124.8, 24.5, -66.9, 49.4] };
/** Below this zoom the panel counts; above it, it lists the shared systems in view. */
const IN_VIEW_ZOOM = 6;
/** And from this zoom, the licensed ones (there are far more of them). */
const LICENSED_ZOOM = 8;
/** The zoom "where I am" opens at: a metro area. */
const HERE_ZOOM = 9.5;
/** How far the signal estimate looks. */
const RECEPTION_KM = 100;
/** The most rows of licensed systems listed. */
const MOST = 50;

interface StateRow { state: string; name: string; systems: number; byType: Record<string, number> }
interface Statewide { id: string; name: string; type: string; licensee: string; callSigns: string[]; serviceDesc: string; shared: boolean }
interface Licensed { callSign: string; licensee: string; serviceDesc: string; lat: number; lon: number; stationClass: string; frequencies: number; kind: LicensedKind }

/** "38.9072, -77.0369" (as a map copies it): a point, or null. */
export const latLon = (s: string | null): [number, number] | null => {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(s ?? "");
  return m && Math.abs(+m[1]) <= 90 && Math.abs(+m[2]) <= 180 ? [+m[1], +m[2]] : null;
};
const fmt = (p: [number, number]) => `${p[0].toFixed(4)},${p[1].toFixed(4)}`;
const bearingTo = (a: [number, number], b: [number, number]) => {
  const r = (d: number) => (d * Math.PI) / 180;
  const y = Math.sin(r(b[1] - a[1])) * Math.cos(r(b[0]));
  const x = Math.cos(r(a[0])) * Math.sin(r(b[0])) - Math.sin(r(a[0])) * Math.cos(r(b[0])) * Math.cos(r(b[1] - a[1]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
};
/** How far and which way the nearest of `points` is from `me`. */
const nearest = (me: [number, number], points: [number, number][]): { km: number; dir: string } | null => {
  let km = Infinity;
  let to: [number, number] | null = null;
  for (const p of points) {
    const d = distanceKm(me, p);
    if (d < km) [km, to] = [d, p];
  }
  return to ? { km, dir: COMPASS[Math.round(bearingTo(me, to) / 22.5) % 16] } : null;
};
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const wide = () => typeof innerWidth === "number" && innerWidth > 760;

/** The view that shows a state: its counties' box (the site's file of them), clear of the panel. */
async function stateView(st: string): Promise<View | null> {
  const r = await fetch(`/directory/geo/states/${st}.json`);
  if (!r.ok) return null;
  const j = (await r.json()) as { features: { geometry: { coordinates: unknown } }[] };
  let [w, s, e, n] = [180, 90, -180, -90];
  const walk = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === "number") {
      // (Alaska's last islands are past the date line: left out, or its box is the world's.)
      if (c[0] > 0) return;
      [w, s, e, n] = [Math.min(w, c[0]), Math.min(s, c[1]), Math.max(e, c[0]), Math.max(n, c[1])];
    } else c.forEach(walk);
  };
  for (const f of j.features) walk(f.geometry.coordinates);
  if (w > e) return null;
  const lat = (s + n) / 2;
  const [pw, ph] = [Math.max(320, innerWidth - (wide() ? 420 : 40)), Math.max(240, (wide() ? innerHeight : innerHeight * 0.5) - 120)];
  const zoom = Math.round(Math.min(Math.log2((pw * 360) / (512 * (e - w))), Math.log2((ph * 360 * Math.cos((lat * Math.PI) / 180)) / (512 * (n - s))), 11) * 10) / 10;
  // (Its middle, moved right by half the panel's width.)
  const shift = wide() ? (190 * 360) / (512 * 2 ** zoom) : 0;
  return { center: [lat, (w + e) / 2 - shift], zoom };
}

export function ExplorePage(props: { query: URLSearchParams }) {
  const q = props.query;
  const types = typesOf(q);
  const allTypes = types.length === ALL_TYPES.length;
  const mode: "shared" | "licensed" = q.get("licensed") === "1" ? "licensed" : "shared";
  const reception = q.get("reception") === "1";
  // (An older "near me" link had your location as `at`, with a radius.)
  const me = latLon(q.get("me")) ?? (q.get("radius") ? latLon(q.get("at")) : null);
  const at = latLon(q.get("at"));
  const z = Number(q.get("z"));
  const view: View = at ? { center: at, zoom: Number.isFinite(z) && z > 0 ? z : me ? HERE_ZOOM : 6 } : me ? { center: me, zoom: HERE_ZOOM } : US;
  const selected = q.get("sel");
  const license = q.get("lic");
  const set = (changes: Record<string, string | null>, replace = true) => go(withQuery("/", q, changes), replace);
  // The way back here, from a page it opens: the map, as it is then (its view and selection are in its address).
  setHere([], "Map");

  const [sites, setSites] = useState<MapSite[] | null>(null);
  const [counties, setCounties] = useState<Record<string, number>>({});
  const [states, setStates] = useState<StateRow[] | null>(null);
  const [near, setNear] = useState<NearSystem[] | null>(null);
  const [bounds, setBounds] = useState<[number, number, number, number] | null>(null);
  const [zoom, setZoom] = useState(view.zoom);
  const [hover, setHover] = useState<string | null>(null);
  const [hoverLicense, setHoverLicense] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const [filterOpen, setFilterOpen] = useState(!allTypes);
  // On a phone the panel is a sheet at the bottom: closed, it's the switch and what's picked.
  const [sheet, setSheet] = useState(false);

  // Everything on the map (of these types), and the counts zoomed out.
  useEffect(() => {
    const t = typesParam(types);
    get<{ sites: MapSite[] }>(`/map/sites${t ? `?${t}` : ""}`).then((r) => setSites(r.sites), (e) => setError(String(e.message ?? e)));
    get<{ counties: Record<string, number> }>(`/map/counties${t ? `?${t}` : ""}`).then((r) => setCounties(r.counties), () => {});
    get<{ states: StateRow[] }>(`/places${t ? `?${t}` : ""}`).then((r) => setStates(r.states), () => {});
  }, [types.join(",")]);

  // The signal estimate: the systems in reach of you, with their transmitters' power and height. Your location
  // rounded to ~3 km is all the directory is told, and only when the estimate is asked for.
  useEffect(() => {
    setNear(null);
    if (!me || !reception) return;
    const [lat, lon] = [Math.round(me[0] / 0.03) * 0.03, Math.round(me[1] / 0.03) * 0.03].map((v) => v.toFixed(2));
    const t = typesParam(types);
    get<{ systems: NearSystem[] }>(`/nearby?lat=${lat}&lon=${lon}&coarse=1&radiusKm=${RECEPTION_KM}${t ? `&${t}` : ""}`).then((r) => setNear(r.systems), (e) => setError(String(e.message ?? e)));
  }, [me?.[0], me?.[1], reception, types.join(",")]);

  // The state the map's centre is in (zoomed in on one): its statewide systems. Rounded to ~25 km, all the directory is told.
  const focusAt = zoom >= IN_VIEW_ZOOM && bounds ? ([(bounds[1] + bounds[3]) / 2, (bounds[0] + bounds[2]) / 2] as [number, number]) : null;
  const [lat4, lon4] = focusAt ? focusAt.map((v) => (Math.round(v * 4) / 4).toFixed(2)) : [null, null];
  const [statewide, setStatewide] = useState<{ state: string | null; name: string | null; systems: Statewide[] } | null>(null);
  useEffect(() => {
    if (lat4 === null) return setStatewide(null);
    let gone = false;
    const t = typesParam(types);
    get<{ state: string | null; name: string | null; systems: Statewide[] }>(`/statewide?lat=${lat4}&lon=${lon4}${t ? `&${t}` : ""}`).then((r) => !gone && setStatewide(r), () => {});
    return () => {
      gone = true;
    };
  }, [lat4, lon4, types.join(",")]);

  // Each shared system, whole: its name, its towers, and (with your location) how far its nearest one is.
  const systems = useMemo(() => {
    const by = new Map<string, { system: string; name: string; licensee: string; type: string; stale: boolean; sites: number; at: [number, number][] }>();
    for (const x of sites ?? []) {
      const v = by.get(x.system) ?? { system: x.system, name: x.name, licensee: x.licensee, type: x.type, stale: x.stale, sites: 0, at: [] };
      v.sites++;
      v.at.push(...x.at);
      by.set(x.system, v);
    }
    return by;
  }, [sites]);
  const dbm = useMemo(() => new Map((me && near ? near : []).map((s) => [s.id, best(s.transmitters, me!)])), [near, me?.[0], me?.[1]]);

  // The shared systems in view: each once, however many of its towers are. Nearest first (or best heard) with your
  // location, else the one with the most towers here.
  const inView = useMemo(() => {
    if (!bounds) return [];
    const [w, s, e, n] = bounds;
    const rows = [];
    for (const v of systems.values()) {
      const towers = v.at.filter(([lat, lon]) => lat >= s && lat <= n && lon >= w && lon <= e).length;
      if (towers) rows.push({ ...v, towers, from: me ? nearest(me, v.at) : null, dbm: dbm.get(v.system) });
    }
    return rows.sort((a, b) =>
      me && reception && (a.dbm ?? -Infinity) !== (b.dbm ?? -Infinity) ? (b.dbm ?? -Infinity) - (a.dbm ?? -Infinity) : me ? (a.from?.km ?? Infinity) - (b.from?.km ?? Infinity) : b.towers - a.towers || a.name.localeCompare(b.name),
    );
  }, [systems, bounds, me?.[0], me?.[1], reception, dbm]);

  // The licensed layer: the site's files by 1° cell (made per FCC refresh), the shared call signs left out. Read in
  // either mode (they're files, kept at the edge), so the switch can say how many there are here.
  const [licensed, setLicensed] = useState<Licensed[]>([]);
  const cellCache = useRef(new Map<string, Promise<Licensed[]>>());
  const known = useRef<{ cells: Set<string>; shared: Set<string> } | null>(null);
  const [licensedRead, setLicensedRead] = useState(false);
  useEffect(() => {
    if (!bounds || zoom < LICENSED_ZOOM) {
      setLicensedRead(false);
      return setLicensed([]);
    }
    let gone = false;
    (async () => {
      known.current ??= await Promise.all([
        fetch("/directory/geo/licensed/index.json").then((r) => (r.ok ? r.json() : { cells: [] })) as Promise<{ cells: string[] }>,
        get<{ callSigns: string[] }>("/map/callsigns"),
      ]).then(([i, c]) => ({ cells: new Set(i.cells), shared: new Set(c.callSigns) }));
      const k = known.current!;
      const [w, s, e, n] = bounds;
      const want: string[] = [];
      for (let lat = Math.floor(s); lat <= Math.floor(n); lat++) for (let lon = Math.floor(w); lon <= Math.floor(e); lon++) if (k.cells.has(`${lat}_${lon}`)) want.push(`${lat}_${lon}`);
      const got = await Promise.all(
        want.slice(0, 40).map((c) => {
          let p = cellCache.current.get(c);
          if (!p) {
            p = fetch(`/directory/geo/licensed/${c}.json`)
              .then((r) => r.json() as Promise<{ spots: [string, string, string, number, number, string, number, LicensedKind?][] }>)
              .then((j) => j.spots.map(([callSign, licensee, serviceDesc, lat, lon, stationClass, frequencies, kind]) => ({ callSign, licensee, serviceDesc, lat, lon, stationClass, frequencies, kind: kind ?? "" })));
            cellCache.current.set(c, p);
          }
          return p;
        }),
      );
      if (gone) return;
      setLicensed(got.flat().filter((l) => !k.shared.has(l.callSign) && l.lat >= s && l.lat <= n && l.lon >= w && l.lon <= e));
      setLicensedRead(true);
    })().catch(() => {});
    return () => {
      gone = true;
    };
  }, [bounds, zoom]);

  // Licensed systems the type filter shows, in view by licence (each once, with its towers).
  const shownLicensed = useMemo(() => licensed.filter((l) => licensedShown(l.kind, types)), [licensed, types.join(",")]);
  const licensedInView = useMemo(() => {
    const by = new Map<string, { callSign: string; licensee: string; kind: LicensedKind; serviceDesc: string; towers: number; at: [number, number][] }>();
    for (const l of shownLicensed) {
      const v = by.get(l.callSign) ?? { callSign: l.callSign, licensee: l.licensee, kind: l.kind, serviceDesc: l.serviceDesc, towers: 0, at: [] };
      v.towers++;
      v.at.push([l.lat, l.lon]);
      by.set(l.callSign, v);
    }
    return [...by.values()]
      .map((v) => ({ ...v, from: me ? nearest(me, v.at) : null }))
      .sort((a, b) => (me ? (a.from?.km ?? Infinity) - (b.from?.km ?? Infinity) : b.towers - a.towers || a.licensee.localeCompare(b.licensee)));
  }, [shownLicensed, me?.[0], me?.[1]]);

  // Statewide systems (licensed with no sites listed, so the map can't place them): the shared ones not already
  // listed by their towers, and the ones no one has shared.
  const listed = new Set(inView.map((s) => s.system));
  const statewideShared = (statewide?.systems ?? []).filter((s) => s.shared && !listed.has(s.id));
  const statewideLicensed = (statewide?.systems ?? []).filter((s) => !s.shared);

  const focus = selected ?? hover ?? null;
  const layers = useMemo(() => {
    const lic: FeatureCollection<Point> = { type: "FeatureCollection", features: (mode === "licensed" ? shownLicensed : []).map((l) => ({ type: "Feature", properties: { ...l }, geometry: { type: "Point", coordinates: [l.lon, l.lat] } })) };
    const sel = me && reception ? near?.find((r) => r.id === focus) : null;
    return { counties, sites: sitePoints(sites ?? []), licensed: lic, me, reach: sel ? coverage(sel.transmitters) : undefined };
  }, [sites, counties, shownLicensed, mode, me?.[0], me?.[1], reception, focus, near]);

  const onMove = (v: View, b: [number, number, number, number]) => {
    setBounds(b);
    setZoom(v.zoom);
    set({ at: `${v.center[0]},${v.center[1]}`, z: String(v.zoom) });
  };
  const flyTo = (p: [number, number], toZoom: number) => set({ at: fmt(p), z: String(toZoom) }, false);
  const onPick = (p: Picked) => {
    if (p.kind === "site") set({ sel: String(p.props.system), lic: null });
    else if (p.kind === "licensed") set({ lic: String(p.props.callSign), sel: null });
    // A shaded county, from far out: in to it. Anywhere else that's nothing: what was picked is let go.
    else if (p.kind === "county" && zoom < 7) flyTo(p.lngLat, Math.max(8.5, Math.min(zoom + 3, 9.5)));
    else if (selected || license) set({ sel: null, lic: null });
  };

  /** Your browser's location: the map goes there, and rows say how far they are (`estimate`: and how well heard). */
  const locate = (estimate = false) => {
    setError(null);
    if (!("geolocation" in navigator)) return setError("This browser can't tell where it is. Right-click the map where you are instead.");
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (p) => {
        setLocating(false);
        const at: [number, number] = [p.coords.latitude, p.coords.longitude];
        set({ me: fmt(at), at: fmt(at), z: String(Math.max(zoom, HERE_ZOOM)), ...(estimate ? { reception: "1" } : {}), radius: null }, false);
      },
      () => {
        setLocating(false);
        setError("Couldn't get your location. Right-click the map where you are instead.");
      },
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 600_000 },
    );
  };
  const toState = async (st: string) => {
    const v = await stateView(st).catch(() => null);
    if (v) flyTo(v.center, v.zoom);
    else go(withQuery(`/browse/${st}`, new URLSearchParams(), { types: typesValue(types) }));
  };

  const sel = selected ? systems.get(selected) : undefined;
  const selFrom = sel && me ? nearest(me, sel.at) : null;
  const selDbm = selected ? dbm.get(selected) : undefined;
  const lic = license ? licensed.filter((l) => l.callSign === license) : [];
  const total = systems.size;
  const sharedCount = zoom >= IN_VIEW_ZOOM ? inView.length + statewideShared.length : sites ? total : null;
  const licensedCount = zoom >= LICENSED_ZOOM && licensedRead ? licensedInView.length + statewideLicensed.length : null;
  const signal = (v: number | undefined) => (me && reception && v !== undefined ? <span className={`level level-${level(v).toLowerCase()}`}>{level(v)}</span> : null);
  const away = (f: { km: number; dir: string } | null) => (f ? <span>{dist(f.km)} {f.dir}</span> : null);

  return (
    <div className="map-page">
      <MapView
        className="map-full"
        label="Map of shared systems"
        view={view}
        layers={layers}
        selected={focus}
        selectedLicense={license ?? hoverLicense}
        dimSites={mode === "licensed"}
        onMove={onMove}
        onPick={onPick}
        pointAction={{ label: "Set my location here", run: (p) => set({ me: fmt(p), radius: null }, false) }}
      />
      <button type="button" className={`map-locate${me ? " on" : ""}`} onClick={() => locate()} disabled={locating} title={me ? "Go back to your location" : "Go to my location"} aria-label="Go to my location">
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r="5.2" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <circle cx="10" cy="10" r="2" fill="currentColor" />
          <path d="M10 1.5v3M10 15.5v3M1.5 10h3M15.5 10h3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      </button>
      <aside className={`map-panel${sheet ? " open" : ""}`}>
        <button type="button" className="sheet-handle" aria-expanded={sheet} aria-label={sheet ? "Show less" : "Show the list"} onClick={() => setSheet(!sheet)} />
        <div className="modes" role="tablist" aria-label="What to look for">
          <button type="button" role="tab" aria-selected={mode === "shared"} className={`mode${mode === "shared" ? " on" : ""}`} onClick={() => set({ licensed: null, lic: null })}>
            <span className="mode-top">
              <span className="dot" aria-hidden="true" />
              <b>Shared</b>
              {sharedCount !== null && <span className="mode-n">{sharedCount.toLocaleString()}</span>}
            </span>
            <span className="mode-sub">Ready to add</span>
          </button>
          <button type="button" role="tab" aria-selected={mode === "licensed"} className={`mode${mode === "licensed" ? " on" : ""}`} onClick={() => set({ licensed: "1" })}>
            <span className="mode-top">
              <span className="ring" aria-hidden="true" />
              <b>Not shared yet</b>
              {licensedCount !== null && <span className="mode-n">{licensedCount.toLocaleString()}</span>}
            </span>
            <span className="mode-sub">Be the first to record one</span>
          </button>
        </div>
        {error && <div className="banner bad">{error}</div>}

        {selected && (
          <div className="card picked">
            <div className="picked-head">
              <Link to={`/systems/${selected}`} className="picked-title">
                {sel ? nameOf(sel) : "Shared system"}
              </Link>
              <CloseButton onClick={() => set({ sel: null })} label="Clear the selection" />
            </div>
            {sel && (
              <div className="facts">
                <TypeBadge type={sel.type} />
                <span>{plural(sel.at.length, "tower")}</span>
                {away(selFrom)}
                {signal(selDbm)}
              </div>
            )}
            <div className="row">
              <AddButton id={selected} name={sel ? nameOf(sel) : "this system"} />
              <Link to={`/systems/${selected}`} className="picked-more">
                Details
              </Link>
            </div>
          </div>
        )}
        {license && (
          <div className="card picked licensed">
            <div className="picked-head">
              <Link to={`/systems/${licensedId(license)}`} className="picked-title">
                {titleCase(lic[0]?.licensee ?? "") || license}
              </Link>
              <CloseButton onClick={() => set({ lic: null })} label="Clear the selection" />
            </div>
            <div className="facts">
              {lic[0] && (
                <span className="kind-badge" data-kind={lic[0].kind}>
                  {KIND_LABEL[lic[0].kind]}
                </span>
              )}
              <span className="mono">{license}</span>
              {lic.length > 0 && <span>{plural(lic.length, "tower")} here</span>}
              {away(me && lic.length ? nearest(me, lic.map((l) => [l.lat, l.lon])) : null)}
            </div>
            <p className="picked-note">Nobody has shared this one. Add it, and Trunk Recorder Pro looks for it on its licensed frequencies.</p>
            <div className="row">
              <AddButton id={licensedId(license)} name={titleCase(lic[0]?.licensee ?? "") || license} licensed />
              <Link to={`/systems/${licensedId(license)}`} className="picked-more">
                Details
              </Link>
            </div>
          </div>
        )}

        <div className="sheet-more stack">
          <div className="row tools">
            <button type="button" className={`chip${filterOpen || !allTypes ? " on" : ""}`} aria-expanded={filterOpen} onClick={() => setFilterOpen(!filterOpen)}>
              {allTypes ? "All types" : types.map((t) => TYPE[t] ?? t).join(", ")} <span aria-hidden="true">▾</span>
            </button>
            <button
              type="button"
              className={`chip${reception && me ? " on" : ""}`}
              aria-pressed={!!(reception && me)}
              disabled={locating}
              title="How well you'd hear each system from where you are"
              onClick={() => (reception && me ? set({ reception: null }) : me ? set({ reception: "1" }) : locate(true))}
            >
              {locating ? "Finding you…" : "Signal estimate"}
            </button>
          </div>
          {filterOpen && <TypeFilter types={types} onChange={(t) => set({ types: typesValue(t) })} />}
          {me && (
            <div className="here">
              <span className="here-dot" aria-hidden="true" />
              <span>{reception ? "Signal and distance" : "Distance"} from your location, nearest first</span>
              <button type="button" className="linkish" onClick={() => set({ me: null, reception: null, radius: null })}>
                Clear
              </button>
            </div>
          )}
          {me && reception && (
            <div className="levels" title={LEVELS.map((l) => `${l.name}: ${l.min} dBm or more`).join(" · ")}>
              {LEVELS.map((l) => (
                <span key={l.name} className={`level level-${l.name.toLowerCase()}`}>
                  {l.name}
                </span>
              ))}
              <span className="muted">A rough guide: hills and walls aren't counted.</span>
            </div>
          )}

          {mode === "shared" && zoom < IN_VIEW_ZOOM && (
            <section className="stack">
              <div className="overview">
                <div className="big-n">{sites ? total.toLocaleString() : "…"}</div>
                <div className="big-label">shared systems on the map</div>
                <p>
                  Zoom in to list what's there, search for a place, or{" "}
                  <button type="button" className="linkish" onClick={() => locate()}>
                    go to where you are
                  </button>
                  .
                </p>
              </div>
              {states && states.length > 0 && (
                <>
                  <h2>Jump to a state</h2>
                  <ul className="state-list">
                    {states.map((s) => (
                      <li key={s.state}>
                        <button type="button" onClick={() => toState(s.state)}>
                          <span>{s.name}</span>
                          <span className="state-n">{s.systems}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}

          {mode === "shared" && zoom >= IN_VIEW_ZOOM && (
            <section className="stack">
              {sites && !inView.length && !statewideShared.length && (
                <div className="overview">
                  <p className="empty">Nobody has shared a system here yet.</p>
                  <button type="button" className="btn primary" onClick={() => set({ licensed: "1" })}>
                    See what's licensed here
                  </button>
                </div>
              )}
              <ul className="cards">
                {inView.map((s) => (
                  <Row
                    key={s.system}
                    to={`/systems/${s.system}`}
                    title={nameOf(s)}
                    focus={focus === s.system}
                    onHover={(on) => setHover(on ? s.system : null)}
                    add={<AddButton id={s.system} name={nameOf(s)} compact />}
                  >
                    <TypeBadge type={s.type} />
                    {away(s.from)}
                    <span>{plural(s.towers, "tower")} here</span>
                    {signal(s.dbm)}
                    {s.stale && <span>quiet for a month</span>}
                  </Row>
                ))}
              </ul>
              {statewideShared.length > 0 && (
                <>
                  <h2 title="Licensed across the state with no sites listed, so not on the map until their sites are shared">Statewide in {statewide?.name}</h2>
                  <ul className="cards">
                    {statewideShared.map((s) => (
                      <Row key={s.id} to={`/systems/${s.id}`} title={nameOf(s)} focus={focus === s.id} onHover={(on) => setHover(on ? s.id : null)} add={<AddButton id={s.id} name={nameOf(s)} compact />}>
                        <TypeBadge type={s.type} />
                        <span className="mono">{s.callSigns.join(", ")}</span>
                      </Row>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}

          {mode === "licensed" && zoom < LICENSED_ZOOM && (
            <div className="overview">
              <div className="big-label">Zoom in to see them</div>
              <p>Every trunked system with an FCC license that nobody has shared yet. There are thousands, so they show once the map is down to a few counties.</p>
              <div className="row">
                {bounds && (
                  <button type="button" className="btn primary" onClick={() => flyTo([(bounds[1] + bounds[3]) / 2, (bounds[0] + bounds[2]) / 2], 8.5)}>
                    Zoom in here
                  </button>
                )}
                <button type="button" className="btn" onClick={() => locate()} disabled={locating}>
                  Go to my location
                </button>
              </div>
            </div>
          )}

          {mode === "licensed" && zoom >= LICENSED_ZOOM && (
            <section className="stack">
              {licensedRead && !licensedInView.length && !statewideLicensed.length && (
                <div className="overview">
                  <p className="empty">{allTypes ? "Nothing here is waiting to be shared." : "Nothing of these types here is waiting to be shared."}</p>
                </div>
              )}
              {!licensedRead && <p className="muted">Loading…</p>}
              <ul className="cards">
                {licensedInView.slice(0, MOST).map((l) => (
                  <Row
                    key={l.callSign}
                    to={`/systems/${licensedId(l.callSign)}`}
                    title={titleCase(l.licensee) || l.callSign}
                    focus={license === l.callSign}
                    licensed
                    onHover={(on) => setHoverLicense(on ? l.callSign : null)}
                    add={<AddButton id={licensedId(l.callSign)} name={titleCase(l.licensee) || l.callSign} licensed compact />}
                  >
                    <span className="kind-badge" data-kind={l.kind}>
                      {KIND_LABEL[l.kind]}
                    </span>
                    {away(l.from)}
                    <span>{plural(l.towers, "tower")} here</span>
                    <span className="mono">{l.callSign}</span>
                  </Row>
                ))}
              </ul>
              {licensedInView.length > MOST && <p className="muted">And {(licensedInView.length - MOST).toLocaleString()} more. Zoom in to list them.</p>}
              {statewideLicensed.length > 0 && (
                <>
                  <h2 title="Licensed across the state with no sites listed: nothing to add until someone shares its sites">Statewide in {statewide?.name}</h2>
                  <ul className="cards">
                    {statewideLicensed.map((s) => (
                      <Row key={s.id} to={`/systems/${s.id}`} title={nameOf(s)} licensed>
                        <span className="mono">{s.callSigns.join(", ")}</span>
                        <span>no sites on its license</span>
                      </Row>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}
        </div>
      </aside>
    </div>
  );
}

/** A system in the list: all of it opens its page, its Add button adds it. */
function Row(props: { to: string; title: string; focus?: boolean; licensed?: boolean; onHover?: (on: boolean) => void; add?: ReactNode; children: ReactNode }) {
  return (
    <li
      className={`card click sys-row${props.licensed ? " licensed" : ""}${props.focus ? " focus" : ""}`}
      onMouseEnter={() => props.onHover?.(true)}
      onMouseLeave={() => props.onHover?.(false)}
      // (Its link and its button are their own clicks.)
      onClick={(e) => !(e.target as HTMLElement).closest("a, button") && go(props.to)}
    >
      <div className="sys-main">
        <Link to={props.to} className="card-title">
          {props.title}
        </Link>
        <div className="facts">{props.children}</div>
      </div>
      {props.add}
    </li>
  );
}
