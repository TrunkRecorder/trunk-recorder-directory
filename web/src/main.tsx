// The directory's website: what you can hear from where you are, every shared
// system on a map, by state, county and city, and search; a system's page
// (sites, talkgroups, licenses, history), and adding it to Trunk Recorder Pro.

import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { BrowsePage } from "./Browse.tsx";
import { ChangesetPage } from "./Changeset.tsx";
import { get, titleCase, type PlaceHit, type SearchHit } from "./api.ts";
import { ExplorePage, latLon } from "./Explore.tsx";
import { withQuery } from "./filters.tsx";
import { PlanPage } from "./Plan.tsx";
import { go, Link, useRoute } from "./router.tsx";
import { placeOnMap, SearchPage } from "./Search.tsx";
import { SystemPage } from "./System.tsx";
import { forceTheme, setPref, useTheme, type ThemePref } from "./theme.ts";
import { TourPage } from "./Tour.tsx";
import "./style.css";

/** The site's mark, as the landing page has it (trunkrecorder.pro). */
function Mark() {
  return (
    <svg className="mark" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="7" fill="#0d1117" />
      <path d="M6 22 L11 12 L16 19 L21 8 L26 22" stroke="#3fb6ff" strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Redirect(props: { to: string }) {
  useEffect(() => go(props.to, true), []);
  return null;
}

function ThemeSwitch() {
  const { pref } = useTheme();
  return (
    <select className="theme" value={pref} onChange={(e) => setPref(e.target.value as ThemePref)} aria-label="Theme">
      <option value="system">Auto</option>
      <option value="light">Light</option>
      <option value="dark">Dark</option>
    </select>
  );
}

/**
 * The one search box: a place (a city, a county, a ZIP code, coordinates) moves the map there; a system (its name, a
 * call sign, a frequency) opens it. One answer is taken straight away; several are listed under the box to pick from.
 * `mapQuery`: the map's choices as they are, when the map is the page (kept as it moves).
 */
function SearchBox(props: { q: string; mapQuery: URLSearchParams | null }) {
  const [text, setText] = useState(props.q);
  const [found, setFound] = useState<{ q: string; places: PlaceHit[]; systems: [string, SearchHit][] } | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!found) return;
    const out = (e: Event) => !box.current?.contains(e.target as Node) && setFound(null);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setFound(null);
    addEventListener("pointerdown", out);
    addEventListener("keydown", key);
    return () => {
      removeEventListener("pointerdown", out);
      removeEventListener("keydown", key);
    };
  }, [found]);
  const toMap = (to: string) => {
    setFound(null);
    const u = new URLSearchParams(to.slice(to.indexOf("?")));
    go(withQuery("/", props.mapQuery ?? new URLSearchParams(), { at: u.get("at"), z: u.get("z"), sel: null, lic: null }));
  };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = text.trim();
    if (!q) return;
    const p = latLon(q);
    if (p) return toMap(`/?at=${p[0]},${p[1]}&z=10.5`);
    setBusy(true);
    const r = await get<{ hits: SearchHit[]; places: PlaceHit[] }>(`/search?q=${encodeURIComponent(q)}`).catch(() => null);
    setBusy(false);
    if (!r) return go(`/search?q=${encodeURIComponent(q)}`);
    const places = (r.places ?? []).filter((x) => x.lat != null && x.lon != null);
    const systems = [...new Map(r.hits.map((h) => [h.systemId, h])).entries()];
    if (places.length === 1 && !systems.length) return toMap(placeOnMap(places[0]));
    if (systems.length === 1 && !places.length) return setFound(null), go(`/systems/${systems[0][0]}`);
    setFound({ q, places, systems });
  };
  return (
    <form className="top-search" role="search" ref={box} onSubmit={submit}>
      <svg className="top-search-icon" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
      <input value={text} onChange={(e) => setText(e.target.value)} onFocus={(e) => e.target.select()} placeholder="Search a city, ZIP code, system or call sign" aria-label="Search the directory" />
      {busy && <span className="top-search-busy muted small">Searching…</span>}
      {found && (
        <div className="found">
          {!found.places.length && !found.systems.length && <p className="muted">Nothing found for “{found.q}”. Try a city and state, a ZIP code, or a call sign.</p>}
          {found.places.length > 0 && (
            <>
              <h5>Go to a place</h5>
              {found.places.slice(0, 5).map((p) => (
                <button type="button" key={p.geoid} onClick={() => toMap(placeOnMap(p))}>
                  <b>{p.kind === "zip" || !p.state ? p.name : `${p.name}, ${p.state}`}</b>
                  {p.transmitters > 0 && <span className="muted">{p.transmitters} towers shared</span>}
                </button>
              ))}
            </>
          )}
          {found.systems.length > 0 && (
            <>
              <h5>Systems</h5>
              {found.systems.slice(0, 6).map(([id, h]) => (
                <button type="button" key={id} onClick={() => (setFound(null), go(`/systems/${id}`))}>
                  <b>{titleCase(h.systemName) || "Unnamed system"}</b>
                  {h.kind !== "system" && <span className="muted">{h.label}</span>}
                </button>
              ))}
            </>
          )}
          {found.systems.length > 6 && (
            <button type="button" className="found-all" onClick={() => (setFound(null), go(`/search?q=${encodeURIComponent(found.q)}`))}>
              All {found.systems.length} systems
            </button>
          )}
        </div>
      )}
    </form>
  );
}

