// The small status window: is the room reachable, open the room (in its own window or the
// browser), install cloudflared, a relay server for difficult networks, and a question before
// closing a room someone is in.
import { ChevronDown, ExternalLink, Tv } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import icon from "./assets/icon.png";
import { translate } from "./i18n";
import { isCatTheme, wearCat } from "./lib/cats";
import * as ipc from "./lib/ipc";
import type { Status, Turn } from "./lib/ipc";
import { load, save, type Settings } from "./lib/settings";
import { cleanTurn, validTurn } from "./lib/turn";

const EMPTY: Status = { port: 0, tunnel: "", url: "", error: "" };

export function App() {
  const [settings, setSettings] = useState<Settings>(load);
  const [status, setStatus] = useState<Status>(EMPTY);
  const [confirm, setConfirm] = useState(false);
  const [turn, setTurn] = useState<Turn>({ urls: "", username: "", credential: "" });
  const [turnNote, setTurnNote] = useState<{ ok: boolean; text: string } | null>(null);
  const lang = settings.lang;
  const t = useCallback((key: string, vars?: Record<string, string | number>) => translate(lang, key, vars), [lang]);

  useEffect(() => {
    wearCat(settings.cat);
    document.documentElement.lang = lang;
  }, [settings.cat, lang]);

  // Dressed like the studio's other apps (Catail-SS first).
  useEffect(() => {
    void ipc
      .studioLook()
      .then((look) => {
        const next = { ...settings };
        if (look.cat && isCatTheme(look.cat)) next.cat = look.cat;
        if (look.language) next.lang = look.language.startsWith("tr") ? "tr" : "en";
        if (next.cat !== settings.cat || next.lang !== settings.lang) {
          setSettings(next);
          save(next);
        }
      })
      .catch(() => undefined);
    // Once, at the start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let gone = false;
    const offs: (() => void)[] = [];
    void ipc.status().then((s) => !gone && setStatus(s)).catch(() => undefined);
    void ipc.getTurn().then((v) => !gone && setTurn(v)).catch(() => undefined);
    void ipc.onStatus(setStatus).then((off) => (gone ? off() : offs.push(off)));
    void ipc.onConfirmClose(() => setConfirm(true)).then((off) => (gone ? off() : offs.push(off)));
    return () => {
      gone = true;
      offs.forEach((off) => off());
    };
  }, []);

  const line = status.tunnel
    ? t(`status.${status.tunnel}`)
    : status.error
      ? t("app.failed", { error: status.error })
      : t("app.starting");
  const needsTunnel = status.tunnel === "missing" || status.tunnel === "installing";

  const submitTurn = async (e: FormEvent) => {
    e.preventDefault();
    const clean = cleanTurn(turn);
    if (!validTurn(clean)) {
      setTurnNote({ ok: false, text: t("turn.badAddress") });
      return;
    }
    try {
      await ipc.saveTurn(clean);
      setTurn(clean);
      setTurnNote({ ok: true, text: t("turn.saved") });
    } catch (err) {
      setTurnNote({ ok: false, text: err === "ADDRESS" ? t("turn.badAddress") : t("turn.failed", { error: String(err) }) });
    }
  };

  return (
    <div className={`shell state--${status.tunnel || "starting"}`}>
      <header className="top">
        <img className="top__icon" src={icon} alt="" />
        <div>
          <h1>Catail Watch</h1>
          <p className="muted">{t("app.subtitle")}</p>
        </div>
      </header>

      <p className="state" role="status">
        <span className="state__dot" aria-hidden="true" />
        <span>{line}</span>
      </p>

      <button className="btn btn--accent btn--big" disabled={!status.port} onClick={() => void ipc.openPage()}>
        <Tv size={17} /> {t("app.open")}
      </button>
      <button className="btn" disabled={!status.port} title={t("app.browserHint")} onClick={() => void ipc.openBrowser()}>
        <ExternalLink size={16} /> {t("app.browser")}
      </button>

      {needsTunnel && (
        <section className="box">
          <p>{t("tunnel.need")}</p>
          <p className="muted">{t("tunnel.how")}</p>
          <button className="btn btn--accent" disabled={status.tunnel === "installing"} onClick={() => void ipc.installTunnel()}>
            {t("tunnel.install")}
          </button>
          {status.error && (
            <p className="note note--bad" role="alert">
              {t("tunnel.failed", { error: status.error })}
            </p>
          )}
        </section>
      )}

      {confirm && (
        <section className="box box--warn" role="alertdialog" aria-label={t("confirm.body")}>
          <p>{t("confirm.body")}</p>
          <div className="row">
            <button className="btn btn--accent" autoFocus onClick={() => setConfirm(false)}>
              {t("confirm.stay")}
            </button>
            <button className="btn btn--danger" onClick={() => void ipc.quit()}>
              {t("confirm.quit")}
            </button>
          </div>
        </section>
      )}

      <p className="muted">{t("app.keepOpen")}</p>

      <details className="turn">
        <summary>
          <ChevronDown size={15} className="turn__chevron" /> {t("turn.title")}
        </summary>
        <form onSubmit={(e) => void submitTurn(e)}>
          <p className="muted">{t("turn.hint")}</p>
          <label>
            {t("turn.urls")}
            <input value={turn.urls} placeholder="turn:relay.example.com:3478" spellCheck={false} onChange={(e) => setTurn({ ...turn, urls: e.target.value })} />
          </label>
          <label>
            {t("turn.username")}
            <input value={turn.username} autoComplete="off" spellCheck={false} onChange={(e) => setTurn({ ...turn, username: e.target.value })} />
          </label>
          <label>
            {t("turn.credential")}
            <input type="password" value={turn.credential} autoComplete="off" onChange={(e) => setTurn({ ...turn, credential: e.target.value })} />
          </label>
          <button className="btn">{t("turn.save")}</button>
          {turnNote && (
            <p className={`note ${turnNote.ok ? "note--ok" : "note--bad"}`} role="status">
              {turnNote.text}
            </p>
          )}
        </form>
      </details>
    </div>
  );
}
