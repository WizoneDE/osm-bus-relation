// @ts-check
/**
 * OSM Bus Relations – toolbar popup.
 *
 * Shows the settings and saves every change to chrome.storage.sync right away.
 * bridge.js notices the change and passes it to the map, so open iD tabs update at once.
 */

const POPUP_TEXT = {
  de: {
    enabled: 'Linien im Editor prüfen', line: 'Geöffnete Linie auf der Karte zeichnen', halts: 'Haltestellen mit Nummern zeichnen', links: 'Hilfslinien zu Häuschen, Halteposition usw.', watch: 'Beschädigte Linien sofort melden', trial: 'Experimentell', convert: 'Alte Relationen in Version 2 umwandeln',
    convertHint: 'Neu und noch wenig erprobt. Der Assistent entwirft Fahrwege und Haltestellen nur anhand der Karte, den Fahrplan kennt er nicht. Prüfe jede Richtung, jede Variante und jede Haltestelle gründlich, bevor du in iD speicherst.', lang: 'Sprache',
    hint: 'Für Bus, Bahn und Fähre: im Editor eine Straße oder ein Gleis wählen und im Fenster „Linien“ eine Linie öffnen.',
    footer: 'Verschieben ändert die Relation nur in deiner laufenden iD-Bearbeitung. Hochgeladen wird erst, wenn du in iD speicherst.',
  },
  en: {
    enabled: 'Check routes in the editor', line: 'Draw the opened route on the map', halts: 'Draw its stops with numbers', links: 'Guide lines to shelter, stop position etc.', watch: 'Report broken routes at once', trial: 'Experimental', convert: 'Convert old relations to version 2',
    convertHint: 'New and little tested. The assistant drafts ways and stops from the map alone; it does not know the timetable. Check every direction, every variant and every stop thoroughly before you save in iD.', lang: 'Language',
    hint: 'For bus, rail and ferry: select a road or track in the editor and open a route in the “Transit routes” window.',
    footer: 'Moving ways only changes the relation in your current iD session. Nothing is uploaded until you save in iD.',
  },
};

/** On/off switches; each id equals its settings key. @type {Array<'enabled'|'line'|'halts'|'links'|'watch'|'convert'>} */
const SWITCHES = ['enabled', 'line', 'halts', 'links', 'watch', 'convert'];

/**
 * Element by id, checked to be an input (fails loudly if popup.html changes).
 * @param {string} id
 */
function inputById(id) {
  const el = document.getElementById(id);
  if (!(el instanceof HTMLInputElement)) throw new Error(`popup.html: #${id} missing`);
  return el;
}

/** Draws the popup for the given settings. @param {Settings} s */
function render(s) {
  const words = POPUP_TEXT[s.lang];
  document.documentElement.lang = s.lang;
  for (const el of document.querySelectorAll('[data-i18n]')) {
    const key = /** @type {HTMLElement} */ (el).dataset.i18n;
    if (key && key in words) el.textContent = words[/** @type {keyof typeof words} */ (key)];
  }
  for (const key of SWITCHES) inputById(key).checked = s[key];
  for (const el of document.querySelectorAll('[data-needs]')) el.classList.toggle('disabled', !s.enabled);
  inputById(`lang-${s.lang}`).checked = true;
}

/** Reads the settings from storage and draws the popup. */
function load() {
  chrome.storage.sync.get(OBR_DEFAULTS, (stored) => render(obrCleanSettings(stored)));
}

/** Stores a change (after the same check the map applies) and redraws. @param {Partial<Settings>} change */
function save(change) {
  chrome.storage.sync.get(OBR_DEFAULTS, (stored) => {
    chrome.storage.sync.set(obrCleanSettings({ ...stored, ...change }), load);
  });
}

for (const key of SWITCHES) {
  const box = inputById(key);
  box.addEventListener('change', () => save({ [key]: box.checked }));
}
for (const radio of /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('input[name=lang]'))) {
  radio.addEventListener('change', () => save({ lang: radio.value === 'en' ? 'en' : 'de' }));
}

load();
