// @ts-check
/**
 * OSM Bus Relations – assistant that turns a route of the older scheme (all directions in one
 * relation) into public transport version 2 (one relation for each direction and variant, held
 * together by a route_master).
 *
 * Runs before content.js in the page's world and only offers itself to it; content.js passes in
 * everything that has to do with iD. The same checks as for any other route judge the drafts.
 *
 * @typedef {import('./content.js').Tags} Tags
 * @typedef {import('./content.js').Point} Point
 * @typedef {import('./content.js').Way} Way
 * @typedef {import('./content.js').Member} Member
 * @typedef {import('./content.js').Item} Item
 * @typedef {import('./content.js').Pass} Pass
 * @typedef {import('./content.js').Analysis} Analysis
 * @typedef {import('./content.js').WaysAt} WaysAt
 * @typedef {import('./content.js').Road} Road
 * @typedef {{ waysAt: WaysAt, wayOf: (id: string) => Way | null, lengthOf: (w: Way) => number, own: Set<string>, road: Road, others: boolean, forbidden?: (from: string, node: string, to: string) => boolean }} Roads
 *   own: ways of the old relation; others: roads outside of it may be used, too
 * @typedef {{ ways: Way[], cost: number }} Plan
 */
(() => {
  // ===========================================================================
  // 1. Logic, without iD
  // ===========================================================================

  /** @template T */
  class Heap {
    /** @type {Array<{ cost: number, value: T }>} */ list = [];
    /** @param {number} cost @param {T} value */
    push(cost, value) {
      const { list } = this;
      let i = list.push({ cost, value }) - 1;
      while (i) {
        const up = (i - 1) >> 1;
        if (list[up].cost <= list[i].cost) break;
        [list[up], list[i]] = [list[i], list[up]];
        i = up;
      }
    }
    pop() {
      const { list } = this, top = list[0], last = list.pop();
      if (!top || !last) return undefined;
      if (!list.length) return top;
      list[0] = last;
      for (let i = 0; ;) {
        let least = i;
        for (const k of [2 * i + 1, 2 * i + 2]) if (k < list.length && list[k].cost < list[least].cost) least = k;
        if (least === i) return top;
        [list[least], list[i]] = [list[i], list[least]];
        i = least;
      }
    }
  }

  /** Roads outside the old relation are only worth it where that has a hole. */
  const FOREIGN = 4;
  /** Metres that turning round, or joining a way in its middle, must save. */
  const TURN_ROUND = 300, MIDWAY = 400;

  /** @param {{ passesOf: (item: Item, road: Road) => Pass[], distance: (a: Point, b: Point) => number, sameStop: (a: string, b: string) => boolean }} core */
  function logic({ passesOf, distance, sameStop }) {
    /**
     * Shortest legal drive that uses the ways of `via` in this order; the first and last are its ends.
     * @param {string[]} via @param {Roads} roads @returns {Plan | null}
     */
    function plan(via, roads) {
      const { waysAt, wayOf, lengthOf, own, road, others, forbidden } = roads;
      /** @typedef {{ way: Way, pass: Pass, done: number, cost: number, before: Step | null }} Step   done: how many of `via` are behind it */
      /** @type {Heap<Step>} */ const heap = new Heap();
      const settled = new Set();
      const legal = (/** @type {Way} */ way) => passesOf({ key: 0, member: { id: way.id, type: 'way', role: '' }, way }, road).filter((p) => !p.wrong && !p.unknown);
      const first = wayOf(via[0]);
      if (!first || via.some((id) => !wayOf(id))) return null;
      for (const pass of legal(first)) heap.push(0, { way: first, pass, done: 1, cost: 0, before: null });
      for (let top = heap.pop(); top; top = heap.pop()) {
        const step = top.value, { way, pass, done } = step, key = `${way.id} ${pass.enter} ${done}`;
        if (settled.has(key)) continue;
        settled.add(key);
        if (done === via.length) {
          /** @type {Way[]} */ const ways = [];
          for (let s = /** @type {Step | null} */ (step); s; s = s.before) ways.unshift(s.way);
          return { ways, cost: step.cost };
        }
        for (const node of pass.ring ?? new Set([pass.leave, ...way.nodes])) {
          const inside = !pass.ring && node !== pass.leave;
          if (inside && node === pass.enter) continue;
          for (const next of waysAt(node)) {
            const known = own.has(next.id) || via.includes(next.id);
            if ((!known && !others) || (inside && !known)) continue;
            if (next.id === way.id && (inside || pass.ring)) continue;
            if (forbidden?.(way.id, node, next.id)) continue;
            for (const p of legal(next)) {
              const joins = p.ring ? p.ring.has(node) : p.enter === node;
              if (!joins && (!known || p.leave === node || next.id === way.id)) continue;
              const cost = step.cost + lengthOf(next) * (known ? 1 : FOREIGN) + (next.id === way.id ? TURN_ROUND : 0) + (inside ? MIDWAY : 0) + (joins ? 0 : MIDWAY);
              const reached = next.id === via[done] ? done + 1 : done;
              if (!settled.has(`${next.id} ${p.enter} ${reached}`)) heap.push(cost, { way: next, pass: p, done: reached, cost, before: step });
            }
          }
        }
      }
      return null;
    }

    /** Puts a way between the ends where it costs the least. @param {string[]} via @param {string} id @param {Roads} roads @returns {{ via: string[], plan: Plan } | null} */
    function through(via, id, roads) {
      /** @type {{ via: string[], plan: Plan } | null} */ let best = null;
      for (let at = 1; at < via.length; at++) {
        const longer = [...via.slice(0, at), id, ...via.slice(at)], found = plan(longer, roads);
        if (found && (!best || found.cost < best.plan.cost)) best = { via: longer, plan: found };
      }
      return best;
    }

    /**
     * Leads a drive along a group of ways: through the longest, then through further ones as long as that is no detour.
     * @param {string[]} via @param {Way[]} group @param {Roads} roads @returns {{ via: string[], plan: Plan } | null}
     */
    function along(via, group, roads) {
      const longest = (/** @type {Way[]} */ list) => [...list].sort((a, b) => roads.lengthOf(b) - roads.lengthOf(a));
      /** @type {{ via: string[], plan: Plan } | null} */ let best = null;
      let rest = longest(group);
      for (let tries = 0; tries < 8 && rest.length; tries++) {
        const [next] = rest, found = through(best?.via ?? via, next.id, roads), driven = new Set(found?.plan.ways);
        rest = rest.filter((w) => w !== next);
        if (!found) continue;
        const gained = [next, ...rest].filter((w) => driven.has(w)).reduce((sum, w) => sum + roads.lengthOf(w), 0);
        if (best && (found.plan.cost - best.plan.cost > 2 * gained || group.some((w) => best?.plan.ways.includes(w) && !driven.has(w)))) continue;
        best = found;
        rest = rest.filter((w) => !driven.has(w));
      }
      return best;
    }

    /** The two ways that lie farthest apart along the network. @param {Way[]} ways @param {(w: Way) => number} lengthOf @returns {[Way, Way] | null} */
    function farthest(ways, lengthOf) {
      /** @type {Map<string, Way[]>} */ const at = new Map();
      for (const w of ways) for (const n of new Set(w.nodes)) { const l = at.get(n); if (l) l.push(w); else at.set(n, [w]); }
      const sweep = (/** @type {Way} */ from) => {
        /** @type {Heap<Way>} */ const heap = new Heap();
        /** @type {Map<string, number>} */ const far = new Map();
        heap.push(0, from);
        let last = from;
        for (let top = heap.pop(); top; top = heap.pop()) {
          const { cost, value } = top;
          if (far.has(value.id)) continue;
          far.set(value.id, cost);
          last = value;
          for (const n of value.nodes) for (const w of at.get(n) ?? []) if (!far.has(w.id)) heap.push(cost + lengthOf(w), w);
        }
        return { last, count: far.size };
      };
      // The largest connected piece counts.
      let start = null, most = 0;
      const seen = new Set();
      for (const w of ways) {
        if (seen.has(w.id)) continue;
        const open = [w];
        let count = 0;
        seen.add(w.id);
        for (let x = open.pop(); x; x = open.pop()) { count++; for (const n of x.nodes) for (const y of at.get(n) ?? []) if (!seen.has(y.id)) { seen.add(y.id); open.push(y); } }
        if (count > most) { most = count; start = w; }
      }
      if (!start || most < 2) return null;
      const one = sweep(start).last, other = sweep(one).last;
      return [one, other];
    }

    /** Ways of the old relation that no draft uses, in connected groups, longest first. @param {Way[]} ways @param {Set<string>} used @param {(w: Way) => number} lengthOf @returns {Array<{ ways: Way[], metres: number }>} */
    function leftOver(ways, used, lengthOf) {
      const rest = new Set(ways.filter((w) => !used.has(w.id)));
      /** @type {Array<{ ways: Way[], metres: number }>} */ const groups = [];
      for (const first of rest) {
        rest.delete(first);
        const group = [first];
        for (const w of group) for (const other of rest) if (other.nodes.some((n) => w.nodes.includes(n))) { rest.delete(other); group.push(other); }
        groups.push({ ways: group, metres: group.reduce((sum, w) => sum + lengthOf(w), 0) });
      }
      return groups.sort((a, b) => b.metres - a.metres);
    }

    /** Where two ways of a gap touch although one of them goes on: split there, and the gap is closed. @param {Item | undefined} a @param {Item | undefined} b @returns {{ node: string, ways: string[] } | null} */
    function touch(a, b) {
      if (!a?.way || !b?.way || a.way === b.way) return null;
      const inner = (/** @type {Way} */ w, /** @type {string} */ n) => w.nodes[0] !== n && w.nodes[w.nodes.length - 1] !== n;
      const spots = a.way.nodes.filter((n) => b.way?.nodes.includes(n)).map((node) => ({ node, ways: /** @type {Way[]} */ ([a.way, b.way]).filter((w) => inner(w, node)).map((w) => w.id) })).filter((x) => x.ways.length);
      return spots.sort((x, y) => x.ways.length - y.ways.length)[0] ?? null;
    }

    /** A stop whose name is exactly the start or destination. @param {Array<{ name: string, points: Point[] }>} stops @param {string | undefined} name */
    const stopNamed = (stops, name) => (name ? stops.find((s) => s.name && sameStop(s.name, name) && s.name.length <= name.length + 4) ?? null : null);

    /** Which of two ends is the start? 1 = the first, -1 = the second, 0 = unknown. @param {[Point, Point]} ends @param {Point[]} from  Places called like the start @param {Point[]} to */
    function orientation([a, b], from, to) {
      const near = (/** @type {Point} */ p, /** @type {Point[]} */ list) => Math.min(...list.map((q) => distance(p, q)));
      const lead = (from.length ? near(b, from) - near(a, from) : 0) + (to.length ? near(a, to) - near(b, to) : 0);
      return Math.abs(lead) < 500 ? 0 : Math.sign(lead);
    }
    return { plan, through, along, farthest, leftOver, touch, stopNamed, orientation };
  }

  const DIRECTION_TAGS = ['from', 'to', 'via', 'name', 'public_transport:version', 'type', 'route'];
  /** Remarks about the old relation; they say nothing about the new ones. */
  const REMARKS = /^(note|fixme|FIXME|description|todo)(:|$)/;
  const MASTER_TAGS = /^(ref|operator|network|colour|color|text_colour|website|phone|email|contact|wikidata|wikipedia|short_name|school|on_demand|brand)(:|$)/;
  /** @type {Record<string, string>} */ const WORDS = { bus: 'Bus', tram: 'Tram', trolleybus: 'Bus', coach: 'Bus', minibus: 'Bus', share_taxi: 'Sammeltaxi', subway: 'U-Bahn', light_rail: 'Stadtbahn', train: 'Zug', monorail: 'Schwebebahn', funicular: 'Standseilbahn', ferry: 'Fähre' };

  /** Tags every direction gets. @param {Tags} tags @returns {Tags} */
  const commonTags = (tags) => Object.fromEntries(Object.entries(tags).filter(([k]) => !DIRECTION_TAGS.includes(k) && !REMARKS.test(k)));
  /** @param {Tags} tags @returns {Tags} */
  const masterTags = (tags) => ({ type: 'route_master', route_master: tags.route, name: lineName(tags), ...Object.fromEntries(Object.entries(tags).filter(([k]) => MASTER_TAGS.test(k))) });
  /** „Bus 420“ out of „Bus 420: A <=> B“. @param {Tags} tags */
  function lineName(tags) {
    const [head, ...rest] = (tags.name || '').split(':');
    return rest.length && head.trim() && head.length < 30 ? head.trim() : `${WORDS[tags.route] ?? 'Bus'} ${tags.ref || ''}`.trim();
  }
  /** @param {Tags} old @param {{ from: string, to: string, via: string }} ends */
  const driveName = (old, { from, to, via }) => `${lineName(old)}: ${[from, via, to].filter(Boolean).join(' => ')}`;
  /** Complete tags of a direction; empty values are left out. @param {Tags} old @param {Tags} common @param {{ name: string, from: string, to: string, via: string }} own @returns {Tags} */
  const driveTags = (old, common, own) => Object.fromEntries(Object.entries({ type: 'route', route: old.route, 'public_transport:version': '2', ...common, ...own }).filter(([, v]) => v));

  /** "key=value" lines to tags; null = a line is no tag. @param {string} text @returns {Tags | null} */
  function parseTags(text) {
    /** @type {Tags} */ const tags = {};
    for (const line of text.split('\n').map((x) => x.trim()).filter(Boolean)) {
      const at = line.indexOf('=');
      if (at < 1 || !line.slice(at + 1).trim()) return null;
      tags[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    return tags;
  }
  const printTags = (/** @type {Tags} */ tags) => Object.entries(tags).map(([k, v]) => `${k}=${v}`).join('\n');

  // ===========================================================================
  // 2. Texts
  // ===========================================================================

  const plural = (/** @type {number} */ n, /** @type {string} */ one, /** @type {string} */ many) => `${n} ${n === 1 ? one : many}`;
  const km = (/** @type {number} */ m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
  const TEXT = {
    de: {
      title: 'Umwandeln in Version 2', close: 'Schließen', small: 'Einklappen, um die Karte dahinter zu sehen', big: 'Ausklappen', drives: 'Richtungen und Varianten', there: 'Hinweg', back: 'Rückweg', variant: 'Variante',
      trial: 'experimentell', trialWhy: 'Experimentell: Der Entwurf stammt nur aus der Karte, nicht aus dem Fahrplan. Prüfe jede Richtung, jede Variante und jede Haltestelle, bevor du speicherst.',
      trialDone: 'Vor dem Speichern gründlich prüfen', trialList: ['Fährt die Linie wirklich diesen Weg, in jeder Richtung?', 'Hält sie an jeder eingetragenen Haltestelle, und fehlt keine?', 'Gibt es alle Varianten, und keine, die niemand fährt?', 'Stimmen Name, Start und Ziel jeder Relation und der Master?'],
      crumbs: 'Kleine Reste', smallWhy: (/** @type {number} */ n, /** @type {string} */ far) => `${plural(n, 'Stück', 'Stücke')}, zusammen ${far}. Meist kurze Stücke an Kreiseln, Haltebuchten oder Weichen.`, smallShow: 'Einzeln ansehen', smallHide: 'Zuklappen', smallOk: 'Angesehen, darf wegfallen',
      allAsk: (/** @type {number} */ n) => `${plural(n, 'Haltestelle stammt', 'Haltestellen stammen')} nur aus der Karte. Dort hält vielleicht eine andere Linie. Erst nach Prüfung mit dem Fahrplan speichern.`, allYes: 'Trotzdem alle anhaken', allOld: 'Nur die der alten Relation', cancel: 'Abbrechen', unsure: 'ungeprüft', unsureTip: 'Klicken, wenn die Linie hier wirklich hält', fUnsure: (/** @type {number} */ n) => `${plural(n, 'Haltestelle', 'Haltestellen')} aus der Karte ohne Prüfung angehakt.`,
      intro: 'Entwurf: Bis zum Übernehmen ändert sich an den Daten nichts.', swap: 'Start und Ziel tauschen', swapTip: 'Tauscht from und to in Hin- und Rückweg', guess: 'Start und Ziel sind aus der Form des Netzes geschätzt. Bitte auf der Karte prüfen und wenn nötig neu setzen.', sides: 'Welches Ende Start und welches Ziel ist, war nicht zu erkennen. Bitte prüfen und wenn nötig tauschen.',
      sameName: 'Mehrere Richtungen heißen gleich. Unter „Tags“ unterscheidet sie „Über (via)“ oder ein eigener Name.', add: 'Variante hinzufügen', addTip: 'Kopiert die gewählte Richtung, danach Start, Ziel oder Zwischenpunkte ändern', drop: 'Entfernen', noPlan: 'Kein Fahrweg gefunden', stuck: (/** @type {string} */ name) => `${name}: kein Fahrweg. Start und Ziel ändern oder die Richtung entfernen.`, stops: 'Haltestellen', ways: 'Fahrweg', tags: 'Tags', checks: 'Prüfung',
      nWays: (/** @type {number} */ n) => plural(n, 'Weg', 'Wege'), nStops: (/** @type {number} */ n) => plural(n, 'Haltestelle', 'Haltestellen'), fine: '✓ ohne Fehler', nBad: (/** @type {number} */ n) => `✗ ${plural(n, 'Fehler', 'Fehler')}`, nWarn: (/** @type {number} */ n) => `! ${plural(n, 'Hinweis', 'Hinweise')}`,
      left: 'Noch in keiner Richtung', leftNone: '✓ Alle Wege der alten Relation sind verwendet.', leftWhy: 'Diese Wege der alten Relation gehen verloren, wenn sie in keiner Richtung vorkommen. Führen nur manche Fahrten dort entlang, lege eine neue Variante an. Führen alle dort entlang, ändere die gewählte Richtung.', asVariant: 'Neue Variante über diese Wege', asVariantTip: 'Legt eine zusätzliche Richtung an, die hier entlangfährt. Die vorhandenen bleiben, wie sie sind.', asVia: (/** @type {string} */ name) => `${name} über diese Wege führen`, asViaTip: 'Ändert die gewählte Richtung: Sie fährt dann hier entlang statt wie bisher.', show: 'Zeigen', more: (/** @type {number} */ n) => `und ${n} weitere`,
      others: 'Auch Straßen nutzen, die nicht in der alten Relation stehen (nur wo sie eine Lücke hat)', load: (/** @type {number} */ n) => `Umgebung nachladen (${plural(n, 'Kachel', 'Kacheln')})`, loadWhy: 'Erst dann sind alle Haltestellen, Abbiegeverbote und Straßen am Weg bekannt.', loading: (/** @type {number} */ n) => `Umgebung wird geladen, noch ${n} …`,
      master: 'Master-Relation', masterOld: (/** @type {string} */ name) => `Die neuen Richtungen kommen in den vorhandenen Master „${name}“.`, masterNew: 'Wird neu angelegt. Ein Tag je Zeile:', common: 'Tags für alle Richtungen, einer je Zeile', badTags: 'Eine Zeile hat nicht die Form Schlüssel=Wert.',
      start: 'Start', goal: 'Ziel', viaPoint: 'Zwischenpunkt', points: 'Start, Zwischenpunkte, Ziel', setStart: 'Als Start', setGoal: 'Als Ziel', addVia: 'Als Zwischenpunkt', append: 'In den Fahrweg einfügen', inId: 'In iD zeigen', noVia: 'Über diesen Weg geht es nicht.', removeWay: 'Aus dem Fahrweg nehmen', clear: 'Abwählen',
      manual: 'Der Fahrweg ist von Hand geändert.', again: 'Neu berechnen', foreign: 'neu', foreignTip: 'Stand nicht in der alten Relation', gap: 'Lücke', against: 'gegen die Einbahnrichtung', waysHint: 'Klick wählt (⇧ Bereich, ⌘/Strg einzeln), Ziehen verschiebt.', picked: (/** @type {number} */ n) => `${plural(n, 'Weg', 'Wege')} gewählt`,
      stopsHint: 'Haken: gehört zur Linie. Ziehen ändert die Reihenfolge.', fromOld: 'alte Relation', fromMap: 'aus der Karte', byHand: 'von Hand', stop: 'Halteposition', platform: 'Steig', unnamed: 'ohne Namen', all: 'Alle anhaken', none: 'Keine', unplaced: 'Haltestellen der alten Relation ohne Platz', unplacedWhy: 'Sie liegen auf der anderen Straßenseite, abseits des Fahrwegs oder doppelt.', take: 'Hier aufnehmen', noStops: 'Keine Haltestellen am Fahrweg gefunden. Umgebung nachladen.', sort: 'Nach Fahrweg sortieren', chosenStop: (/** @type {string} */ name) => `In iD gewählte Haltestelle „${name}“ aufnehmen`,
      name: 'Name', from: 'Start (from)', to: 'Ziel (to)', via: 'Über (via)', autoName: 'Name aus Start und Ziel', result: 'Tags dieser Richtung',
      noFindings: 'Keine Fehler und keine Hinweise.', notChecked: 'Nicht geprüft', noStop: 'Keine Haltestelle angehakt.', noEnds: 'Start oder Ziel (from, to) fehlt.',
      apply: 'Übernehmen', applyWhy: (/** @type {number} */ n, /** @type {boolean} */ fresh) => `Ein Schritt in iD, rückgängig zu machen: Die alte Relation wird zur ersten Richtung, ${n > 1 ? `${n - 1} neue ${n === 2 ? 'kommt' : 'kommen'} dazu` : 'keine kommt dazu'}, ${fresh ? 'ein Master wird angelegt' : 'der Master wird ergänzt'}. Hochgeladen wird nichts.`,
      okErrors: (/** @type {number} */ n) => `${plural(n, 'Fehler', 'Fehler')} trotzdem übernehmen`, okLeft: (/** @type {number} */ n) => `${plural(n, 'Weg', 'Wege')} der alten Relation weglassen`, okStops: (/** @type {number} */ n) => `${plural(n, 'Haltestelle', 'Haltestellen')} der alten Relation weglassen`,
      done: 'Umgewandelt und erneut geprüft', doneWhy: 'Geprüft wurden die neuen Relationen selbst, wie bei jeder anderen Linie. Noch ist nichts hochgeladen, gespeichert wird wie immer in iD.', undo: '↶ Umwandlung rückgängig', openLine: 'Linie öffnen', masterIs: 'Master', note: (/** @type {string} */ ref) => `Linie ${ref}: in Version 2 umgewandelt`,
      midway: 'Die Wege treffen sich hier mitten in einem Weg.', split: 'Hier teilen', splitTip: 'Teilt den Weg sofort in iD, als eigener Schritt. iD passt alle Linien an, die darauf fahren.', splits: (/** @type {number} */ n) => `An ${plural(n, 'Stelle biegt', 'Stellen biegt')} die Linie mitten in einem Weg ab. In Version 2 muss der Weg dort geteilt sein. Das ändert die Karte sofort, als eigener Schritt in iD.`, splitAll: (/** @type {number} */ n) => (n === 1 ? 'Weg teilen' : `An allen ${n} Stellen teilen`), noSplit: 'iD kann den Weg hier nicht teilen.',
      fit: 'Ganze Linie', tiles: 'Karte', legend: { on: 'gewählte Richtung', other: 'andere Richtungen', left: 'noch nicht verwendet', fresh: 'neu dazu' }, members: 'Mitglieder',
    },
    en: {
      title: 'Convert to version 2', close: 'Close', small: 'Collapse to see the map behind it', big: 'Expand', drives: 'Directions and variants', there: 'Way there', back: 'Way back', variant: 'Variant',
      trial: 'experimental', trialWhy: 'Experimental: the draft comes from the map alone, not from the timetable. Check every direction, every variant and every stop before you save.',
      trialDone: 'Check thoroughly before you save', trialList: ['Does the line really go this way, in each direction?', 'Does it call at every stop listed, and is none missing?', 'Are all variants there, and none that nobody drives?', 'Are name, start and destination of each relation right, and the master?'],
      crumbs: 'Small leftovers', smallWhy: (/** @type {number} */ n, /** @type {string} */ far) => `${plural(n, 'piece', 'pieces')}, ${far} in all. Mostly short pieces at roundabouts, bus bays or switches.`, smallShow: 'Look at each', smallHide: 'Collapse', smallOk: 'Looked at, may be left out',
      allAsk: (/** @type {number} */ n) => `${plural(n, 'stop comes', 'stops come')} from the map only. Perhaps another route calls there. Check with the timetable before you save.`, allYes: 'Tick all anyway', allOld: 'Only those of the old relation', cancel: 'Cancel', unsure: 'unchecked', unsureTip: 'Click if the line really calls here', fUnsure: (/** @type {number} */ n) => `${plural(n, 'stop', 'stops')} from the map ticked without a check.`,
      intro: 'Draft: the data stays as it is until you apply it.', swap: 'Swap start and destination', swapTip: 'Swaps from and to in both directions', guess: 'Start and destination are guessed from the shape of the network. Check them on the map and set them again if needed.', sides: 'It was not clear which end is the start. Please check, and swap if needed.',
      sameName: 'Several directions have the same name. Tell them apart under “Tags” with “Via” or a name of their own.', add: 'Add variant', addTip: 'Copies the chosen direction; then change its start, destination or points in between', drop: 'Remove', noPlan: 'No drive found', stuck: (/** @type {string} */ name) => `${name}: no drive. Change its ends or remove the direction.`, stops: 'Stops', ways: 'Ways', tags: 'Tags', checks: 'Checks',
      nWays: (/** @type {number} */ n) => plural(n, 'way', 'ways'), nStops: (/** @type {number} */ n) => plural(n, 'stop', 'stops'), fine: '✓ no errors', nBad: (/** @type {number} */ n) => `✗ ${plural(n, 'error', 'errors')}`, nWarn: (/** @type {number} */ n) => `! ${plural(n, 'hint', 'hints')}`,
      left: 'Not in any direction yet', leftNone: '✓ All ways of the old relation are used.', leftWhy: 'These ways of the old relation get lost unless a direction has them. If only some journeys go there, create a new variant. If all do, change the chosen direction.', asVariant: 'New variant along these ways', asVariantTip: 'Adds another direction that goes along here. The existing ones stay as they are.', asVia: (/** @type {string} */ name) => `Lead “${name}” along these ways`, asViaTip: 'Changes the chosen direction: it then goes along here instead.', show: 'Show', more: (/** @type {number} */ n) => `and ${n} more`,
      others: 'Also use roads that are not in the old relation (only where it has a hole)', load: (/** @type {number} */ n) => `Load surroundings (${plural(n, 'tile', 'tiles')})`, loadWhy: 'Only then all stops, turn restrictions and roads along the route are known.', loading: (/** @type {number} */ n) => `Loading surroundings, ${n} left …`,
      master: 'Route master', masterOld: (/** @type {string} */ name) => `The new directions go into the existing master “${name}”.`, masterNew: 'Will be created. One tag per line:', common: 'Tags for all directions, one per line', badTags: 'A line is not of the form key=value.',
      start: 'Start', goal: 'Destination', viaPoint: 'Point in between', points: 'Start, points in between, destination', setStart: 'Set as start', setGoal: 'Set as destination', addVia: 'Go through here', append: 'Insert into the ways', inId: 'Show in iD', noVia: 'There is no drive along this way.', removeWay: 'Take out of the ways', clear: 'Deselect',
      manual: 'The ways were changed by hand.', again: 'Work out again', foreign: 'new', foreignTip: 'Was not in the old relation', gap: 'gap', against: 'against the oneway', waysHint: 'Click selects (⇧ range, ⌘/Ctrl single), dragging moves.', picked: (/** @type {number} */ n) => `${plural(n, 'way', 'ways')} selected`,
      stopsHint: 'Tick: belongs to the route. Dragging changes the order.', fromOld: 'old relation', fromMap: 'from the map', byHand: 'by hand', stop: 'Stop position', platform: 'Platform', unnamed: 'no name', all: 'Tick all', none: 'None', unplaced: 'Stops of the old relation without a place', unplacedWhy: 'They are across the road, away from the ways, or there twice.', take: 'Add here', noStops: 'No stops found along the ways. Load the surroundings.', sort: 'Sort along the ways', chosenStop: (/** @type {string} */ name) => `Add the stop selected in iD, “${name}”`,
      name: 'Name', from: 'Start (from)', to: 'Destination (to)', via: 'Via (via)', autoName: 'Name from start and destination', result: 'Tags of this direction',
      noFindings: 'No errors and no hints.', notChecked: 'Not checked', noStop: 'No stop is ticked.', noEnds: 'Start or destination (from, to) is missing.',
      apply: 'Apply', applyWhy: (/** @type {number} */ n, /** @type {boolean} */ fresh) => `One step in iD that can be undone: the old relation becomes the first direction, ${n - 1} new ${n === 2 ? 'one is' : 'ones are'} added, ${fresh ? 'a master is created' : 'the master is extended'}. Nothing is uploaded.`,
      okErrors: (/** @type {number} */ n) => `Apply in spite of ${plural(n, 'error', 'errors')}`, okLeft: (/** @type {number} */ n) => `Leave out ${plural(n, 'way', 'ways')} of the old relation`, okStops: (/** @type {number} */ n) => `Leave out ${plural(n, 'stop', 'stops')} of the old relation`,
      done: 'Converted and checked again', doneWhy: 'The new relations themselves were checked, like any other route. Nothing is uploaded yet; save in iD as usual.', undo: '↶ Undo the conversion', openLine: 'Open route', masterIs: 'Master', note: (/** @type {string} */ ref) => `Route ${ref}: converted to version 2`,
      midway: 'The ways meet in the middle of a way here.', split: 'Split here', splitTip: 'Splits the way in iD at once, as a step of its own. iD adapts all routes that use it.', splits: (/** @type {number} */ n) => `At ${plural(n, 'place', 'places')} the route turns off in the middle of a way. Version 2 needs the way to be split there. This changes the map at once, as a step of its own in iD.`, splitAll: (/** @type {number} */ n) => (n === 1 ? 'Split the way' : `Split at all ${n} places`), noSplit: 'iD cannot split the way here.',
      fit: 'Whole route', tiles: 'Map', legend: { on: 'chosen direction', other: 'other directions', left: 'not used yet', fresh: 'newly added' }, members: 'members',
    },
  };

  const CSS = `
    .obm { position:fixed; z-index:10001; left:3vw; top:4vh; width:94vw; height:90vh; min-width:340px; min-height:300px; max-width:100vw; max-height:100vh; resize:both; overflow:hidden; display:flex; flex-direction:column; box-sizing:border-box;
      color-scheme:dark; background:#14181e; color:#eef2f6; border:1px solid #36404c; border-radius:10px; box-shadow:0 10px 40px #000a; font:13px/1.4 system-ui,sans-serif; text-align:left; }
    .obm.small { height:auto !important; min-height:0; width:420px !important; resize:none; }
    .obm * { box-sizing:border-box; }
    .obm button { font:inherit; color:#e8eaed; background:#2c343f; border:0; border-radius:5px; padding:3px 9px; min-height:26px; height:auto; width:auto; cursor:pointer; }
    .obm button:hover { background:#50555b; } .obm button.main { background:#2f6fdf; } .obm button.main:hover { background:#4581ea; } .obm button.on { background:#e8eaed; color:#14181e; } .obm button:disabled { opacity:.45; cursor:default; }
    .obm :focus-visible { outline:2px solid #8ab4f8; outline-offset:1px; }
    .obm-head,.obm-foot { display:flex; gap:8px; align-items:center; padding:8px 12px; background:#1a1f26; flex:none; flex-wrap:wrap; }
    .obm-foot > .main { margin-left:auto; padding:6px 18px; font-weight:600; } .obm-head { cursor:move; touch-action:none; flex-wrap:nowrap; } .obm-head b { flex:1; font-size:15px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .obm-body { flex:1; min-height:0; display:grid; grid-template-columns:minmax(250px,1fr) minmax(300px,2.3fr) minmax(320px,1.4fr); }
    .obm-col { min-height:0; min-width:0; overflow:auto; padding:10px; display:flex; flex-direction:column; gap:8px; } .obm-col > * { flex:none; }
    .obm-col.right { padding:0; gap:0; overflow:hidden; } .obm-top { padding:10px; display:flex; flex-direction:column; gap:8px; border-bottom:1px solid #2c343f; max-height:45%; overflow:auto; } .obm-col.right > .obm-list { flex:1; min-height:0; overflow:auto; padding:6px 10px; position:relative; }
    .obm-map { position:relative; min-height:0; overflow:hidden; background:#dfe3e6; } .obm-map svg { position:absolute; inset:0; width:100%; height:100%; cursor:grab; touch-action:none; user-select:none; }
    .obm-map [data-way] { cursor:pointer; } .obm-map .tools { position:absolute; right:8px; top:8px; display:flex; flex-direction:column; gap:5px; align-items:stretch; } .obm-map .legend { position:absolute; left:8px; bottom:8px; background:#14181edd; border-radius:6px; padding:5px 8px; display:flex; gap:12px; flex-wrap:wrap; }
    .obm-map .legend i { display:inline-block; width:18px; height:5px; border-radius:3px; margin-right:5px; vertical-align:middle; }
    .obm-map .bar { position:absolute; left:8px; right:120px; top:8px; background:#14181eee; border-radius:8px; padding:7px 9px; display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
    .obm-map .credit { position:absolute; right:6px; bottom:4px; font-size:11px; color:#333; background:#fffb; padding:0 4px; border-radius:3px; }
    .obm h4 { margin:6px 0 0; font-size:13px; font-weight:600; color:#c4c7cc; }
    .obm-card { border:2px solid transparent; background:#1f252d; border-radius:8px; padding:7px 9px; cursor:pointer; display:flex; flex-direction:column; gap:3px; } .obm-card.on { border-color:#8ab4f8; } .obm-card .swatch { display:inline-block; width:11px; height:11px; border-radius:50%; margin-right:6px; }
    .obm-line { display:flex; gap:6px; flex-wrap:wrap; align-items:center; } .obm-muted { color:#aab4c0; }
    .obm-tag { display:inline-block; border-radius:4px; padding:0 6px; background:#2c343f; white-space:nowrap; } .obm-tag.good { background:#1e6b3c; } .obm-tag.bad { background:#b3261e; } .obm-tag.warn { background:#8a5a00; } .obm-tag.fresh { background:#00626b; } .obm-tag.trial { background:#b45309; font-weight:600; } .obm button.unsure { background:#8a5a00; padding:0 6px; min-height:20px; }
    .obm-box { background:#1f252d; border-radius:7px; padding:7px 9px; display:flex; flex-direction:column; gap:5px; } .obm-box.bad { background:#3a1d1c; } .obm-box.warn { background:#3a3014; } .obm-box.good { background:#173b29; }
    .obm-row { display:flex; gap:8px; align-items:center; padding:4px 6px; border-radius:5px; cursor:pointer; touch-action:pan-y; } .obm-row:hover { background:#30353c; } .obm-row.on { background:#174ea6; } .obm-row.off { color:#aab4c0; } .obm-row.wrong { box-shadow:inset 3px 0 #ff6b60; }
    .obm-row .grow { flex:1; min-width:0; overflow-wrap:anywhere; } .obm-row .num { min-width:26px; text-align:right; color:#aab4c0; } .obm-row .hold { cursor:grab; color:#aab4c0; touch-action:none; padding:0 3px; }
    .obm .obr-icon { width:16px; height:16px; flex:none; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round; } .obm-kinds { display:inline-flex; gap:3px; color:#aab4c0; }
    .obm-tabs { display:flex; margin:-4px -10px 0; border-bottom:1px solid #36404c; } .obm button.obm-tab { flex:1; display:flex; flex-direction:column; align-items:center; gap:2px; padding:6px 4px 5px; border-radius:0; border-bottom:3px solid transparent; background:none; color:#aab4c0; font-size:11px; white-space:nowrap; } .obm button.obm-tab:hover { color:#eef2f6; background:none; } .obm button.obm-tab[aria-selected=true] { color:#eef2f6; font-weight:600; border-bottom-color:#8db8ff; } .obm-tab .obr-icon { width:20px; height:20px; }
    .obm-gap { color:#ffb4ab; padding:3px 6px 3px 40px; } .obm-drop { position:absolute; left:6px; right:6px; height:3px; background:#8ab4f8; border-radius:2px; pointer-events:none; }
    .obm input[type=text],.obm textarea { width:100%; font:inherit; color:#e8eaed; background:#14161a; border:1px solid #5f6368; border-radius:5px; padding:4px 7px; height:auto; min-height:0; } .obm textarea { font-family:ui-monospace,monospace; font-size:12px; resize:vertical; }
    .obm label { display:flex; gap:7px; align-items:flex-start; font-weight:400; color:inherit; } .obm label.field { flex-direction:column; gap:2px; } .obm input[type=checkbox] { width:16px; height:16px; margin:1px 0 0; flex:none; accent-color:#8ab4f8; }
    .obm-result { flex:1; min-height:0; overflow:auto; padding:14px; display:flex; flex-direction:column; gap:10px; } .obm-result > * { flex:none; }
    @media (max-width:900px) { .obm-body { display:block; overflow:auto; } .obm-col { overflow:visible; } .obm-map { height:50vh; } .obm-col.right > .obm-list { max-height:60vh; } }
  `;

  // ===========================================================================
  // 3. Window
  // ===========================================================================

  /**
   * @typedef {{ id: string, tags: Tags, members: Member[] }} Rel
   * @typedef {{ level: 'bad' | 'warn', text: string, points: Point[] }} Finding
   * @typedef {{ analysis: Analysis, findings: Finding[], notes: string[], misplaced: Set<string>, lines: Point[][] }} Verdict   misplaced: first members of halts out of order
   * @typedef {{ members: Member[], name: string, on: boolean, source: 'old' | 'map' | 'hand', metres: number, unsure?: boolean }} Stop   unsure: ticked together with all others
   * @typedef {{ name: string, from: string, to: string, via: string }} Own
   * @typedef {{ label: 'there' | 'back' | 'variant', via: string[], items: Item[], byHand: boolean, stops: Stop[], sorted: boolean, own: Own, namedByHand: boolean, verdict: Verdict | null, colour: string }} Drive
   * @typedef {{
   *   language: () => 'de' | 'en', graph: () => any, state: () => unknown, el: (tag: string, name: string, ...children: Array<Node | string | null | undefined | false>) => HTMLElement,
   *   button: (label: string, action: () => void, name?: string, title?: string) => HTMLButtonElement, clickable: (node: HTMLElement, action: (event: MouseEvent | KeyboardEvent) => void) => HTMLElement,
   *   nameOf: (x: Item) => string, lineOf: (w: Way) => Point[], lengthOf: (w: Way) => number, placeOf: (id: string) => Point[], isWay: (m: Member) => boolean, isStop: (m: Member) => boolean, stopRole: (tags: Tags) => 'stop' | 'platform' | null,
   *   icon: (name: string) => SVGSVGElement,
   *   roads: (r: Rel) => { waysAt: WaysAt, road: Road, forbidden: (from: string, node: string, to: string) => boolean }, stopsAlong: (r: Rel, ways: Member[]) => Stop[], along: (r: Rel, points: Point[]) => number, check: (r: Rel, draft: boolean) => Verdict,
   *   placesCalled: (name: string) => Point[], masterOf: (r: Rel) => Rel | null, near: (a: Point, b: Point) => Way[], show: (points: Point[]) => void, selected: () => any, moveTo: (items: Item[], keys: Set<number>, at: number, road: Road) => Item[], placeNew: (items: Item[], item: Item, road: Road) => Item[],
   *   tilesLeft: () => number, split: (spots: Array<{ node: string, ways: string[] }>) => boolean, load: () => void, isLoading: () => boolean, apply: (old: Rel, drives: Array<{ tags: Tags, members: Member[] }>, master: Rel | Tags, note: string) => { ids: string[], master: string } | null, undo: () => void, openRoute: (id: string) => void, message: () => string,
   * }} Api
   */

  /** Left over pieces shorter than this (metres) are listed together. */
  const SMALL = 100;
  const COLOURS = ['#1a73e8', '#e8590c', '#0b8043', '#9334e6', '#c2185b', '#7c5800', '#37474f'];
  const SVG_NS = 'http://www.w3.org/2000/svg';

  /** @param {Api} api @param {Parameters<typeof logic>[0]} core */
  function assistant(api, core) {
    const { el, button } = api, { plan, through, along, farthest, leftOver, touch, stopNamed, orientation } = logic(core);
    const text = () => TEXT[api.language()];
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);

    /** @type {HTMLElement | null} */ let panel = null;
    /** @type {null | { old: Rel, items: Item[], own: Set<string>, drives: Drive[], at: number, tab: 'stops' | 'ways' | 'tags' | 'checks', others: boolean, common: string, master: string, guessed: boolean, unsided: boolean,
     *   way: string, picked: Set<number>, anchor: number, okErrors: boolean, okLeft: boolean, okStops: boolean, okSmall: string, smallOpen: boolean, asking: boolean, state: unknown, message: string, small: boolean, result: { ids: string[], master: string } | null }} */
    let s = null;

    // --- Drafts ---------------------------------------------------------------------

    const wayOf = (/** @type {string} */ id) => /** @type {Way | null} */ (api.graph().hasEntity(id) || null);
    /** @returns {Roads} */
    const roads = () => {
      if (!s) throw new Error('closed');
      return { ...api.roads(s.old), wayOf, lengthOf: api.lengthOf, own: s.own, others: s.others };
    };
    const toItems = (/** @type {Way[]} */ ways) => ways.map((way, key) => ({ key, member: { id: way.id, type: 'way', role: '' }, way }));

    /** The relation a draft would become. The old id lets the checks leave out the old relation itself. @param {Drive} d @returns {Rel} */
    function draft(d) {
      if (!s) throw new Error('closed');
      return { id: s.old.id, tags: driveTags(s.old.tags, parseTags(s.common) ?? {}, d.own), members: [...d.stops.filter((x) => x.on).flatMap((x) => x.members), ...d.items.map((x) => x.member)] };
    }

    /** Stops along the draft; what was ticked, added or sorted by hand stays. @param {Drive} d */
    function findStops(d) {
      if (!s) return;
      const before = new Map(d.stops.map((x) => [x.members[0].id, x])), found = d.items.length ? api.stopsAlong(s.old, d.items.map((x) => x.member)) : [];
      const seen = new Set(found.flatMap((x) => x.members.map((m) => m.id)));
      for (const x of found) { const known = x.members.map((m) => before.get(m.id)).find(Boolean); if (known) { x.on = known.on; x.unsure = known.unsure; } }
      const hand = d.stops.filter((x) => x.source === 'hand' && !x.members.some((m) => seen.has(m.id)) && x.members.every((m) => api.graph().hasEntity(m.id)));
      const all = [...found, ...hand].sort((a, b) => a.metres - b.metres);
      if (d.sorted) {
        const rank = new Map(d.stops.map((x, i) => [x.members[0].id, i]));
        const kept = all.filter((x) => rank.has(x.members[0].id)).sort((a, b) => (rank.get(a.members[0].id) ?? 0) - (rank.get(b.members[0].id) ?? 0));
        for (const x of all) if (!kept.includes(x)) { const at = kept.findIndex((y) => y.metres > x.metres); kept.splice(at < 0 ? kept.length : at, 0, x); }
        d.stops = kept;
      } else d.stops = all;
    }

    /** @param {Drive} d */
    function judge(d) {
      if (!s) return;
      const t = text();
      if (!d.items.length) { d.verdict = null; return; }
      const r = draft(d), verdict = api.check(r, true);
      if (!d.stops.some((x) => x.on)) verdict.findings.push({ level: 'warn', text: t.noStop, points: [] });
      const unsure = d.stops.filter((x) => x.on && x.unsure);
      if (unsure.length) verdict.findings.push({ level: 'warn', text: t.fUnsure(unsure.length), points: unsure.flatMap((x) => api.placeOf(x.members[0].id)) });
      if ((!d.own.from || !d.own.to) && !verdict.findings.some((f) => /\((from|to)\)/.test(f.text))) verdict.findings.push({ level: 'warn', text: t.noEnds, points: [] });
      d.verdict = verdict;
    }

    /** Works out the drive from its points; one changed by hand only loses ways that are gone. @param {Drive} d */
    function work(d) {
      if (d.byHand) d.items = d.items.flatMap((x) => { const way = wayOf(x.member.id); return way ? [{ ...x, way }] : []; });
      else {
        d.via = d.via.filter((id, i) => wayOf(id) || i === 0 || i === d.via.length - 1);
        d.items = toItems(plan(d.via, roads())?.ways ?? []);
      }
      findStops(d);
      judge(d);
    }

    /** @param {Drive['label']} label @param {string[]} via @param {Own} own @returns {Drive} */
    const newDrive = (label, via, own) => ({ label, via, items: [], byHand: false, stops: [], sorted: false, own, namedByHand: false, verdict: null, colour: COLOURS.find((c) => !s?.drives.some((d) => d.colour === c)) ?? COLOURS[0] });

    /** @param {Drive} d */
    const rename = (d) => { if (s && !d.namedByHand) d.own.name = driveName(s.old.tags, d.own); };

    /** @param {Rel} old */
    function begin(old) {
      const own = old.members.filter(api.isWay), ways = /** @type {Way[]} */ ([...new Set(own.map((m) => wayOf(m.id)))].filter(Boolean));
      const common = commonTags(old.tags), stored = readFrame();
      s = {
        old, items: toItems(ways), own: new Set(ways.map((w) => w.id)), drives: [], at: 0, tab: 'stops', others: true, common: printTags(common), master: printTags(masterTags(old.tags)), guessed: true, unsided: false,
        way: '', picked: new Set(), anchor: -1, okErrors: false, okLeft: false, okStops: false, okSmall: '', smallOpen: false, asking: false, state: api.state(), message: '', small: false, result: null,
      };
      const { from = '', to = '' } = old.tags;
      const stops = old.members.filter(api.isStop).map((m) => ({ name: api.graph().hasEntity(m.id)?.tags.name || '', points: api.placeOf(m.id) }));
      const wayAt = (/** @type {{ points: Point[] } | null} */ stop) => {
        /** @type {Way | null} */ let best = null;
        let least = 80;
        if (stop?.points.length) for (const w of ways) for (const p of api.lineOf(w)) { const d = core.distance(p, stop.points[0]); if (d < least) { least = d; best = w; } }
        return best;
      };
      const named = [wayAt(stopNamed(stops, from)), wayAt(stopNamed(stops, to))];
      let pair = /** @type {[Way, Way] | null} */ (named[0] && named[1] && named[0] !== named[1] ? named : null);
      if (pair) s.guessed = false;
      else {
        pair = farthest(ways, api.lengthOf);
        if (pair) {
          const [a, b] = pair, side = orientation([api.lineOf(a)[0], api.lineOf(b)[0]], from ? api.placesCalled(from) : [], to ? api.placesCalled(to) : []);
          if (side < 0) pair = [b, a];
          s.unsided = !side;
        }
      }
      if (pair) {
        const [a, b] = pair;
        s.drives.push(newDrive('there', [a.id, b.id], { name: '', from, to, via: '' }));
        s.drives.push(newDrive('back', [b.id, a.id], { name: '', from: to, to: from, via: '' }));
        for (const d of s.drives) { rename(d); work(d); }
      }
      open(stored);
      fit();
    }

    /** Called whenever iD's data or selection changed. */
    function refresh() {
      if (!s) return;
      if (s.result && !s.result.ids.every((id) => api.graph().hasEntity(id))) s.result = null;
      const now = api.state();
      if (now !== s.state && !api.isLoading()) {
        s.state = now;
        const old = api.graph().hasEntity(s.old.id);
        if (!old) { close(); return; }
        if (!s.result && old.tags['public_transport:version'] !== '2') {
          s.old = old;
          const ways = /** @type {Way[]} */ ([...new Set(old.members.filter(api.isWay).map((/** @type {Member} */ m) => wayOf(m.id)))].filter(Boolean));
          s.items = toItems(ways);
          s.own = new Set(ways.map((w) => w.id));
          for (const d of s.drives) work(d);
        }
      }
      // Leaves the field alone in which somebody is typing.
      const typing = /** @type {HTMLElement | null} */ (document.activeElement);
      if (typing && panel?.contains(typing) && typing.matches('textarea,input[type=text]')) typing.addEventListener('blur', render, { once: true });
      else render();
    }

    /** What the drafts leave out. */
    function unused() {
      if (!s) return { groups: [], small: [], smallKey: '', ways: 0, stops: /** @type {Member[]} */ ([]) };
      const used = new Set(s.drives.flatMap((d) => d.items.map((x) => x.member.id))), stopped = new Set(s.drives.flatMap((d) => d.stops.filter((x) => x.on).flatMap((x) => x.members.map((m) => m.id))));
      const all = leftOver(/** @type {Way[]} */ (s.items.map((x) => x.way)), used, api.lengthOf), groups = all.filter((g) => g.metres >= SMALL), small = all.filter((g) => g.metres < SMALL);
      return { groups, small, smallKey: small.flatMap((g) => g.ways.map((w) => w.id)).sort().join(), ways: groups.reduce((sum, g) => sum + g.ways.length, 0), stops: s.old.members.filter((m) => api.isStop(m) && !stopped.has(m.id)) };
    }

    // --- What the buttons do ----------------------------------------------------------

    /** Changes the chosen direction. @param {(d: Drive) => void} task */
    function change(task) {
      const d = s?.drives[s.at];
      if (!s || !d) return;
      s.message = '';
      s.okErrors = s.okLeft = s.okStops = s.asking = false;
      task(d);
      render();
    }
    const setEnd = (/** @type {'first' | 'last'} */ end, /** @type {string} */ id) => change((d) => {
      d.via = end === 'first' ? [id, ...d.via.slice(1)] : [...d.via.slice(0, -1), id];
      d.byHand = false;
      if (s) s.guessed = false;
      work(d);
    });
    const goThrough = (/** @type {Way[]} */ ways) => change((d) => {
      const found = along(d.via, ways, roads());
      if (!found) { if (s) s.message = text().noVia; return; }
      d.via = found.via;
      d.byHand = false;
      work(d);
    });
    /** @param {Item[]} items @param {Set<number>} [keep]  Keys that stay selected */
    const setWays = (items, keep) => change((d) => {
      if (s) s.picked = new Set(items.flatMap((x, i) => (keep?.has(x.key) ? [i] : [])));
      d.items = items.map((x, key) => ({ ...x, key }));
      d.byHand = true;
      findStops(d);
      judge(d);
    });

    /** Places of all drafts where a way has to be split, each once. */
    function splits() {
      /** @type {Map<string, { node: string, ways: string[] }>} */ const spots = new Map();
      for (const d of s?.drives ?? []) for (const i of d.verdict?.analysis.gaps ?? []) { const x = touch(d.items[i - 1], d.items[i]); if (x) spots.set(x.node, { node: x.node, ways: [...new Set([...spots.get(x.node)?.ways ?? [], ...x.ways])] }); }
      return [...spots.values()];
    }
    /** @param {Array<{ node: string, ways: string[] }>} spots */
    function split(spots) {
      if (!s) return;
      s.picked.clear();
      s.message = api.split(spots) ? '' : api.message() || text().noSplit;
      refresh();
    }

    /** A copy of the direction that needs the smaller detour, led along these ways. @param {Way[]} ways */
    function variantAlong(ways) {
      if (!s) return;
      const base = roads(), [longest] = [...ways].sort((a, b) => api.lengthOf(b) - api.lengthOf(a));
      const options = s.drives.map((d) => ({ d, found: through(d.via, longest.id, base) })).filter((x) => x.found);
      // The detour compared with the drive as it is.
      const extra = (/** @type {typeof options[number]} */ x) => (x.found?.plan.cost ?? 0) - x.d.items.reduce((sum, i) => sum + (i.way ? api.lengthOf(i.way) : 0), 0);
      const [best] = options.sort((a, b) => extra(a) - extra(b));
      if (!best?.found) { s.message = text().noVia; render(); return; }
      addDrive(best.d, (along(best.d.via, ways, base) ?? best.found).via);
    }
    /** @param {Drive} from @param {string[]} via */
    function addDrive(from, via) {
      if (!s) return;
      const d = newDrive('variant', via, { ...from.own });
      if (from.byHand && via === from.via) { d.byHand = true; d.items = from.items; }
      d.stops = from.stops.map((x) => ({ ...x }));
      s.drives.push(d);
      work(d);
      s.at = s.drives.length - 1;
      s.picked.clear();
      s.message = '';
      render();
    }

    function apply() {
      if (!s) return;
      const master = api.masterOf(s.old) ?? parseTags(s.master);
      if (!master) return;
      const done = api.apply(s.old, s.drives.map(draft), master, text().note(s.old.tags.ref || s.old.tags.name || ''));
      if (done) { s.result = done; s.state = api.state(); s.message = ''; } else s.message = api.message();
      render();
    }

    // --- Frame ------------------------------------------------------------------------

    const STORE = 'obr-migrate';
    const readFrame = () => { try { return JSON.parse(localStorage.getItem(STORE) || 'null'); } catch { return null; } };
    const saveFrame = () => { if (panel && !s?.small) { const b = panel.getBoundingClientRect(); try { localStorage.setItem(STORE, JSON.stringify({ x: b.left, y: b.top, w: b.width, h: b.height })); } catch { /* private window */ } } };
    /** Inside the browser window, whatever its size was last time. */
    function place() {
      if (!panel) return;
      const b = panel.getBoundingClientRect();
      if (panel.style.left) { panel.style.left = `${Math.max(0, Math.min(b.left, innerWidth - b.width))}px`; panel.style.top = `${Math.max(0, Math.min(b.top, innerHeight - b.height))}px`; }
      drawMap();
    }

    /** @type {Record<'head' | 'left' | 'map' | 'right' | 'foot' | 'body' | 'bar' | 'result', HTMLElement> | null} */ let parts = null;
    /** @type {SVGSVGElement | null} */ let svg = null;
    /** @type {ResizeObserver | null} */ let watcher = null;

    /** @param {{ x: number, y: number, w: number, h: number } | null} stored */
    function open(stored) {
      panel?.remove();
      if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      panel = el('div', 'obm');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', text().title);
      // iD listens for keys on the whole page; typing here must not delete anything.
      for (const kind of /** @type {const} */ (['keydown', 'keyup', 'keypress', 'paste', 'copy', 'cut'])) panel.addEventListener(kind, (e) => e.stopPropagation());
      if (stored && stored.w > 300 && stored.x < innerWidth - 100 && stored.y < innerHeight - 100) Object.assign(panel.style, { left: `${Math.max(0, Math.min(stored.x, innerWidth - stored.w))}px`, top: `${Math.max(0, Math.min(stored.y, innerHeight - stored.h))}px`, width: `${Math.min(stored.w, innerWidth)}px`, height: `${Math.min(stored.h, innerHeight)}px` });
      svg = /** @type {SVGSVGElement} */ (document.createElementNS(SVG_NS, 'svg'));
      parts = { head: el('div', 'obm-head'), left: el('div', 'obm-col'), map: el('div', 'obm-map'), right: el('div', 'obm-col right'), foot: el('div', 'obm-foot'), body: el('div', 'obm-body'), bar: el('div', 'overlay'), result: el('div', 'obm-result') };
      parts.map.append(svg, parts.bar);
      parts.body.append(parts.left, parts.map, parts.right);
      parts.head.addEventListener('pointerdown', move);
      listenToMap(svg);
      document.body.append(panel);
      watcher?.disconnect();
      watcher = new ResizeObserver(() => { saveFrame(); drawMap(); });
      watcher.observe(panel);
      panel.addEventListener('pointerdown', () => { pressed = true; }, true);
      window.addEventListener('pointerup', release, true);
      window.addEventListener('pointercancel', release, true);
      window.addEventListener('resize', place);
      render();
    }
    function close() {
      watcher?.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      pressed = false;
      panel?.remove();
      panel = parts = svg = s = null;
    }
    /** @param {PointerEvent} down */
    function move(down) {
      if (!panel || down.button || /** @type {Element} */ (down.target).closest('button')) return;
      down.preventDefault();
      const box = panel.getBoundingClientRect(), dx = down.clientX - box.left, dy = down.clientY - box.top;
      follow((e) => { if (panel) { panel.style.left = `${Math.max(60 - box.width, Math.min(e.clientX - dx, innerWidth - 60))}px`; panel.style.top = `${Math.max(0, Math.min(e.clientY - dy, innerHeight - 40))}px`; } }, saveFrame);
    }
    /** Follows the pointer until it is released. @param {(e: PointerEvent) => void} onMove @param {(e: PointerEvent | null) => void} onEnd  null = cancelled */
    function follow(onMove, onEnd) {
      const stop = (/** @type {PointerEvent | null} */ e) => {
        window.removeEventListener('pointermove', onMove, true); window.removeEventListener('pointerup', up, true); window.removeEventListener('pointercancel', cancel, true); window.removeEventListener('keydown', key, true);
        onEnd(e);
      };
      const up = (/** @type {PointerEvent} */ e) => stop(e), cancel = () => stop(null);
      const key = (/** @type {KeyboardEvent} */ e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); stop(null); } };
      window.addEventListener('pointermove', onMove, true); window.addEventListener('pointerup', up, true); window.addEventListener('pointercancel', cancel, true); window.addEventListener('keydown', key, true);
    }

    // --- Map --------------------------------------------------------------------------

    // Web Mercator, the whole world is 1 × 1.
    const project = (/** @type {Point} */ [lon, lat]) => /** @type {Point} */ ([(lon + 180) / 360, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2]);
    const unproject = (/** @type {Point} */ [x, y]) => /** @type {Point} */ ([x * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI]);
    const camera = { x: 0.5, y: 0.35, zoom: 10, tiles: true };
    const size = () => ({ width: svg?.clientWidth || 600, height: svg?.clientHeight || 400 });
    /** @param {Point[]} [points] */
    function fit(points) {
      const list = (points?.length ? points : s?.items.flatMap((x) => (x.way ? api.lineOf(x.way) : [])) ?? []).map(project);
      if (!list.length) return;
      const xs = list.map((p) => p[0]), ys = list.map((p) => p[1]), [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)], { width, height } = size();
      camera.x = (x0 + x1) / 2; camera.y = (y0 + y1) / 2;
      camera.zoom = Math.max(3, Math.min(18, Math.log2(Math.min((width - 60) / 256 / Math.max(x1 - x0, 1e-9), (height - 90) / 256 / Math.max(y1 - y0, 1e-9)))));
      drawMap();
    }

    /** @param {SVGSVGElement} map */
    function listenToMap(map) {
      map.addEventListener('wheel', (e) => {
        e.preventDefault();
        const box = map.getBoundingClientRect(), dx = e.clientX - box.left - box.width / 2, dy = e.clientY - box.top - box.height / 2, before = 256 * 2 ** camera.zoom;
        camera.zoom = Math.max(3, Math.min(20, camera.zoom - Math.max(-1, Math.min(1, e.deltaY * (e.ctrlKey ? 0.01 : 0.003)))));
        const after = 256 * 2 ** camera.zoom;
        camera.x += dx / before - dx / after; camera.y += dy / before - dy / after;
        drawMap();
      }, { passive: false });
      map.addEventListener('pointerdown', (down) => {
        if (down.button) return;
        const { x, y } = camera, unit = 256 * 2 ** camera.zoom, hit = /** @type {Element} */ (down.target).closest('[data-way]')?.getAttribute('data-way') ?? '';
        let moved = false;
        follow((e) => {
          if (!moved && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 5) return;
          moved = true;
          camera.x = x - (e.clientX - down.clientX) / unit; camera.y = y - (e.clientY - down.clientY) / unit;
          drawMap();
        }, (e) => {
          if (!e || moved || !s) return;
          s.way = hit; s.message = '';
          const index = s.drives[s.at]?.items.findIndex((i) => i.member.id === hit) ?? -1;
          s.picked = new Set(hit && index >= 0 ? [index] : []);
          if (index >= 0 && s.tab === 'ways') { render(); parts?.right.querySelector(`[data-row="${index}"]`)?.scrollIntoView({ block: 'center' }); } else render();
        });
      });
    }

    let drawing = 0;
    /** Redraws at the next frame, however often it is called. */
    function drawMap() {
      if (drawing) return;
      drawing = requestAnimationFrame(() => { drawing = 0; paint(); });
    }
    function paint() {
      if (!svg || !s || s.small || s.result) return;
      const { width, height } = size(), unit = 256 * 2 ** camera.zoom, current = s.drives[s.at];
      const at = (/** @type {Point} */ p) => { const [x, y] = project(p); return /** @type {Point} */ ([(x - camera.x) * unit + width / 2, (y - camera.y) * unit + height / 2]); };
      /** @param {string} tag @param {Record<string, string | number>} attrs @param {string} [content] */
      const node = (tag, attrs, content) => { const n = document.createElementNS(SVG_NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); if (content) n.textContent = content; return n; };
      /** @type {Element[]} */ const out = [], /** @type {Element[]} */ top = [];
      if (camera.tiles) {
        const z = Math.max(0, Math.min(19, Math.round(camera.zoom))), n = 2 ** z, side = unit / n;
        for (let x = Math.floor((camera.x - width / 2 / unit) * n); x <= (camera.x + width / 2 / unit) * n; x++) {
          for (let y = Math.max(0, Math.floor((camera.y - height / 2 / unit) * n)); y <= Math.min(n - 1, (camera.y + height / 2 / unit) * n); y++) {
            out.push(node('image', { href: `https://tile.openstreetmap.org/${z}/${((x % n) + n) % n}/${y}.png`, x: (x / n - camera.x) * unit + width / 2, y: (y / n - camera.y) * unit + height / 2, width: side + 0.5, height: side + 0.5, opacity: 0.6 }));
          }
        }
      }
      /** @param {Way} way @param {string} stroke @param {number} thick @param {Record<string, string | number>} [more] */
      const line = (way, stroke, thick, more = {}) => {
        const points = api.lineOf(way).map(at);
        if (points.length < 2 || points.every(([x]) => x < 0) || points.every(([x]) => x > width) || points.every(([, y]) => y < 0) || points.every(([, y]) => y > height)) return null;
        out.push(node('path', { d: `M${points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}`, fill: 'none', stroke, 'stroke-width': thick, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'data-way': way.id, ...more }));
        return points;
      };
      const used = new Set(s.drives.flatMap((d) => d.items.map((x) => x.member.id)));
      // Loaded roads around: only near enough to pick one.
      if (camera.zoom >= 15) for (const way of api.near(unproject([camera.x - width / 2 / unit, camera.y + height / 2 / unit]), unproject([camera.x + width / 2 / unit, camera.y - height / 2 / unit]))) if (!used.has(way.id) && !s.own.has(way.id)) line(way, '#7a828c', 5, { 'stroke-opacity': 0.45 });
      for (const { way } of s.items) if (way && !used.has(way.id)) { line(way, '#5b2100', 8); line(way, '#ffd43b', 5, { 'stroke-dasharray': '9 6' }); }
      s.drives.forEach((d, i) => { if (i !== s?.at) for (const { way } of d.items) if (way) line(way, d.colour, 3, { 'stroke-opacity': 0.75 }); });
      if (current) {
        const passes = current.verdict?.analysis.passes ?? [], wrong = new Set(current.verdict?.analysis.wrong);
        for (const { way } of current.items) if (way) line(way, '#ffffff', 10);
        current.items.forEach((x, i) => {
          if (!x.way || !s) return;
          const picked = s.picked.has(x.key), points = line(x.way, wrong.has(i) ? '#d93025' : s.own.has(x.way.id) ? current.colour : '#00a3b4', picked ? 9 : 6, picked ? { stroke: '#111' } : {});
          const pass = passes[i];
          if (!points || !pass || pass.ring) return;
          if (pass.enter !== x.way.nodes[0]) points.reverse();
          const lengths = points.map((p, k) => (k ? Math.hypot(p[0] - points[k - 1][0], p[1] - points[k - 1][1]) : 0)), total = lengths.reduce((a, b) => a + b, 0);
          if (total < 40) return;
          let k = 1, left = total / 2;
          while (k < points.length - 1 && left > lengths[k]) left -= lengths[k++];
          const [a, b] = [points[k - 1], points[k]], f = left / (lengths[k] || 1);
          top.push(node('path', { d: 'M-3 -4L3 0L-3 4', fill: 'none', stroke: '#fff', 'stroke-width': 2, 'pointer-events': 'none', transform: `translate(${a[0] + (b[0] - a[0]) * f} ${a[1] + (b[1] - a[1]) * f}) rotate(${Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI})` }));
        });
        for (const i of current.verdict?.analysis.gaps ?? []) {
          const [a, b] = [current.verdict?.lines[i - 1], current.verdict?.lines[i]];
          if (!a?.length || !b?.length) continue;
          const [p, q] = [at(a[a.length - 1]), at(b[0])];
          top.push(node('line', { x1: p[0], y1: p[1], x2: q[0], y2: q[1], stroke: '#d93025', 'stroke-width': 3, 'stroke-dasharray': '4 4' }), ...[p, q].map(([cx, cy]) => node('circle', { cx, cy, r: 7, fill: '#d93025', stroke: '#fff', 'stroke-width': 2 })));
        }
        let number = 0;
        for (const stop of current.stops) {
          if (stop.on) number++;
          const [p] = api.placeOf(stop.members[0].id);
          if (!p) continue;
          const [x, y] = at(p), big = camera.zoom >= 13.5;
          if (x < -20 || y < -20 || x > width + 20 || y > height + 20 || (!stop.on && !big)) continue;
          const circle = node('circle', { cx: x, cy: y, r: big ? 10 : 4, fill: stop.on ? '#202124' : '#fff', stroke: stop.on ? '#fff' : '#5f6368', 'stroke-width': 2 });
          circle.append(node('title', {}, stop.name));
          top.push(circle);
          if (big && stop.on) top.push(node('text', { x, y: y + 4, 'text-anchor': 'middle', fill: '#fff', 'font-size': 11, 'font-family': 'system-ui', 'pointer-events': 'none' }, String(number)));
        }
        current.via.forEach((id, i) => {
          const way = wayOf(id), points = way && api.lineOf(way);
          if (!points?.length) return;
          const [x, y] = at(points[Math.floor(points.length / 2)]), last = i === current.via.length - 1, label = i ? (last ? 'B' : String(i)) : 'A';
          top.push(node('path', { d: `M${x} ${y}l-9 -14a11 11 0 1 1 18 0z`, fill: i && !last ? '#5f6368' : current.colour, stroke: '#fff', 'stroke-width': 2, 'pointer-events': 'none' }), node('text', { x, y: y - 16, 'text-anchor': 'middle', fill: '#fff', 'font-size': 12, 'font-weight': 700, 'font-family': 'system-ui', 'pointer-events': 'none' }, label));
        });
      }
      const chosen = s.way && wayOf(s.way);
      if (chosen) line(chosen, '#111111', 4, { 'stroke-dasharray': '2 7', 'pointer-events': 'none' });
      svg.replaceChildren(...out, ...top);
    }

    // --- Lists ------------------------------------------------------------------------

    /** Drags a row; `drop` gets the place in front of which it lands. @param {HTMLElement} handle @param {HTMLElement} list @param {() => void} grab @param {(at: number) => void} drop */
    function draggable(handle, list, grab, drop) {
      handle.addEventListener('pointerdown', (down) => {
        if (down.button || /** @type {Element} */ (down.target).closest('button,input')) return;
        const mark = el('div', 'obm-drop');
        let at = -1, y = down.clientY, active = false;
        const aim = () => {
          const box = list.getBoundingClientRect();
          if (y < box.top + 40) list.scrollTop -= 12; else if (y > box.bottom - 40) list.scrollTop += 12;
          const rows = /** @type {HTMLElement[]} */ ([...list.querySelectorAll('[data-row]')]);
          const next = rows.find((r) => { const b = r.getBoundingClientRect(); return y < b.top + b.height / 2; }), last = rows[rows.length - 1];
          at = next ? Number(next.dataset.row) : rows.length;
          const edge = next ? next.getBoundingClientRect().top : last?.getBoundingClientRect().bottom ?? box.top;
          mark.style.top = `${edge - box.top + list.scrollTop - 2}px`;
        };
        /** @type {ReturnType<typeof setInterval> | undefined} */ let timer;
        follow((e) => {
          y = e.clientY;
          if (!active && Math.abs(y - down.clientY) < 5) return;
          e.preventDefault();
          if (!active) { active = true; grab(); list.append(mark); timer = setInterval(aim, 40); }
          aim();
        }, (e) => {
          clearInterval(timer);
          mark.remove();
          if (!active) return;
          // The click that follows belongs to the drag.
          const swallow = (/** @type {Event} */ c) => { c.stopPropagation(); c.preventDefault(); };
          window.addEventListener('click', swallow, { capture: true, once: true });
          setTimeout(() => window.removeEventListener('click', swallow, true), 0);
          if (e && at >= 0) drop(at); else render();
        });
      });
    }

    /** @param {string} label @param {boolean} on @param {(on: boolean) => void} action */
    function tick(label, on, action) {
      const input = /** @type {HTMLInputElement} */ (el('input', ''));
      input.type = 'checkbox';
      input.checked = on;
      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('change', () => action(input.checked));
      if (!label) return input;
      return el('label', '', input, label);
    }
    /** @param {string} label @param {string} value @param {(value: string) => void} action @param {number} [rows] */
    function field(label, value, action, rows) {
      const input = /** @type {HTMLInputElement | HTMLTextAreaElement} */ (el(rows ? 'textarea' : 'input', ''));
      if (rows) /** @type {HTMLTextAreaElement} */ (input).rows = rows; else /** @type {HTMLInputElement} */ (input).type = 'text';
      input.value = value;
      input.spellcheck = false;
      input.addEventListener('change', () => action(input.value.trim()));
      return el('label', 'field', el('span', 'obm-muted', label), input);
    }
    const pointsOf = (/** @type {Array<Way | null>} */ ways) => ways.flatMap((w) => (w ? api.lineOf(w) : []));
    const count = (/** @type {Verdict | null} */ v, /** @type {'bad' | 'warn'} */ level) => v?.findings.filter((f) => f.level === level).length ?? 0;
    /** @param {Verdict | null} v */
    function marks(v) {
      const t = text(), bad = count(v, 'bad'), warn = count(v, 'warn');
      return [bad > 0 && el('span', 'obm-tag bad', t.nBad(bad)), warn > 0 && el('span', 'obm-tag warn', t.nWarn(warn)), !!v && !bad && !warn && el('span', 'obm-tag good', t.fine)];
    }
    /** @param {Verdict} v @param {(points: Point[]) => void} show */
    function findings(v, show) {
      const t = text(), order = { bad: 0, warn: 1 };
      const list = [...v.findings].sort((a, b) => order[a.level] - order[b.level]).map((f) => el('div', `obm-box ${f.level}`, el('div', '', f.text), f.points.length > 0 && el('div', 'obm-line', button(t.show, () => show(f.points)))));
      if (!list.length) list.push(el('div', 'obm-box good', t.noFindings));
      if (v.notes.length) list.push(el('div', 'obm-muted', el('b', '', t.notChecked), ...v.notes.map((n) => el('div', '', `• ${n}`))));
      return list;
    }

    /** @param {ReturnType<typeof unused>} rest */
    function renderLeft(rest) {
      if (!s) return [];
      const t = text(), { drives } = s, current = drives[s.at], master = api.masterOf(s.old), tiles = api.tilesLeft();
      const spots = splits();
      const load = button(api.isLoading() ? t.loading(tiles) : t.load(tiles), api.load, 'main');
      load.disabled = api.isLoading();
      return [
        el('div', 'obm-box warn', el('b', '', t.trialWhy)),
        el('div', 'obm-muted', t.intro),
        tiles > 0 && el('div', 'obm-box warn', t.loadWhy, el('div', 'obm-line', load)),
        spots.length > 0 && el('div', 'obm-box warn', t.splits(spots.length), el('div', 'obm-line', button(t.splitAll(spots.length), () => split(spots), 'main', t.splitTip))),
        s.guessed && drives.length > 0 && el('div', 'obm-box warn', t.guess),
        s.unsided && el('div', 'obm-box warn', t.sides),
        new Set(drives.map((d) => d.own.name)).size < drives.length && el('div', 'obm-box warn', t.sameName),
        el('h4', '', t.drives),
        ...drives.map((d, i) => {
          const metres = d.items.reduce((sum, x) => sum + (x.way ? api.lengthOf(x.way) : 0), 0), swatch = el('span', 'swatch');
          swatch.style.background = d.colour;
          const card = el('div', `obm-card${i === s?.at ? ' on' : ''}`, el('div', '', swatch, el('b', '', `${t[d.label]}: ${[d.own.from, d.own.via, d.own.to].filter(Boolean).join(' → ')}`)),
            el('div', 'obm-muted', d.items.length ? `${km(metres)} · ${t.nWays(d.items.length)} · ${t.nStops(d.stops.filter((x) => x.on).length)}` : t.noPlan),
            el('div', 'obm-line', !d.items.length && el('span', 'obm-tag bad', t.noPlan), ...marks(d.verdict), i === s?.at && drives.length > 1 && button(t.drop, () => { if (s) { s.drives.splice(i, 1); s.at = 0; s.picked.clear(); render(); } })));
          return api.clickable(card, () => { if (s) { s.at = i; s.asking = false; s.picked.clear(); s.way = ''; s.message = ''; render(); } });
        }),
        el('div', 'obm-line', drives.length > 1 && button(t.swap, () => {
          if (!s) return;
          for (const d of s.drives) { [d.own.from, d.own.to] = [d.own.to, d.own.from]; rename(d); judge(d); }
          s.unsided = false;
          render();
        }, '', t.swapTip), drives.length > 0 && button(t.add, () => { const d = s?.drives[s.at]; if (d) addDrive(d, d.via); }, '', t.addTip)),
        tick(t.others, s.others, (on) => { if (s) { s.others = on; for (const d of s.drives) if (!d.byHand) work(d); render(); } }),
        el('h4', '', t.left),
        rest.groups.length > 0 ? el('div', 'obm-muted', t.leftWhy) : !rest.small.length && el('div', 'obm-box good', t.leftNone),
        ...rest.groups.slice(0, 15).map((g) => el('div', 'obm-box', el('div', '', `${[...new Set(toItems(g.ways).map(api.nameOf))].slice(0, 3).join(', ')} · ${km(g.metres)} · ${t.nWays(g.ways.length)}`),
          el('div', 'obm-line', button(t.show, () => fit(pointsOf(g.ways))), button(t.asVariant, () => variantAlong(g.ways), '', t.asVariantTip), current && button(t.asVia(t[current.label]), () => goThrough(g.ways), '', t.asViaTip)))),
        rest.small.length > 0 && el('div', 'obm-box', el('b', '', t.crumbs), el('div', 'obm-muted', t.smallWhy(rest.small.length, km(rest.small.reduce((sum, g) => sum + g.metres, 0)))),
          el('div', 'obm-line', button(s.smallOpen ? t.smallHide : t.smallShow, () => { if (s) { s.smallOpen = !s.smallOpen; render(); } })),
          ...(s.smallOpen ? rest.small.map((g) => el('div', 'obm-line', button(t.show, () => fit(pointsOf(g.ways))), `${[...new Set(toItems(g.ways).map(api.nameOf))].slice(0, 2).join(', ')} · ${km(g.metres)}`)) : []),
          tick(t.smallOk, s.okSmall === rest.smallKey, (on) => { if (s) { s.okSmall = on ? rest.smallKey : ''; render(); } })),
        rest.groups.length > 15 && el('div', 'obm-muted', t.more(rest.groups.length - 15)),
        el('h4', '', t.master),
        ...(master ? [el('div', 'obm-muted', t.masterOld(master.tags.name || master.tags.ref || master.id))] : [field(t.masterNew, s.master, (v) => { if (s) { s.master = v; render(); } }, 7), !parseTags(s.master) && el('div', 'obm-box bad', t.badTags)]),
      ];
    }

    /** @param {Drive} d @param {HTMLElement} list @param {ReturnType<typeof unused>} rest */
    function renderStops(d, list, rest) {
      if (!s) return [];
      const t = text(), chosen = api.selected(), role = chosen && api.stopRole(chosen.tags);
      /** @param {Member} m */
      const take = (m) => change((x) => {
        const e = api.graph().hasEntity(m.id), points = api.placeOf(m.id);
        x.stops = x.stops.filter((y) => !y.members.some((n) => n.id === m.id));
        const metres = api.along({ ...draft(x), members: x.items.map((i) => i.member) }, points), at = x.stops.findIndex((y) => y.metres > metres);
        x.stops.splice(at < 0 ? x.stops.length : at, 0, { members: [{ id: m.id, type: m.type, role: api.stopRole(e.tags) ?? 'platform' }], name: e.tags.name || '', on: true, source: 'hand', metres });
        judge(x);
      });
      /** Stop position and platform as drawings. @param {Member[]} members */
      const kindsOf = (members) => { const node = el('span', 'obm-kinds'); for (const m of members) node.append(api.icon(m.role.startsWith('stop') ? 'stop' : 'platform')); node.title = members.map((m) => (m.role.startsWith('stop') ? t.stop : t.platform)).join(' + '); return node; };
      let number = 0;
      d.stops.forEach((x, i) => {
        if (x.on) number++;
        const hold = el('span', 'hold', '⠿');
        const row = el('div', `obm-row${x.on ? '' : ' off'}${x.on && d.verdict?.misplaced.has(x.members[0].id) ? ' wrong' : ''}`, hold, tick('', x.on, (on) => change((y) => { y.stops[i].on = on; y.stops[i].unsure = false; judge(y); })), el('span', 'num', x.on ? String(number) : '–'),
          el('span', 'grow', el('b', '', x.name || t.unnamed)), kindsOf(x.members), x.on && x.unsure && button(t.unsure, () => change((y) => { y.stops[i].unsure = false; judge(y); }), 'unsure', t.unsureTip), x.source !== 'old' && el('span', 'obm-tag fresh', { map: t.fromMap, hand: t.byHand }[x.source]));
        if (x.source === 'old') row.title = t.fromOld;
        row.dataset.row = String(i);
        api.clickable(row, () => { const p = api.placeOf(x.members[0].id); if (p.length) { fit(p); camera.zoom = 17; drawMap(); } });
        draggable(hold, list, () => {}, (at) => change((y) => { const [one] = y.stops.splice(i, 1); y.stops.splice(at > i ? at - 1 : at, 0, one); y.sorted = true; judge(y); }));
        list.append(row);
      });
      if (!d.stops.length) list.append(el('div', 'obm-muted', t.noStops));
      const missing = rest.stops.filter((m) => !d.stops.some((x) => x.members.some((n) => n.id === m.id)));
      if (missing.length) {
        list.append(el('h4', '', t.unplaced), el('div', 'obm-muted', t.unplacedWhy), ...missing.map((m) => el('div', 'obm-row', el('span', 'grow', api.graph().hasEntity(m.id)?.tags.name || t.unnamed, ' ', el('span', 'obm-muted', m.role)), button(t.show, () => { fit(api.placeOf(m.id)); camera.zoom = 17; drawMap(); }), button(t.take, () => take(m)))));
      }
      /** @param {boolean} map  Those from the map, too; they stay marked as unchecked */
      const tickAll = (map) => change((x) => {
        for (const y of x.stops) {
          if (y.on || (y.source === 'map' && !map)) continue;
          y.on = true;
          y.unsure = y.source === 'map';
        }
        judge(x);
      });
      const strange = d.stops.filter((x) => !x.on && x.source === 'map').length;
      return [el('div', 'obm-muted', t.stopsHint), s.asking && strange > 0 && el('div', 'obm-box warn', t.allAsk(strange), el('div', 'obm-line', button(t.allYes, () => tickAll(true)), button(t.allOld, () => tickAll(false)), button(t.cancel, () => { if (s) { s.asking = false; render(); } }))), el('div', 'obm-line', button(t.all, () => { if (strange) { if (s) { s.asking = true; render(); } } else tickAll(true); }), button(t.none, () => change((x) => { for (const y of x.stops) { y.on = false; y.unsure = false; } judge(x); })),
        d.sorted && button(t.sort, () => change((x) => { x.sorted = false; x.stops.sort((a, b) => a.metres - b.metres); judge(x); })),
        !!role && !d.stops.some((x) => x.on && x.members.some((m) => m.id === chosen.id)) && button(t.chosenStop(chosen.tags.name || chosen.id), () => take({ id: chosen.id, type: chosen.type, role })))];
    }

    /** @param {Drive} d @param {HTMLElement} list */
    function renderWays(d, list) {
      if (!s) return [];
      const t = text(), { analysis } = d.verdict ?? {}, gaps = new Set(analysis?.gaps), wrong = new Set(analysis?.wrong), { road } = api.roads(s.old), { own } = s;
      d.items.forEach((x, i) => {
        const spot = gaps.has(i) && touch(d.items[i - 1], x);
        if (gaps.has(i)) list.append(el('div', 'obm-gap', `✕ ${t.gap} `, spot && `– ${t.midway} `, spot && button(t.split, () => split([spot]), '', t.splitTip)));
        const row = el('div', `obm-row${s?.picked.has(x.key) ? ' on' : ''}${wrong.has(i) ? ' wrong' : ''}`, el('span', 'num', String(i + 1)), el('span', 'grow', api.nameOf(x)), wrong.has(i) && el('span', 'obm-tag bad', t.against),
          !own.has(x.member.id) && Object.assign(el('span', 'obm-tag fresh', t.foreign), { title: t.foreignTip }), el('span', 'obm-muted', x.way ? km(api.lengthOf(x.way)) : ''));
        row.dataset.row = String(i);
        row.title = x.member.id;
        api.clickable(row, (event) => {
          if (!s) return;
          if (event.shiftKey && s.anchor >= 0) for (let k = Math.min(s.anchor, i); k <= Math.max(s.anchor, i); k++) s.picked.add(k);
          else if (event.metaKey || event.ctrlKey) { if (!s.picked.delete(x.key)) s.picked.add(x.key); } else s.picked = new Set([x.key]);
          s.anchor = i; s.way = x.member.id;
          const points = pointsOf([x.way]).map(project), { width, height } = size(), unit = 256 * 2 ** camera.zoom;
          if (!points.some(([px, py]) => Math.abs(px - camera.x) * unit < width / 2 && Math.abs(py - camera.y) * unit < height / 2)) { [camera.x, camera.y] = points[0]; camera.zoom = Math.max(camera.zoom, 15); }
          render();
        });
        draggable(row, list, () => { if (s && !s.picked.has(x.key)) s.picked = new Set([x.key]); }, (at) => { if (s) setWays(api.moveTo(d.items, s.picked, at, road), new Set(s.picked)); });
        list.append(row);
      });
      const n = s.picked.size;
      return [
        el('div', 'obm-muted', t.points),
        el('div', 'obm-line', ...d.via.map((id, i) => {
          const way = wayOf(id), last = i === d.via.length - 1, name = `${i ? (last ? 'B' : i) : 'A'} ${way ? api.nameOf(toItems([way])[0]) : id}`;
          return el('span', 'obm-tag', name, ' ', i > 0 && !last && button('✕', () => change((x) => { x.via = x.via.filter((_v, k) => k !== i); x.byHand = false; work(x); }), '', `${t.drop}: ${name}`));
        })),
        d.byHand && el('div', 'obm-box warn', t.manual, el('div', 'obm-line', button(t.again, () => change((x) => { x.byHand = false; if (s) s.picked.clear(); work(x); })))),
        n > 0 ? el('div', 'obm-line', el('b', '', t.picked(n)), button(t.removeWay, () => { if (s) { const { picked } = s; setWays(d.items.filter((x) => !picked.has(x.key))); } }), button(t.clear, () => { if (s) { s.picked.clear(); s.way = ''; render(); } })) : el('div', 'obm-muted', t.waysHint),
      ];
    }

    /** @param {Drive} d @param {HTMLElement} list */
    function renderTags(d, list) {
      if (!s) return;
      const t = text(), set = (/** @type {keyof Own} */ key) => (/** @type {string} */ v) => change((x) => { x.own[key] = v; if (key === 'name') x.namedByHand = !!v; if (key !== 'name' || !v) rename(x); judge(x); });
      list.append(field(t.from, d.own.from, set('from')), field(t.to, d.own.to, set('to')), field(t.via, d.own.via, set('via')), field(t.name, d.own.name, set('name')));
      if (d.namedByHand) list.append(el('div', 'obm-line', button(t.autoName, () => change((x) => { x.namedByHand = false; rename(x); judge(x); }))));
      list.append(field(t.common, s.common, (v) => { if (s) { s.common = v; for (const x of s.drives) judge(x); render(); } }, 10));
      if (!parseTags(s.common)) list.append(el('div', 'obm-box bad', t.badTags));
      list.append(el('h4', '', t.result), el('div', 'obm-muted', ...Object.entries(draft(d).tags).map(([k, v]) => el('div', '', `${k}=${v}`))));
    }

    function renderRight(/** @type {ReturnType<typeof unused>} */ rest) {
      const d = s?.drives[s.at];
      if (!s || !d) return [el('div', 'obm-top', text().noPlan)];
      const t = text(), list = el('div', 'obm-list'), { tab } = s;
      list.dataset.kind = `${s.at} ${tab}`;
      const count_ = { stops: d.stops.filter((x) => x.on).length, ways: d.items.length, tags: 0, checks: d.verdict?.findings.length ?? 0 };
      const tabs = el('div', 'obm-tabs', ...(/** @type {const} */ (['stops', 'ways', 'tags', 'checks'])).map((name) => {
        const node = button(count_[name] ? `${t[name]} ${count_[name]}` : t[name], () => { if (s) { s.tab = name; render(); } }, 'obm-tab');
        node.prepend(api.icon({ stops: 'halts', ways: 'ways', tags: 'tag', checks: 'checks' }[name]));
        node.setAttribute('role', 'tab');
        node.setAttribute('aria-selected', String(tab === name));
        return node;
      }));
      tabs.setAttribute('role', 'tablist');
      /** @type {Array<HTMLElement | false | string>} */ let above = [];
      if (tab === 'stops') above = renderStops(d, list, rest);
      else if (tab === 'ways') above = renderWays(d, list);
      else if (tab === 'tags') { renderTags(d, list); list.style.display = 'flex'; list.style.flexDirection = 'column'; list.style.gap = '9px'; }
      else { list.append(...(d.verdict ? findings(d.verdict, fit) : [el('div', 'obm-box bad', t.noPlan)])); list.style.display = 'flex'; list.style.flexDirection = 'column'; list.style.gap = '7px'; }
      return [el('div', 'obm-top', tabs, ...above), list];
    }

    /** Over the map: what can be done with the way that was clicked. */
    function renderBar() {
      if (!s) return [];
      const t = text(), way = s.way && wayOf(s.way), d = s.drives[s.at], id = s.way;
      const swatch = (/** @type {string} */ colour, /** @type {string} */ label) => { const i = el('i', ''); i.style.background = colour; return el('span', '', i, label); };
      return [
        way && d ? el('div', 'bar', el('b', '', api.nameOf(toItems([way])[0])), el('span', 'obm-muted', km(api.lengthOf(way))), button(t.setStart, () => setEnd('first', id)), button(t.addVia, () => goThrough([way])), button(t.setGoal, () => setEnd('last', id)),
          !d.items.some((x) => x.member.id === id) && button(t.append, () => setWays(api.placeNew(d.items, { key: d.items.length, member: { id, type: 'way', role: '' }, way }, api.roads(/** @type {Rel} */ (s?.old)).road), new Set([d.items.length]))),
          button(t.inId, () => { if (s) { s.small = true; api.show(api.lineOf(way)); render(); } }), button('✕', () => { if (s) { s.way = ''; s.picked.clear(); render(); } }, '', t.clear), s.message && el('b', '', s.message)) : s.message && el('div', 'bar', s.message),
        el('div', 'tools', button('+', () => { camera.zoom = Math.min(20, camera.zoom + 1); drawMap(); }), button('−', () => { camera.zoom = Math.max(3, camera.zoom - 1); drawMap(); }), button(t.fit, () => fit()), button(t.tiles, () => { camera.tiles = !camera.tiles; render(); }, camera.tiles ? 'on' : '')),
        el('div', 'legend', swatch(d?.colour ?? '#888', t.legend.on), swatch(s.drives.find((x) => x !== d)?.colour ?? '#888', t.legend.other), swatch('#ffd43b', t.legend.left), swatch('#00a3b4', t.legend.fresh)),
        camera.tiles && el('div', 'credit', '© OpenStreetMap contributors'),
      ];
    }

    /** @param {ReturnType<typeof unused>} rest */
    function renderFoot(rest) {
      if (!s) return [];
      const t = text(), { drives } = s, errors = drives.reduce((sum, d) => sum + count(d.verdict, 'bad'), 0), fresh = !api.masterOf(s.old);
      const broken = !drives.length || drives.some((d) => !d.items.length) || !parseTags(s.common) || (fresh && !parseTags(s.master));
      const go = button(t.apply, apply, 'main');
      go.disabled = broken || api.isLoading() || (errors > 0 && !s.okErrors) || (rest.ways > 0 && !s.okLeft) || (rest.small.length > 0 && s.okSmall !== rest.smallKey) || (rest.stops.length > 0 && !s.okStops);
      const ok = (/** @type {'okErrors' | 'okLeft' | 'okStops'} */ key, /** @type {string} */ label) => tick(label, !!s?.[key], (on) => { if (s) { s[key] = on; render(); } });
      const why = el('span', 'obm-muted', t.applyWhy(drives.length, fresh));
      why.style.flex = '1 1 260px';
      const empty = drives.find((d) => !d.items.length);
      return [why, empty && el('b', '', t.stuck(t[empty.label])), errors > 0 && ok('okErrors', t.okErrors(errors)), rest.ways > 0 && ok('okLeft', t.okLeft(rest.ways)), rest.stops.length > 0 && ok('okStops', t.okStops(rest.stops.length)), s.message && !s.way && el('b', '', s.message), go];
    }

    /** After applying: the relations as they are now, checked like any other route. @param {{ ids: string[], master: string }} result */
    function renderResult({ ids, master }) {
      const t = text(), graph = api.graph(), top = graph.hasEntity(master), unsure = s?.drives.reduce((sum, d) => sum + d.stops.filter((x) => x.on && x.unsure).length, 0) ?? 0;
      const leave = (/** @type {string} */ id) => { close(); api.openRoute(id); };
      return [
        el('h4', '', t.done), el('div', 'obm-muted', t.doneWhy),
        el('div', 'obm-box warn', el('b', '', `${t.trialDone} (${t.trial})`), unsure > 0 && el('b', '', t.fUnsure(unsure)), ...t.trialList.map((x) => el('div', '', `• ${x}`))),
        ...ids.map((id) => {
          const r = graph.entity(id), v = api.check(r, false);
          return el('div', 'obm-box', el('b', '', r.tags.name || id), el('div', 'obm-line', ...marks(v), el('span', 'obm-muted', `${r.members.length} ${t.members}`), button(t.openLine, () => leave(id))), ...findings(v, (points) => { if (s) { s.small = true; api.show(points); render(); } }));
        }),
        el('div', 'obm-box', el('b', '', `${t.masterIs}: ${top?.tags.name || master}`), el('div', 'obm-muted', Object.entries(top?.tags ?? {}).map(([k, v]) => `${k}=${v}`).join(' · ')), el('div', 'obm-muted', `${top?.members.length ?? 0} ${t.members}`)),
        el('div', 'obm-line', button(t.undo, api.undo), button(t.close, close, 'main')),
      ];
    }

    function render() {
      if (!panel || !parts || !s) return;
      // Replacing a button between press and release would swallow the click.
      if (pressed) { waiting = true; return; }
      waiting = false;
      const t = text(), kept = [parts.left.scrollTop, parts.right.querySelector('.obm-list')?.scrollTop ?? 0], kind = /** @type {HTMLElement | null} */ (parts.right.querySelector('.obm-list'))?.dataset.kind;
      const compact = (/** @type {Array<Node | string | false | null | undefined>} */ list) => /** @type {Array<Node | string>} */ (list.filter(Boolean));
      parts.head.replaceChildren(el('b', '', `⠿ ${t.title}: ${s.old.tags.name || s.old.id}`), el('span', 'obm-tag trial', t.trial), button(s.small ? '▸' : '▾', () => { if (s) { s.small = !s.small; render(); } }, '', s.small ? t.big : t.small), button('✕', close, '', t.close));
      panel.classList.toggle('small', s.small);
      if (s.small) panel.replaceChildren(parts.head);
      else if (s.result) { parts.result.replaceChildren(...renderResult(s.result)); panel.replaceChildren(parts.head, parts.result); }
      else {
        const rest = unused();
        parts.left.replaceChildren(...compact(renderLeft(rest)));
        parts.right.replaceChildren(...compact(renderRight(rest)));
        parts.bar.replaceChildren(...compact(renderBar()));
        parts.foot.replaceChildren(...compact(renderFoot(rest)));
        if (parts.body.parentNode !== panel) panel.replaceChildren(parts.head, parts.body, parts.foot);
        const list = /** @type {HTMLElement | null} */ (parts.right.querySelector('.obm-list'));
        parts.left.scrollTop = kept[0];
        if (list && list.dataset.kind === kind) list.scrollTop = kept[1];
        drawMap();
      }
    }
    let pressed = false, waiting = false;
    const release = () => { pressed = false; setTimeout(() => { if (waiting) render(); }); };

    return { begin, refresh, close, isOpen: () => !!s };
  }

  const offer = { logic, assistant, commonTags, masterTags, driveName, driveTags, parseTags, printTags };
  if (typeof module !== 'undefined') { module.exports = offer; return; }
  /** @type {any} */ (globalThis).__obrMigrate = offer;
})();
