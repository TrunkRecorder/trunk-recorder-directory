// A plan of SDRs for several systems at once, as its page (Plan.tsx) keeps
// it: all of it in the URL, so a link opens the same plan. Trunk Recorder Pro
// lets every system use every SDR, so a plan is one list of channels, whose
// ever they are (src/sdrplan.ts), and systems near each other in frequency
// share.
//
//   /plan?s=sys_a:site_1.site_2,sys_b:site_3&sdr=airspy&rate=10000000&faster=1
//
// A system with no ":" hasn't had its sites chosen: the page chooses one
// (defaultSite). One with nothing after it has none ticked.

import { channelsOf, DEVICES, optimize, planSdrs, ratesOf, type Channel, type Plan } from "../../src/sdrplan.ts";
import type { SiteView, SystemView } from "../../src/read.ts";
import { distanceKm } from "./reception.ts";

/** A system in a plan, and its sites chosen (null: none have been yet). */
export interface Planned {
  id: string;
  sites: string[] | null;
}

/** What it's planned with. */
export interface Settings {
  device: string;
  /** 0: optimized (the fewest devices, each at the lowest rate that holds its channels); else one rate for all. */
  rateHz: number;
  /** Its faster, less reliable rates too. */
  stretch: boolean;
}
export const DEFAULTS: Settings = { device: DEVICES[0].key, rateHz: 0, stretch: false };

/** The most systems a plan has. */
export const MOST_SYSTEMS = 20;

const SYSTEM = /^(?:sys|fcc)_[0-9a-z]+$/;
const SITE = /^[0-9a-z_-]+$/;

export function readPlan(q: URLSearchParams): { systems: Planned[]; settings: Settings } {
  const by = new Map<string, Planned>();
  for (const part of (q.get("s") ?? "").split(",")) {
    const [id, sites] = part.split(":");
    if (!SYSTEM.test(id) || by.has(id) || by.size >= MOST_SYSTEMS) continue;
    by.set(id, { id, sites: sites === undefined ? null : [...new Set(sites.split(".").filter((s) => SITE.test(s)))] });
  }
  const device = DEVICES.find((d) => d.key === q.get("sdr")) ?? DEVICES[0];
  const stretch = q.get("faster") === "1" && device.stretch.length > 0;
  const rate = Number(q.get("rate"));
  return { systems: [...by.values()], settings: { device: device.key, rateHz: ratesOf(device, stretch).includes(rate) ? rate : 0, stretch } };
}

export function planPath(systems: Planned[], s: Settings = DEFAULTS): string {
  const q = [
    systems.length && `s=${systems.map((p) => (p.sites ? `${p.id}:${p.sites.join(".")}` : p.id)).join(",")}`,
    s.device !== DEFAULTS.device && `sdr=${s.device}`,
    s.rateHz && `rate=${s.rateHz}`,
    s.stretch && "faster=1",
  ].filter(Boolean);
  return q.length ? `/plan?${q.join("&")}` : "/plan";
}

/** The plan for `channels` with `s`. */
export function planFor(channels: Channel[], s: Settings): Plan {
  const device = DEVICES.find((d) => d.key === s.device) ?? DEVICES[0];
  return ratesOf(device, s.stretch).includes(s.rateHz) ? planSdrs(channels, device, s.rateHz) : optimize(channels, device, { stretch: s.stretch });
}

/** The sites that can be planned for: those heard, else any with channels known. */
export function choosableSites(sys: Pick<SystemView, "sites">): SiteView[] {
  const known = sys.sites.filter((s) => channelsOf(s).length);
  const heard = known.filter((s) => s.status === "heard");
  return heard.length ? heard : known;
}

export const siteAt = (s: SiteView): [number, number] | null => (s.lat != null && s.lon != null ? [s.lat, s.lon] : null);

/** How far `at` is from the nearest of `points` (Infinity: there are none, or it isn't placed). */
export const kmFrom = (at: [number, number] | null, points: [number, number][]) => (at ? Math.min(Infinity, ...points.map((p) => distanceKm(p, at))) : Infinity);

/** The site to start a system from: the nearest to `points` (you, or what's planned already), else its first. */
export function defaultSite(sys: Pick<SystemView, "sites">, points: [number, number][]): string[] {
  let best: SiteView | undefined;
  let km = Infinity;
  for (const s of choosableSites(sys)) {
    const d = kmFrom(siteAt(s), points);
    if (!best || d < km) [best, km] = [s, d];
  }
  return best ? [best.id] : [];
}

/**
 * The plan with what's been read about its systems: one merged into another is
 * that one (once), and sites are chosen where none were, or where none of those
 * chosen are there any more. `near`: where the reader said they are; without
 * it, the sites already chosen say. The same array when nothing changes.
 */
export function settle(systems: Planned[], read: (id: string) => SystemView | undefined, near: [number, number] | null): Planned[] {
  const chosen = (p: Planned) => {
    const sys = read(p.id);
    const ids = new Set(sys && choosableSites(sys).map((s) => s.id));
    const kept = p.sites?.filter((s) => ids.has(s)) ?? [];
    return { sys, kept, ask: !!sys && (p.sites === null || (p.sites.length > 0 && !kept.length)) };
  };
  const points: [number, number][] = near ? [near] : systems.flatMap((p) => {
    const { sys, kept } = chosen(p);
    return sys?.sites.filter((s) => kept.includes(s.id)).map(siteAt).filter((x) => x !== null) ?? [];
  });
  const out = new Map<string, Planned>();
  for (const p of systems) {
    const { sys, kept, ask } = chosen(p);
    const id = sys?.id ?? p.id;
    const sites = !sys ? p.sites : ask ? defaultSite(sys, points) : kept;
    if (ask && !near) points.push(...sys!.sites.filter((s) => sites!.includes(s.id)).map(siteAt).filter((x) => x !== null));
    const had = out.get(id);
    out.set(id, { id, sites: had?.sites && sites ? [...new Set([...had.sites, ...sites])] : (sites ?? had?.sites ?? null) });
  }
  const next = [...out.values()];
  return planPath(next) === planPath(systems) ? systems : next;
}

/** A system's channels at the sites chosen. */
export const plannedChannels = (sys: Pick<SystemView, "sites">, sites: string[] | null): Channel[] => sys.sites.filter((s) => sites?.includes(s.id)).flatMap(channelsOf);
