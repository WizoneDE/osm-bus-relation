# OSM Bus Relations

Chrome extension for the [iD editor](https://github.com/openstreetmap/iD) on openstreetmap.org. It shows bus (and tram, train …) route relations, finds gaps in the order of their ways, for example after splitting roads, and helps to put them right.

*Deutsche Fassung [weiter unten](#deutsch).*

**Nothing is uploaded automatically.** Every change is a normal, undoable step in your iD session. You save in iD as usual.

## What it does

- **List of routes** at the selected road, those affected by your edits, and all others in the loaded area, each with its state: gaps, ways driven against a oneway, new errors caused by your edits.
- **Loading**: iD only loads the visible area. If members of a route are missing, the extension says so and loads them on request. Ways can only be moved once the route is complete.
- **Route on the map** with driving direction, numbered stops, gaps (red) and ways that probably stand in the wrong place (orange).
- **Scrollable list of stops** with the ways between them. Drag one or more ways to their place; while dragging you see whether they fit there. Stops have a tab of their own for their order.
- **Suggestions**, applied with one click: move ways, add missing ways, replace the wrong carriageway, remove surplus ways, sort stops, add missing roles.
- **Reminder before saving** if your edits have broken a route.

## Install

1. Download `osm-bus-relation-….zip` from the [latest release](https://github.com/WizoneDE/osm-bus-relation/releases/latest) and unpack it (or clone this repository).
2. Open `chrome://extensions`, switch on *Developer mode*, choose *Load unpacked* and select the folder.
3. Reload openstreetmap.org and open the editor.

More in the [wiki](https://github.com/WizoneDE/osm-bus-relation/wiki).

## Limits

- Suggestions only consider the order, connections and oneways of loaded ways. Whether the bus really drives there is for you to check.
- Relations of the older scheme with `forward`/`backward` roles are shown, but not checked.
- A route that joins a way in its middle needs a split there first; the list says so.

## Development

Plain JavaScript without a build step. `node dev/test.js` tests the route logic, including a real case from OpenStreetMap (`dev/changeset-193796063.json`, © OpenStreetMap contributors, ODbL). `node dev/build-icons.js` renders the icons.

Member order follows the [public transport documentation](https://wiki.openstreetmap.org/wiki/Public_transport) in the OSM wiki; the checks are inspired by JOSM's [PT Assistant](https://wiki.openstreetmap.org/wiki/JOSM/Plugins/PT_Assistant) (no code taken from it).

MIT licence.

---

## Deutsch

Chrome-Erweiterung für den Editor iD auf openstreetmap.org. Sie zeigt Buslinien (auch Straßenbahn, Zug …), findet Lücken in der Reihenfolge der Wege, etwa nach dem Teilen von Straßen, und hilft beim Reparieren.

**Es wird nichts automatisch hochgeladen.** Jede Änderung ist ein normaler Schritt in deiner iD-Bearbeitung und lässt sich rückgängig machen. Gespeichert wird wie immer in iD.

1. Im Editor eine Straße wählen und im Fenster **Buslinien** eine Linie öffnen.
2. Ist die Linie nicht vollständig geladen, auf **Jetzt nachladen** klicken.
3. Vorschlag mit **Zeigen** auf der Karte prüfen und **Übernehmen**, oder die Wege in der Liste an die richtige Stelle ziehen. Beim Ziehen steht an der Einfügemarke, ob es dort passt.
4. In iD speichern.

**Bedienung der Liste:** Klick wählt einen Weg, ⇧ einen Bereich, ⌘/Strg einzelne dazu. Zugeklappte Haltestellen öffnen sich, wenn man beim Ziehen kurz darauf wartet. Esc bricht ab.

**Installieren:** `osm-bus-relation-….zip` aus dem [neuesten Release](https://github.com/WizoneDE/osm-bus-relation/releases/latest) herunterladen und entpacken, `chrome://extensions` öffnen, *Entwicklermodus* einschalten, *Entpackte Erweiterung laden* und den Ordner wählen. Danach openstreetmap.org neu laden.

Mehr im [Wiki](https://github.com/WizoneDE/osm-bus-relation/wiki/Home#deutsch).