function App() {
  const { path, query } = useRoute();
  // A page for another page to show (the landing page's map): no header or footer.
  if (path === "/embed/tour") return <TourPage />;
  let page: React.ReactNode;
  let m: RegExpExecArray | null;
  let wide = false;
  if ((m = /^\/systems\/((?:sys|fcc)_[0-9a-z]+)(?:\/(talkgroups|sites|licenses|history|sdrs))?$/.exec(path))) page = <SystemPage id={m[1]} tab={(m[2] as never) ?? "sites"} query={query} />;
  else if ((m = /^\/changesets\/(cs_[0-9a-z]+)$/.exec(path))) page = <ChangesetPage id={m[1]} />;
  // (The map was /map: it's the home page now, its links still work.)
  else if (path === "/map") page = <Redirect to={`/${location.search}`} />;
  else if (path.startsWith("/browse")) page = <BrowsePage path={path} query={query} />;
  else if (path === "/plan") page = <PlanPage query={query} />;
  else if (path === "/search") page = <SearchPage key={query.get("q") ?? ""} query={query} />;
  else [page, wide] = [<ExplorePage query={query} />, true];
  const nav = (to: string, label: string, on: boolean) => (
    <Link to={to} className={`nav${on ? " on" : ""}`}>
      {label}
    </Link>
  );
  return (
    <>
      <header className="top">
        <div className="top-inner">
          <a href="/" className="brand" aria-label="Trunk Recorder Pro home">
            <Mark />
            <span className="brand-name">Trunk Recorder Pro</span>
          </a>
          <span className="brand-sep" aria-hidden="true">/</span>
          <Link to="/" className="brand-sub">
            Directory
          </Link>
          <nav className="navs" aria-label="Views">
            {nav("/", "Map", path === "/" || path === "/map")}
            {nav("/browse", "Browse", path.startsWith("/browse"))}
          </nav>
          <SearchBox key={path === "/search" ? (query.get("q") ?? "") : ""} q={path === "/search" ? (query.get("q") ?? "") : ""} mapQuery={path === "/" ? query : null} />
          <ThemeSwitch />
          <a className="btn primary top-cta" href="/#install">
            Get Trunk Recorder Pro
          </a>
        </div>
      </header>
      <main className={wide ? "wide" : ""}>{page}</main>
      {!wide && (
        <footer className="foot">
          <div className="foot-inner">
            <div className="foot-brand">
              <a href="/" className="brand">
                <Mark />
                <span>Trunk Recorder Pro</span>
              </a>
              <p className="muted small">
                Shared by Trunk Recorder Pro users from what their radios decode. Licenses from the FCC, places from the Census Bureau (public domain); map © OpenStreetMap contributors. Nothing here comes from RadioReference.
              </p>
            </div>
            <div className="foot-links">
              <div>
                <h5>Directory</h5>
                <Link to="/">Map</Link>
                <Link to="/browse">Browse by place</Link>
                <Link to="/plan">Plan SDRs</Link>
                <a href="https://github.com/TrunkRecorder/trunk-recorder-directory#the-api">API</a>
              </div>
              <div>
                <h5>Trunk Recorder Pro</h5>
                <a href="/">Home</a>
                <a href="/#install">Install</a>
                <a href="/app/">Web app</a>
                <a href="https://github.com/TrunkRecorder/trunk-recorder-pro">Source code</a>
              </div>
            </div>
          </div>
        </footer>
      )}
    </>
  );
}

// The embedded map is shown as the page around it is (?theme=), whatever this browser chose for the directory.
if (location.pathname.startsWith("/directory/embed/")) {
  const t = new URLSearchParams(location.search).get("theme");
  if (t === "light" || t === "dark") forceTheme(t);
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
