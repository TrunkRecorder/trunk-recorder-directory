// The SDRs several systems take together: each system with its sites to tick,
// adding another (searched for, or one near those here), and one plan for all
// their channels (Sdrs.tsx). The plan is the URL (plan.ts), so it can be kept
// or sent. Where you are is never in it: said with a click or by searching for
// a place, it orders the systems offered and picks the site each starts from,
// here in the browser.

import { useEffect, useMemo, useRef, useState } from "react";
import { AddButton } from "./Add.tsx";
import { dist, get, nameOf, NotFound, siteLabel, titleCase, type MapSite, type PlaceHit, type SearchHit, type SystemView } from "./api.ts";
import { KIND_LABEL, TypeBadge } from "./filters.tsx";
import { choosableSites, kmFrom, MOST_SYSTEMS, planFor, plannedChannels, planPath, readPlan, settle, siteAt, type Planned, type Settings } from "./plan.ts";
import { CloseButton, Page } from "./Page.tsx";
import { go, Link } from "./router.tsx";
import { SdrPlan, SiteChips, type Owners } from "./Sdrs.tsx";

/** How far a system can be to be offered as near, and how many are. */
const NEAR_KM = 80;
const OFFERED = 8;

interface Near {
  at: [number, number];
  label: string;
}

export function PlanPage(props: { query: URLSearchParams }) {
  const { systems, settings } = readPlan(props.query);
  const [read, setRead] = useState<Record<string, SystemView | { error: string }>>({});
  const asked = useRef(new Set<string>());
  const [near, setNear] = useState<Near | null>(null);
  const show = (s: Planned[], to: Settings = settings) => go(planPath(s, to), true);
  const viewOf = (id: string) => {
    const r = read[id];
    return r && !("error" in r) ? r : undefined;
  };
  const ids = systems.map((s) => s.id).join(",");

  useEffect(() => {
    for (const { id } of systems) {
      if (asked.current.has(id)) continue;
      asked.current.add(id);
      get<SystemView>(`/systems/${id}`).then(
        // (Merged into another: known by both IDs, till settle() has the plan say the new one.)
        (s) => (asked.current.add(s.id), setRead((r) => ({ ...r, [id]: s, [s.id]: s }))),
        (e) => setRead((r) => ({ ...r, [id]: { error: e instanceof NotFound ? "There's no such system." : String(e.message ?? e) } })),
      );
    }
  }, [ids]);

  // Once they're all read (so a site is chosen by where all the others are), the URL says what's planned.
  const ready = systems.every((s) => read[s.id]);
  useEffect(() => {
    if (!ready) return;
    const next = settle(systems, viewOf, near?.at ?? null);
    if (next !== systems) show(next);
  });

  const names = useMemo(() => namesOf(systems.map((s) => viewOf(s.id)).filter((s) => s !== undefined)), [ids, read]);
  const key = planPath(systems);
  const { channels, owners, alone } = useMemo(() => {
    const owners: Owners = new Map();
    const each = systems.map((p) => {
      const sys = viewOf(p.id);
      const own = sys ? plannedChannels(sys, p.sites) : [];
      for (const hz of new Set(own.map((c) => c.hz))) owners.set(hz, [...(owners.get(hz) ?? []), names.get(p.id) ?? p.id]);
      return own;
    });
    return { channels: each.flat(), owners, alone: each.map((c) => planFor(c, settings).windows.length) };
  }, [key, read, settings.device, settings.rateHz, settings.stretch]);
  const recorded = alone.filter(Boolean).length;
  const sum = alone.reduce((a, n) => a + n, 0);
  const saved = sum - planFor(channels, settings).windows.length;

  const points = near ? [near.at] : systems.flatMap((p) => viewOf(p.id)?.sites.filter((s) => p.sites?.includes(s.id)).map(siteAt).filter((x) => x !== null) ?? []);

  return (
    <Page title="Plan SDRs for several systems" label="SDR plan" self="/plan">
      <p className="muted small">
        How many SDRs it takes to record these systems together, and where to tune each. In Trunk Recorder Pro every system can use every SDR, so systems near each other in
        frequency share. Tick the sites you can receive: a recorder follows one site at a time (a simulcast site is one). The plan is in this page's address: bookmark it, or
        send it.
      </p>
      {systems.length > 0 && (
        <ul className="cards">
          {systems.map((p, i) => (
            <PlannedCard
              key={p.id}
              planned={p}
              sys={read[p.id]}
              alone={alone[i]}
              near={near}
              onSites={(sites) => show(systems.map((x) => (x.id === p.id ? { ...x, sites } : x)))}
              onRemove={() => show(systems.filter((x) => x.id !== p.id))}
            />
          ))}
        </ul>
      )}
      {systems.length < MOST_SYSTEMS ? (
        <AddSystem
          first={!systems.length}
          planned={systems.map((s) => s.id)}
          points={points}
          near={near}
          onNear={setNear}
          onAdd={(id) => show([...systems, { id, sites: null }])}
        />
      ) : (
        <p className="muted small">A plan has at most {MOST_SYSTEMS} systems.</p>
      )}
      {systems.length > 0 && !ready && <p className="muted">Loading…</p>}
      {channels.length > 0 && (
        <section className="stack">
          <h2>SDRs needed</h2>
          <SdrPlan
            channels={channels}
            settings={settings}
            onSettings={(s) => show(systems, s)}
            owners={owners}
            note={
              recorded > 1 && (
                <p className="small">
                  {saved > 0 ? `Planned one by one they'd take ${sum}: sharing saves ${saved}.` : "The same number as planning them one by one: sharing doesn't save any here."}
                </p>
              )
            }
          />
        </section>
      )}
      {ready && systems.length > 0 && !channels.length && <p className="muted">Tick a site to plan for it.</p>}
    </Page>
  );
}

