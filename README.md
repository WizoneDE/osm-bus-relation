# OSM Bus Relations

Chrome extension for the [iD editor](https://github.com/openstreetmap/iD) on openstreetmap.org. It checks the route relations of public transport (bus, tram, subway, train, ferry …), finds gaps in the order of their ways, for example after splitting roads, and helps to put them right.

*Deutsche Fassung [weiter unten](#deutsch).*

**Nothing is uploaded automatically.** Every change is a normal, undoable step in your iD session. You save in iD as usual.

## What it does

- **List of routes**, with a tab for each kind of transport, so that buses and trains do not mix: those at the selected road or track, those affected by your edits, and all others in the loaded area. All directions of a line stand together behind its sign in the colour of the line, each with its state. Long lists can be searched.
- **Loading**: iD only loads the visible area. If members of a route are missing, the extension says so and loads them on request. Ways can only be moved once the route is complete.
- **Route on the map** with driving direction, numbered stops, gaps (red) and ways that probably stand in the wrong place (orange).
- **Scrollable list of stops** with the ways between them. Drag one or more ways to their place; while dragging you see whether they fit there. Stops have a tab of their own for their order.
- **Suggestions**, applied with one click: move ways, add missing ways, replace the wrong carriageway, remove surplus ways, sort stops, add missing roles.
- **Notice right after an edit** that has broken a route, and again before saving.
- **Old and new scheme**: each route is labelled (`public_transport:version`). Relations of the old scheme, with all directions in one relation, are checked as a network: do the ways hang together, and can each be reached and left again? Missing roads such as the opposite carriageway are suggested.
- **Converting to version 2 (experimental, off by default)**: switch it on in the popup of the extension. For a relation of the old scheme an assistant opens in a large window of its own, with map, stops, ways, tags and checks. It drafts one relation for each direction, helps to find variants, and checks every draft like any other route. Nothing changes until you apply it; then it is one undoable step, the new relations are checked again, and the old relation lives on as the first direction. It works from the map alone, so check everything thoroughly before you save. [How to use it](https://github.com/WizoneDE/osm-bus-relation/wiki/Converting-to-Version-2)
- **Checks** after a numbered [rule set](https://github.com/WizoneDE/osm-bus-relation/wiki/Rule-Set) for bus, tram, light rail, subway, train, monorail, funicular and ferry: forbidden turns, unusable roads and tracks, impossible reversals of trains, wrong roles, ways that begin or end away from the stops, stops of both directions in one route, `from`/`to`, version, `route_master`, stops that may be missing.
- **What belongs to a stop**: dashed guide lines from the platform to stop position, shelter, bench, waste basket and sidewalk; certain links (same `stop_area`) look different from assumed ones. Notes on contradictions such as `shelter=no` next to a shelter, on `route_ref`, and offers to complete or create a `stop_area`.
- **Other direction**: both directions of a line together, with the places where they use different streets for no visible reason.

## Install

1. Download `osm-bus-relation-….zip` from the [latest release](https://github.com/WizoneDE/osm-bus-relation/releases/latest) and unpack it (or clone this repository).
2. Open `chrome://extensions`, switch on *Developer mode*, choose *Load unpacked* and select the folder.
3. Reload openstreetmap.org and open the editor.

More in the [wiki](https://github.com/WizoneDE/osm-bus-relation/wiki).

## Limits

- Suggestions only consider the order, connections and oneways of loaded ways. Whether the bus really drives there is for you to check.
- iD loads turn restrictions and other stops only with the map. The extension says where it could not check, and loads the surroundings of a route on request.
- Whether a shelter belongs to a platform is judged by distance and side of the road unless a `stop_area` says so. Between two platforms it stays open. “Not found” refers to the map data, not to the place itself.
- In relations of the old scheme, order, turn restrictions and missing stops are not checked.
- The assistant finds a way between two ends, it does not know the timetable. Which variants exist, and where the bus stops, is for you to decide. Loading the surroundings of a long route takes a few minutes. Its map shows tiles of tile.openstreetmap.org; the *Map* button switches them off.
- A route that joins a way in its middle needs a split there first; the list says so.

## Development

Plain JavaScript without a build step. `rules.js` holds all rules that decide whether a route is right, numbered and described in the [rule set](https://github.com/WizoneDE/osm-bus-relation/wiki/Rule-Set); `look.js` holds icons and kinds of transport, `content.js` holds suggestions and the panel, `migrate.js` the assistant. `node dev/test.js` tests the rules and the route logic, including a real case from OpenStreetMap (`dev/changeset-193796063.json`, © OpenStreetMap contributors, ODbL). `node dev/build-icons.js` renders the icons.

Member order follows the [public transport documentation](https://wiki.openstreetmap.org/wiki/Public_transport) in the OSM wiki; the checks are inspired by JOSM's [PT Assistant](https://wiki.openstreetmap.org/wiki/JOSM/Plugins/PT_Assistant) (no code taken from it).

MIT licence.

---

## Deutsch

Chrome-Erweiterung für den Editor iD auf openstreetmap.org. Sie prüft die Linien des öffentlichen Verkehrs (Bus, Straßenbahn, U-Bahn, Zug, Fähre …), findet Lücken in der Reihenfolge der Wege, etwa nach dem Teilen von Straßen, und hilft beim Reparieren.

**Es wird nichts automatisch hochgeladen.** Jede Änderung ist ein normaler Schritt in deiner iD-Bearbeitung und lässt sich rückgängig machen. Gespeichert wird wie immer in iD.

1. Im Editor eine Straße oder ein Gleis wählen und im Fenster **Linien** eine Linie öffnen. Jedes Verkehrsmittel hat dort seinen eigenen Reiter.
2. Ist die Linie nicht vollständig geladen, auf **Jetzt nachladen** klicken.
3. Vorschlag mit dem Fadenkreuz auf der Karte prüfen und **Übernehmen**, oder die Wege in der Liste an die richtige Stelle ziehen. Beim Ziehen steht an der Einfügemarke, ob es dort passt.
4. In iD speichern.

Beschädigt eine Bearbeitung eine geladene Linie, meldet das Fenster das nach einer kurzen Pause und bietet den Weg zur Reparatur an.

Der Reiter **Prüfung** zeigt verbotenes Abbiegen, fehlende oder zweifelhafte Tags (`from`, `to`, `public_transport:version`), Abweichungen vom `route_master` und Haltestellen am Weg, die in der Linie fehlen. Was mangels geladener Karte nicht geprüft werden konnte, steht dabei. Der Reiter **Gegenrichtung** vergleicht Hin- und Rückweg.

Jede Linie trägt ein Schild **neues** oder **altes Schema** (`public_transport:version`). Im alten Schema stehen alle Richtungen in einer Relation. Dort wird statt der Reihenfolge das Netz geprüft: Hängen die Wege zusammen, und ist jeder hin und zurück erreichbar? Fehlende Straßen wie die Gegenfahrbahn werden vorgeschlagen.

**In Version 2 umwandeln (experimentell, ab Werk aus):** im Popup der Erweiterung einschalten. Der Knopf öffnet für solche Relationen einen Assistenten in einem eigenen großen Fenster mit Karte, Haltestellen, Fahrweg, Tags und Prüfung. Er entwirft je Richtung eine Relation, hilft bei Varianten und prüft jeden Entwurf wie jede andere Linie. Geändert wird erst beim Übernehmen, in einem Schritt, der sich rückgängig machen lässt; danach werden die neuen Relationen noch einmal geprüft. Die alte Relation lebt als erste Richtung weiter. Welche Varianten es gibt und wo der Bus hält, entscheidest du. Der Entwurf stammt nur aus der Karte: Prüfe alles gründlich, bevor du speicherst. [Anleitung](https://github.com/WizoneDE/osm-bus-relation/wiki/In-Version-2-umwandeln)

Ein Klick auf eine **Haltestelle** (oder die Auswahl eines Steigs oder Häuschens in iD) zeigt mit gestrichelten Hilfslinien, was dazugehört: Halteposition, Häuschen, Bank, Mülleimer, Gehsteig. Belegte Zuordnungen (gleiche `stop_area`) sehen anders aus als vermutete. Dazu kommen Hinweise auf Widersprüche wie `shelter=no` neben einem Häuschen und auf `route_ref` sowie das Angebot, eine `stop_area` zu ergänzen oder anzulegen. Die Hilfslinien lassen sich im Popup abschalten.

**Bedienung der Liste:** Klick wählt einen Weg, ⇧ einen Bereich, ⌘/Strg einzelne dazu. Zugeklappte Haltestellen öffnen sich, wenn man beim Ziehen kurz darauf wartet. Esc bricht ab.

**Installieren:** `osm-bus-relation-….zip` aus dem [neuesten Release](https://github.com/WizoneDE/osm-bus-relation/releases/latest) herunterladen und entpacken, `chrome://extensions` öffnen, *Entwicklermodus* einschalten, *Entpackte Erweiterung laden* und den Ordner wählen. Danach openstreetmap.org neu laden.

Mehr im [Wiki](https://github.com/WizoneDE/osm-bus-relation/wiki/Home#deutsch).
