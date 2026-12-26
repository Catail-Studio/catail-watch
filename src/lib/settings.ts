// The window's own choices: the cat and the language, kept in the window's storage. By default
// it wears the studio's other apps' cat and language.
import { isCatTheme, type CatTheme } from "./cats";
import { systemLanguage, type Lang } from "../i18n";

export type Settings = { cat: CatTheme; lang: Lang };

const KEY = "catail.nearroom.settings.v1";

export function load(): Settings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Settings>;
    return {
      cat: raw.cat && isCatTheme(raw.cat) ? raw.cat : "orange",
      lang: raw.lang === "tr" || raw.lang === "en" ? raw.lang : systemLanguage(),
    };
  } catch {
    return { cat: "orange", lang: systemLanguage() };
  }
}

export function save(settings: Settings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // Storage blocked: chosen again next time.
  }
}
