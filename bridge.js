// @ts-check
/**
 * OSM Bus Relations – bridge between the extension and the map script.
 *
 * Chrome runs this file in the "isolated world": it can use chrome.storage but cannot
 * see iD. content.js is the opposite. This file sends the settings to content.js (at
 * start, on request and on every change) with window.postMessage limited to this origin.
 */
(() => {
  const sendSettings = () => {
    chrome.storage.sync.get(OBR_DEFAULTS, (stored) => {
      window.postMessage({ __obr: 'settings', settings: obrCleanSettings(stored) }, location.origin);
    });
  };

  chrome.storage.onChanged.addListener((_changes, area) => {
    if (area === 'sync') sendSettings();
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    // content.js only starts once iD's map exists and then asks for the settings.
    if (event.data?.__obr === 'ready') sendSettings();
  });

  sendSettings();
})();
