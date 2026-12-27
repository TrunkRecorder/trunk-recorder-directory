// Adding a system to Trunk Recorder Pro: one button, wherever a system is
// shown (the map's cards, a list, its page). The first time it asks where
// your Trunk Recorder Pro is (in this browser, or at an address) and keeps
// the answer in this browser; after that the button opens it there straight
// away, and the arrow beside it has the rest (somewhere else, only some of
// its sites, a file). Trunk Recorder Pro shows what it will add, and which
// sites, before it adds anything, so nothing is asked here that it asks.

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { API, get, mhz, siteLabel, type SystemView } from "./api.ts";
import { Dialog } from "./Page.tsx";

/** Trunk Recorder Pro for the web (the landing site's /app). */
const WEB_APP = "https://trunkrecorder.pro/app";
const K_TARGET = "trp.directory.target";
const K_DESKTOP = "trp.directory.desktop";
type Target = "web" | "desktop";

const read = (k: string): string | null => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const keep = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* asked again next time, if storage doesn't work */
  }
  dispatchEvent(new Event("trp:target"));
};

/** Where Add opens: chosen once, kept in this browser. */
function useTarget(): { target: Target | null; desktop: string } {
  const now = () => {
    const t = read(K_TARGET);
    return { target: t === "web" || t === "desktop" ? (t as Target) : null, desktop: read(K_DESKTOP) ?? "http://localhost:8080" };
  };
  const [t, setT] = useState(now);
  useEffect(() => {
    const on = () => setT(now());
    addEventListener("trp:target", on);
    addEventListener("storage", on);
    return () => {
      removeEventListener("trp:target", on);
      removeEventListener("storage", on);
    };
  }, []);
  return t;
}

