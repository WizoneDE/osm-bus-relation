// @ts-check
/**
 * OSM Bus Relations – what the panel and the assistant look like: kinds of transport, icons, line badges.
 *
 * Pure functions, no iD. Runs before migrate.js and content.js, which take it from the page's global object.
 */
(() => {
  /** Kinds of transport that have a tab of their own; related modes share one. */
  const CLASSES = [
    { key: 'bus', modes: ['bus', 'trolleybus', 'coach', 'minibus', 'share_taxi'] },
    { key: 'tram', modes: ['tram', 'light_rail'] },
    { key: 'subway', modes: ['subway'] },
    { key: 'train', modes: ['train'] },
    { key: 'monorail', modes: ['monorail'] },
    { key: 'funicular', modes: ['funicular'] },
    { key: 'ferry', modes: ['ferry'] },
  ];
  const classOf = (/** @type {string} */ mode) => CLASSES.find((c) => c.modes.includes(mode))?.key ?? 'bus';

  /** Line drawings on a grid of 24, drawn for this extension. @type {Record<string, string>} */
  const ICONS = {
    bus: 'M5 17V6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v11zM5 12h14M8 17v3M16 17v3M8.2 14.5h.01M15.8 14.5h.01',
    tram: 'M8 8h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM6 13h12M12 8V5M8 3l4 2 4-2M9 18l-2 3M15 18l2 3',
    subway: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8.5 7.5V13a3.5 3.5 0 0 0 7 0V7.5',
    train: 'M8 3h8a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3zM5 10.5h14M8.5 13.8h.01M15.5 13.8h.01M8.5 17L5 21M15.5 17l3.5 4',
    monorail: 'M3 4h18M9 4v3M15 4v3M7 7h10a2 2 0 0 1 2 2v7a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V9a2 2 0 0 1 2-2zM5 13h14',
    funicular: 'M3 21L21 11M6 16.5V10l12-6.5V10M10 14V8M14 12V5.7',
    ferry: 'M4 15l1.5 3.5M20 15l-1.5 3.5M4 15l8-3 8 3M7 13.8V8h10v5.8M12 8V4M3 21c1.5 1 3 1 4.5 0s3-1 4.5 0 3 1 4.5 0 3-1 4.5 0',
    ways: 'M6 17a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM18 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM8 19h7a3.5 3.5 0 0 0 0-7H9a3.5 3.5 0 0 1 0-7h7',
    halts: 'M12 21V11M12 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM8 21h8',
    checks: 'M4 6l1.5 1.5L8 5M4 12.5L5.5 14 8 11.5M4 19l1.5 1.5L8 18M12 6h8M12 12.5h8M12 19h8',
    compare: 'M7 4v15M4 16l3 3 3-3M17 20V5M14 8l3-3 3 3',
    back: 'M15 5l-7 7 7 7', down: 'M6 9l6 6 6-6', right: 'M9 6l6 6-6 6', close: 'M6 6l12 12M18 6L6 18',
    eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    hidden: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM4 20L20 4',
    whole: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5',
    target: 'M12 2v4M12 18v4M2 12h4M18 12h4M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z',
    edit: 'M4 20l1-4L16 5l3 3L8 19zM14 7l3 3',
    load: 'M12 4v11M7 10.5l5 5 5-5M5 20h14',
    undo: 'M9 6L4 11l5 5M4 11h10a5 5 0 0 1 0 10h-3',
    tag: 'M3 12V4h8l10 10-8 8zM7.5 8.5h.01',
    search: 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM15.5 15.5L20 20',
    next: 'M12 4v14M6 12.5l6 6 6-6',
    good: 'M5 12.5l4.5 4.5L19 7.5', bad: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9 9l6 6M15 9l-6 6',
    warn: 'M12 4L2.5 20h19zM12 10v4.5M12 17.3h.01', info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5.5M12 7.7h.01',
    part: 'M12 3a9 9 0 0 1 9 9M12 21a9 9 0 0 1-9-9M4.5 7A9 9 0 0 1 7 4.5M19.5 17a9 9 0 0 1-2.5 2.5',
    stop: 'M3 12h5M16 12h5M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z', platform: 'M3 14h18v4H3zM12 14V5M9 5h6',
    move: 'M8 20V5M4.5 8.5L8 5l3.5 3.5M16 4v15M12.5 15.5L16 19l3.5-3.5', add: 'M12 5v14M5 12h14', remove: 'M5 12h14', replace: 'M4 8h14M14.5 4.5L18 8l-3.5 3.5M20 16H6M9.5 12.5L6 16l3.5 3.5',
  };

  /** @param {string} name @returns {SVGSVGElement} */
  function icon(name) {
    const NS = 'http://www.w3.org/2000/svg', node = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
    for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', class: `obr-icon i-${name}`, 'aria-hidden': 'true', focusable: 'false' })) node.setAttribute(k, v);
    path.setAttribute('d', ICONS[name]);
    node.append(path);
    return node;
  }

  /** Name of a route without what its badge says already: "Bus 5: A => B" becomes "A → B". @param {Record<string, string>} tags */
  function shortName({ name = '', ref = '', from, to, via }) {
    const colon = name.indexOf(':'), start = name.slice(0, colon), plain = (/** @type {string} */ v) => v.toLowerCase().replace(/\s+/g, '');
    const rest = colon > 0 && ref && plain(start).endsWith(plain(ref)) ? name.slice(colon + 1).trim() : name;
    if (rest) return rest.replace(/\s*(<=+>|<-+>|⇔)\s*/g, ' ↔ ').replace(/\s*(=+>|-+>|⇒)\s*/g, ' → ');
    return [from, via, to].filter(Boolean).join(' → ');
  }

  /** Black or white, whichever is easier to read on the colour. @param {string} hex  #rrggbb */
  function inkOn(hex) {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? '#000000' : '#ffffff';
  }

  const api = { CLASSES, ICONS, classOf, icon, inkOn, shortName };
  if (typeof module !== 'undefined') module.exports = api;
  else /** @type {any} */ (globalThis).__obrLook = api;
})();
