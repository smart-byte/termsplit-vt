// The words of the pages in English and German. A text is a pair `[english, german]`, and `say`
// picks the one of the page's language. `?lang=de` selects German; the links between the pages
// keep it, and `#language` leads to the page in the other language. German is in the voice of the
// site: short, plain, and "du".

import { DownloadError } from "./data";

export type Pair = readonly [english: string, german: string];

export const german =
  typeof location !== "undefined" && new URLSearchParams(location.search).get("lang") === "de";
export const locale = german ? "de" : "en";
if (typeof document !== "undefined") document.documentElement.lang = locale;

/** The text in the language of the page, with its `{name}` parts filled in. */
export function say(pair: Pair, values: Record<string, string | number> = {}): string {
  return (german ? pair[1] : pair[0]).replace(/\{(\w+)\}/g, (_, name) => String(values[name]));
}

/** A count in the number format of the page: 64,000 or 64.000. */
export const count = (value: number) => value.toLocaleString(locale);

/** Bytes as whole megabytes, rounded to nearest. */
export const megabytes = (bytes: number) => Math.round(bytes / 1e6);

/** Points the links to other pages at the language of this page, and `#language` at the other one. */
export function linkLanguages(): void {
  for (const link of german ? document.querySelectorAll<HTMLAnchorElement>("a[href]") : []) {
    const href = link.getAttribute("href")!;
    if (!/^[^:/]*\.html(\?|$)/.test(href)) continue;
    const url = new URL(href, location.href);
    url.searchParams.set("lang", "de");
    link.href = url.href;
  }
  const home = document.querySelector<HTMLAnchorElement>("#home");
  if (german && home) home.href += "de/";
  const other = document.getElementById("language") as HTMLAnchorElement;
  const url = new URL(location.href);
  if (german) url.searchParams.delete("lang");
  else url.searchParams.set("lang", "de");
  other.href = url.href;
  other.lang = other.hreflang = german ? "en" : "de";
  other.textContent = german ? "English" : "Deutsch";
}

/**
 * Fills the elements of a page that carry a key of `table`: `data-text` gets the text, `data-html`
 * the markup (for links inside a sentence), and `data-label` the `aria-label`.
 */
export function localize(table: Record<string, Pair>, root: ParentNode = document): void {
  const pick = (key: string | undefined): Pair => {
    if (!key || !(key in table)) throw new Error(`no text for ${key}`);
    return table[key];
  };
  for (const element of root.querySelectorAll<HTMLElement>("[data-text]"))
    element.textContent = say(pick(element.dataset.text));
  for (const element of root.querySelectorAll<HTMLElement>("[data-html]"))
    element.innerHTML = say(pick(element.dataset.html));
  for (const element of root.querySelectorAll<HTMLElement>("[data-label]"))
    element.setAttribute("aria-label", say(pick(element.dataset.label)));
}

/** Texts that more than one page shows. */
export const shared = {
  play: ["Play", "Spielen"],
  retry: ["Try again", "Erneut versuchen"],
  licenses: ["Licenses and source", "Lizenzen und Quellcode"],
  wall: ["Doom on 64,000 terminals", "Doom auf 64.000 Terminals"],
  widgets: ["Doom in terminals", "Doom in Terminals"],
  age: [
    "For ages 16 and over (our own rating): the game shows violence and blood. It also has flashing images, which can trigger seizures in people with photosensitive epilepsy.",
    "Ab 16 Jahren (eigene Einstufung): Das Spiel zeigt Gewalt und Blut. Es enthält außerdem flackernde Bilder, die bei Menschen mit photosensibler Epilepsie Anfälle auslösen können.",
  ],
  touch: [
    "This needs a desktop browser with a keyboard. Phones and tablets are not supported.",
    "Dafür braucht es einen Desktop-Browser mit Tastatur. Smartphones und Tablets werden nicht unterstützt.",
  ],
  progress: ["Loading {received} of {total} MB", "{received} von {total} MB geladen"],
  startingTerminals: [
    "Starting terminals · {created} / {count}",
    "Terminals starten · {created} / {count}",
  ],
  failedServer: [
    "The server does not offer the game files. Try again later.",
    "Der Server bietet die Spieldateien nicht an. Versuche es später erneut.",
  ],
  failedInterrupted: [
    "The download did not finish. Check the connection, then try again.",
    "Der Download wurde nicht abgeschlossen. Prüfe die Verbindung und versuche es erneut.",
  ],
  failedDamaged: [
    "A downloaded file is damaged and was dropped. Try again.",
    "Eine heruntergeladene Datei ist beschädigt und wurde verworfen. Versuche es erneut.",
  ],
  failedOther: [
    "Doom could not start. Try again.",
    "Doom konnte nicht starten. Versuche es erneut.",
  ],
} satisfies Record<string, Pair>;

const failures = {
  server: shared.failedServer,
  interrupted: shared.failedInterrupted,
  damaged: shared.failedDamaged,
} as const;

/** What the visitor reads when a file of the page did not load or the page did not start. */
export function failureText(error: Error): string {
  return say(error instanceof DownloadError ? failures[error.reason] : shared.failedOther);
}