/** The bundle (trp-system: its config, named talkgroups, where it came from): what Trunk Recorder Pro imports. */
const bundleUrl = (id: string, sites?: string[] | null) => `${location.origin}${API}/systems/${id}/config${sites?.length ? `?sites=${sites.join(",")}` : ""}`;
const importLink = (app: string, bundle: string) => `${app.replace(/\/+$/, "")}/#import=${encodeURIComponent(bundle)}`;
const shortAddress = (a: string) => a.replace(/^https?:\/\//, "").replace(/\/+$/, "");

/**
 * "Add to Trunk Recorder Pro". `licensed`: no one has shared it (what comes is its licenses). `sys`: the system, where
 * the page has it (else read when its sites are asked for). `compact`: "Add", for a row of a list. `wide`: as wide as
 * what it's in. `sites`: only these come (else all of them).
 */
export function AddButton(props: { id: string; name: string; licensed?: boolean; sys?: SystemView; sites?: string[]; compact?: boolean; wide?: boolean }) {
  const t = useTarget();
  const [open, setOpen] = useState(false);
  const label = props.compact ? "Add" : "Add to Trunk Recorder Pro";
  const where = t.target === "web" ? "Trunk Recorder Pro for the web" : `Trunk Recorder Pro at ${shortAddress(t.desktop)}`;
  return (
    // (Inside a card that is itself a link: its clicks are its own.)
    <span className={`add${props.compact ? " compact" : ""}${props.wide ? " wide" : ""}`} onClick={(e) => e.stopPropagation()}>
      {t.target ? (
        <>
          <a className="btn primary add-main" href={importLink(t.target === "web" ? WEB_APP : t.desktop, bundleUrl(props.id, props.sites))} target="_blank" rel="noreferrer" title={`Add ${props.name}: opens ${where}`}>
            <Plus />
            {label}
          </a>
          <button type="button" className="btn primary add-more" aria-label={`Other ways to add ${props.name}`} title="Somewhere else, only some sites, or a file" onClick={() => setOpen(true)}>
            ▾
          </button>
        </>
      ) : (
        <button type="button" className="btn primary" title={`Add ${props.name} to Trunk Recorder Pro`} onClick={() => setOpen(true)}>
          <Plus />
          {label}
        </button>
      )}
      {open && createPortal(<AddDialog {...props} onClose={() => setOpen(false)} />, document.body)}
    </span>
  );
}

const Plus = () => (
  <svg className="add-plus" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none" />
  </svg>
);

function AddDialog(props: { id: string; name: string; licensed?: boolean; sys?: SystemView; sites?: string[]; onClose: () => void }) {
  const t = useTarget();
  const [desktop, setDesktop] = useState(t.desktop);
  const [sys, setSys] = useState<SystemView | null>(props.sys ?? null);
  // The sites that come: null is all of them (Trunk Recorder Pro asks which, too).
  const [sites, setSites] = useState<string[] | null>(props.sites ?? null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    if (more && !sys) get<SystemView>(`/systems/${props.id}`).then(setSys, () => {});
  }, [more]);
  const all = sys?.sites.map((s) => s.id) ?? [];
  const chosen = sites ?? all;
  const none = sites !== null && !sites.length;
  const some = sites !== null && sites.length < all.length ? sites : null;
  const bundle = bundleUrl(props.id, some);
  const choose = (target: Target) => {
    keep(K_TARGET, target);
    if (target === "desktop") keep(K_DESKTOP, desktop);
    // (After the link has opened: a link taken off the page first doesn't.)
    setTimeout(props.onClose, 0);
  };
  return (
    <Dialog
      title={`Add ${props.name}`}
      onClose={props.onClose}
      actions={
        <button className="btn" onClick={props.onClose}>
          Close
        </button>
      }
    >
      <p className="add-lede">
        {props.licensed
          ? "Nobody has shared it yet, so you get its licensed frequencies. Trunk Recorder Pro searches them and sets the system up when it finds it."
          : "You get its sites, channels and named talkgroups. Trunk Recorder Pro shows you everything before it adds anything."}
      </p>
      <b className="add-ask">Where is your Trunk Recorder Pro?</b>
      <div className={`add-choice${t.target === "web" ? " on" : ""}`}>
        <div className="stack">
          <b>In this browser</b>
          <span className="muted">No install. Records with an RTL-SDR plugged into this computer (Chrome or Edge).</span>
        </div>
        <a className={`btn primary${none ? " disabled" : ""}`} href={importLink(WEB_APP, bundle)} target="_blank" rel="noreferrer" onClick={() => choose("web")}>
          Open
        </a>
      </div>
      <div className={`add-choice${t.target === "desktop" ? " on" : ""}`}>
        <div className="stack">
          <b>Installed: at this address</b>
          <input value={desktop} onChange={(e) => setDesktop(e.target.value)} aria-label="Your Trunk Recorder Pro's address" spellCheck={false} />
          <span className="muted">The address you open it at in your browser.</span>
        </div>
        <a className={`btn primary${none || !desktop.trim() ? " disabled" : ""}`} href={importLink(desktop, bundle)} target="_blank" rel="noreferrer" onClick={() => choose("desktop")}>
          Open
        </a>
      </div>
      <p className="muted small">{t.target ? "Add opens the one outlined in one click. Open the other to switch." : "Your choice is remembered: next time, Add opens it in one click."}</p>
      <details className="add-options" open={more} onToggle={(e) => setMore((e.target as HTMLDetailsElement).open)}>
        <summary>More options: only some sites, or a file</summary>
        <div className="stack">
          {sys && sys.sites.length > 1 && (
            <fieldset className="stack">
              <legend>Only these sites</legend>
              {sys.sites.map((s) => (
                <label key={s.id} className="toggle">
                  <input type="checkbox" checked={chosen.includes(s.id)} onChange={(e) => setSites(e.target.checked ? [...chosen, s.id] : chosen.filter((x) => x !== s.id))} />
                  {siteLabel(s)} · {props.licensed ? `${s.licensedHz.length} licensed frequencies` : `${s.controlChannelsHz.map(mhz).join(", ")} MHz`}
                  {s.status === "announced" ? " (not heard yet)" : ""}
                </label>
              ))}
            </fieldset>
          )}
          {more && !sys && <span className="muted">Loading its sites…</span>}
          <div className="row">
            <a className={`btn${none ? " disabled" : ""}`} href={`${bundle}${some ? "&" : "?"}download=1`} download>
              Download a file
            </a>
            {!props.licensed && (
              <a className="btn" href={`${API}/systems/${props.id}/talkgroups.csv${some ? `?sites=${some.join(",")}` : ""}`} download={`${props.id}-talkgroups.csv`}>
                Talkgroups only (CSV)
              </a>
            )}
          </div>
          <span className="muted small">The file: in Trunk Recorder Pro, Setup → Systems → Import…</span>
        </div>
      </details>
    </Dialog>
  );
}
