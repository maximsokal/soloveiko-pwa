// UA/EN for the extension and the PWA (synced by scripts/sync-design.mjs).
// The Ukrainian text is the key; each surface has its own i18n-en.js.
import EN from './i18n-en.js';

const KEY = 'soloveiko.locale';
const stored = () => { try { return globalThis.localStorage?.getItem(KEY); } catch { return null; } };
let current = stored() === 'en' ? 'en' : 'uk';
const flat = (text) => text.replace(/\s+/g, ' ').trim();

export const locale = () => current;

/** Surrounding spaces stay, so a translated piece can still be concatenated. */
export function t(source) {
  if (current !== 'en' || typeof source !== 'string') return source;
  const text = EN[flat(source)];
  return text === undefined ? source : source.match(/^\s*/)[0] + text + source.match(/\s*$/)[0];
}

/** For a service worker, which has no localStorage. */
export function useLocale(value) { current = value === 'en' ? 'en' : 'uk'; }

export function setLocale(value) {
  useLocale(value);
  try { globalThis.localStorage?.setItem(KEY, current); } catch {}
  globalThis.chrome?.storage?.local?.set({ locale: current });
}

/** Static markup: text and accessible names. Data and user input are not touched. */
export function translatePage(root = document) {
  if (current !== 'en') return;
  document.documentElement.lang = 'en';
  document.title = t(document.title);
  const walker = document.createTreeWalker(root.body || root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) node.data = t(node.data);
  for (const element of (root.body || root).querySelectorAll('[title],[placeholder],[aria-label],[alt]')) {
    for (const name of ['title', 'placeholder', 'aria-label', 'alt']) {
      if (element.hasAttribute(name)) element.setAttribute(name, t(element.getAttribute(name)));
    }
  }
}

/** A <select> with values uk/en: shows the current choice and reloads the page on change. */
export function bindLocaleSelect(select) {
  if (!select) return;
  select.value = current;
  select.addEventListener('change', () => { setLocale(select.value); location.reload(); });
}