/** What each system is called in the plan: its name; those of the same name are told apart by their identity or ID. */
function namesOf(all: SystemView[]): Map<string, string> {
  const many = (n: string) => all.filter((s) => nameOf(s) === n).length > 1;
  return new Map(all.map((s) => [s.id, many(nameOf(s)) ? `${nameOf(s)} (${s.sysId != null ? s.sysId.toString(16).toUpperCase() : s.id})` : nameOf(s)]));
}

/** "Site 1-3", "Sites 1-3, 1-5", "5 sites" (many, or with no names), "No site ticked". */
function sitesSaid(chosen: SystemView["sites"]): string {
  if (!chosen.length) return "No site ticked";
  if (chosen.length > 4 || chosen.some((s) => s.rfss == null && !s.name)) return `${chosen.length} site${chosen.length === 1 ? "" : "s"}`;
  return `Site${chosen.length === 1 ? "" : "s"} ${chosen.map(siteLabel).join(", ")}`;
}

/** A system in the plan: what it's called, how many SDRs it takes alone, and its sites. */
function PlannedCard(props: { planned: Planned; sys?: SystemView | { error: string }; alone: number; near: Near | null; onSites: (s: string[]) => void; onRemove: () => void }) {
  const { planned: p, sys, near } = props;
  if (!sys || "error" in sys)
    return (
      <li className="card plan-sys">
        <div className="plan-head">
          <div className="sys-main">{sys ? <span>{sys.error} <span className="mono muted small">{p.id}</span></span> : <span className="muted">Loading…</span>}</div>
          <CloseButton onClick={props.onRemove} label="Take it out of the plan" />
        </div>
      </li>
    );
  const licensed = sys.status === "licensed";
  const name = nameOf(sys);
  const km = (s: (typeof sys.sites)[number]) => (near ? kmFrom(siteAt(s), [near.at]) : Infinity);
  const sites = [...choosableSites(sys)].sort((a, b) => (near ? km(a) - km(b) || 0 : 0));
  const chosen = sites.filter((s) => p.sites?.includes(s.id));
  return (
    <li className="card plan-sys">
      <div className="plan-head">
        <div className="sys-main">
          <Link to={`/systems/${sys.id}`} className="card-title">
            {name}
          </Link>
          <div className="facts">
            {licensed ? <span className="kind-badge" data-kind={sys.type}>{KIND_LABEL[sys.type]}</span> : <TypeBadge type={sys.type} />}
            {sites.length > 0 && <span>{sitesSaid(chosen)}</span>}
            {props.alone > 0 && <span>{props.alone} SDR{props.alone === 1 ? "" : "s"} on its own</span>}
          </div>
        </div>
        {chosen.length > 0 && <AddButton key={chosen.map((s) => s.id).join()} id={sys.id} name={name} licensed={licensed} sys={sys} sites={chosen.length < sys.sites.length ? chosen.map((s) => s.id) : undefined} compact />}
        <CloseButton onClick={props.onRemove} label={`Take ${name} out of the plan`} />
      </div>
      {!sites.length && <p className="muted small">No channels known yet, so there's nothing to plan.</p>}
      {sites.length > 1 && (
        <details>
          <summary>Choose sites ({chosen.length} of {sites.length})</summary>
          <SiteChips sites={sites} chosen={chosen.map((s) => s.id)} onChange={props.onSites} away={(s) => (Number.isFinite(km(s)) ? dist(km(s)) : "")} />
        </details>
      )}
    </li>
  );
}

/** Adding a system: search for one (or a place, for those near it), or take one near what's planned. */
function AddSystem(props: { first: boolean; planned: string[]; points: [number, number][]; near: Near | null; onNear: (n: Near | null) => void; onAdd: (id: string) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<{ q: string; systems: [string, SearchHit][]; place: boolean } | null>(null);
  const [sites, setSites] = useState<MapSite[]>([]);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    get<{ sites: MapSite[] }>("/map/sites").then((r) => setSites(r.sites), () => {});
  }, []);

  const add = (id: string) => {
    setFound(null);
    setText("");
    props.onAdd(id);
    input.current?.focus();
  };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = text.trim();
    if (!q) return;
    setBusy(true);
    setError(null);
    try {
      const r = await get<{ hits: SearchHit[]; places: PlaceHit[] }>(`/search?q=${encodeURIComponent(q)}`);
      const place = (r.places ?? []).find((p) => p.kind !== "state" && p.lat != null && p.lon != null);
      if (place) props.onNear({ at: [place.lat!, place.lon!], label: place.state ? `${place.name}, ${place.state}` : place.name });
      // (Each system once, by its best hit; those found by their own names first.)
      const by = new Map<string, SearchHit>();
      for (const h of [...r.hits].sort((a, b) => Number(b.kind === "system") - Number(a.kind === "system"))) if (!by.has(h.systemId)) by.set(h.systemId, h);
      setFound({ q, systems: [...by], place: !!place });
    } catch (err) {
      setError(`Couldn't search (${(err as Error).message}). Try again in a moment.`);
    } finally {
      setBusy(false);
    }
  };
  const locate = () => {
    setError(null);
    if (!("geolocation" in navigator)) return setError("This browser can't tell where it is. Search for your city or ZIP code instead.");
    setBusy(true);
    navigator.geolocation.getCurrentPosition(
      (p) => (setBusy(false), props.onNear({ at: [p.coords.latitude, p.coords.longitude], label: "you" })),
      () => (setBusy(false), setError("Couldn't get your location. Search for your city or ZIP code instead.")),
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 600_000 },
    );
  };

  const at = JSON.stringify(props.points);
  const taken = new Set(props.planned);
  const nearby = useMemo(() => {
    const by = new Map<string, { site: MapSite; km: number }>();
    for (const s of sites) {
      const km = Math.min(Infinity, ...s.at.map((p) => kmFrom(p, props.points)));
      if (km <= NEAR_KM && km < (by.get(s.system)?.km ?? Infinity)) by.set(s.system, { site: s, km });
    }
    return [...by.values()].sort((a, b) => a.km - b.km);
  }, [sites, at]);
  const offered = nearby.filter((x) => !taken.has(x.site.system)).slice(0, OFFERED);
  const matches = found?.systems.filter(([id]) => !taken.has(id)).slice(0, OFFERED) ?? [];

  return (
    <section className="stack plan-add">
      <h2>{props.first ? "Add the first system" : "Add a system"}</h2>
      <form role="search" onSubmit={submit}>
        <input ref={input} value={text} onChange={(e) => setText(e.target.value)} placeholder="A system's name or call sign, or a city or ZIP code" aria-label="Find a system to add" />
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? "Looking…" : "Search"}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={locate} title="Your location stays in this browser, and isn't in the plan's address">
          Near me
        </button>
      </form>
      {error && <div className="banner bad">{error}</div>}
      {found && (matches.length > 0 || !found.place) && (
        <div className="stack">
          {matches.length > 0 ? <span className="muted small">Found for “{found.q}”</span> : <p className="muted small">{found.systems.length ? `Everything found for “${found.q}” is in the plan.` : `No shared system found for “${found.q}”.`}</p>}
          <div className="chips">
            {matches.map(([id, h]) => (
              <button type="button" key={id} className="chip" onClick={() => add(id)}>
                + {titleCase(h.systemName) || "Unnamed system"}
                {h.kind !== "system" && <span className="muted small">{h.label}</span>}
              </button>
            ))}
          </div>
        </div>
      )}
      {props.points.length > 0 && sites.length > 0 && (
        <div className="stack">
          <span className="muted small">
            {props.near ? `Near ${props.near.label}` : "Near the sites in this plan"}
            {props.near && (
              <>
                {" · "}
                <button type="button" className="linkish" onClick={() => props.onNear(null)}>
                  Clear
                </button>
              </>
            )}
          </span>
          {offered.length > 0 ? (
            <div className="chips">
              {offered.map(({ site: s, km }) => (
                <button type="button" key={s.system} className="chip" onClick={() => add(s.system)}>
                  + {nameOf(s)} <TypeBadge type={s.type} /> <span className="muted small">{dist(km)}</span>
                </button>
              ))}
            </div>
          ) : (
            <p className="muted small">No {nearby.length ? "other " : ""}shared system is within {dist(NEAR_KM)}.</p>
          )}
        </div>
      )}
      <p className="muted small">
        A system nobody has shared yet can be planned from its license: open it on the <Link to="/?licensed=1">map</Link>, then SDRs needed → Add another system.
      </p>
    </section>
  );
}
