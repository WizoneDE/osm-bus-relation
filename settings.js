// @ts-check
/**
 * OSM Bus Relations – shared settings.
 *
 * Loaded before popup.js (toolbar popup) and before bridge.js (isolated world).
 * content.js runs in the page's world and gets the cleaned settings from bridge.js.
 */

/**
 * @typedef {object} Settings
 * @property {boolean} enabled   Show the panel at all.
 * @property {boolean} line      Draw the opened route on the map.
 * @property {boolean} halts     Draw its stops with their numbers.
 * @property {boolean} links     Draw lines from a selected stop to what belongs to it.
 * @property {boolean} watch     Report routes right after an edit has broken them.
 * @property {boolean} convert   Experimental: offer to convert old relations to version 2.
 * @property {'de'|'en'} lang    Language of popup and panel.
 */

/** Default settings, used until the user changes something. @type {Readonly<Settings>} */
const OBR_DEFAULTS = Object.freeze({ enabled: true, line: true, halts: true, links: true, watch: true, convert: false, lang: 'de' });

/**
 * Turns whatever came out of storage or a message into valid Settings.
 * @param {unknown} input
 * @returns {Settings}
 */
function obrCleanSettings(input) {
  /** @type {Record<string, unknown>} */
  const s = input && typeof input === 'object' ? /** @type {Record<string, unknown>} */ (input) : {};
  /** @param {'enabled'|'line'|'halts'|'links'|'watch'|'convert'} key */
  const bool = (key) => (typeof s[key] === 'boolean' ? /** @type {boolean} */ (s[key]) : OBR_DEFAULTS[key]);
  return { enabled: bool('enabled'), line: bool('line'), halts: bool('halts'), links: bool('links'), watch: bool('watch'), convert: bool('convert'), lang: s.lang === 'en' ? 'en' : 'de' };
}
