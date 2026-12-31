// @ts-check
/**
 * OSM Bus Relations – the rules for public transport routes.
 *
 * Everything that decides whether a route is right: pure functions, no browser and no iD. The rules are
 * numbered (RULES) and described in the wiki, page "Rule-Set"; JOSM's PT Assistant is meant to follow the
 * same description. Change the description first, then this file, and add a test to dev/test.js.
 *
 * Runs before content.js, which takes it from the page's global object and removes it there.
 */

/**
 * @typedef {Record<string, string>} Tags
 * @typedef {[number, number]} Point                                 Longitude, latitude.
 * @typedef {{ id: string, nodes: string[], tags: Tags }} Way
 * @typedef {{ id: string, type: string, role: string }} Member
 * @typedef {{ key: number, member: Member, way: Way | null }} Item   A way of the route; way = null: not loaded.
 * @typedef {{ enter: string, leave: string, ring: Set<string> | null, unknown: boolean, wrong: boolean }} Pass
 * @typedef {{ from: number, to: number, wrong: boolean }} Run
 * @typedef {{ passes: Pass[], gaps: number[], wrong: number[], missing: number[], cost: number, runs: Run[], net?: Net | null }} Analysis   net: only for the older scheme; null = not checked
 * @typedef {{ kind: 'apart' | 'noWayIn' | 'noWayOut', at: number[] }} Problem   at: indexes of the ways
 * @typedef {{ problems: Problem[], directed: boolean, core: Set<string> }} Net   directed = oneways could be checked; core: nodes from where everything else has to be reached
 * @typedef {'move' | 'add' | 'replace' | 'remove'} Kind
 * @typedef {{ kind: Kind, order: Item[], moved: Item[], added: Item[], removed: Item[], after: Analysis, unique: boolean }} Suggestion
 * @typedef {(node: string) => Way[]} WaysAt
 * @typedef {{ members: Member[], indexes: number[], name: string, at: number, metres: number, far: boolean, misplaced: boolean, kinds: string[], good: number, places: Place[] }} Halt   good: 1 = its platform is on the side where one gets on, -1 = on the other side, 0 = unknown
 * @typedef {{ at: number, metres: number, distance: number, good: number }} Place   Where the drive passes a stop
 * @typedef {boolean | string} Road   For routes on roads: true or the mode, which decides whose oneway rules count; false = rails or water
 * @typedef {{ id: string, tags: Tags, members: Member[] }} Relation
 * @typedef {{ id: string, value: string, sometimes: boolean, from: Set<string>, to: Set<string>, node: string | null, ways: string[] }} Restriction
 * @typedef {{ id: string, value: string, sometimes: boolean, at: number, to: number, node: string }} Ban   Members at..to are driven although the restriction forbids it.
 * @typedef {{ kind: 'noFrom' | 'noTo' | 'noVersion' | 'fromDiffers' | 'toDiffers' | 'swapped', value: string, halt: string, change: Tags | null }} TagFinding
 * @typedef {{ id: string, tags: Tags }} Named
 * @typedef {{ kind: 'tag', route: string, key: string, own: string, value: string, master: string } | { kind: 'noRef' | 'oneWay', master: string }
 *   | { kind: 'variant', route: string, master: string } | { kind: 'noMaster', routes: string[] }} MasterFinding
 * @typedef {'error' | 'hint' | 'info'} Level
 * @typedef {{ tags: Tags } | { order: Item[] } | { members: Member[] }} Fix   What to change: tags of the route, its ways, or all of its members
 * @typedef {{ rule: string, level: Level, kind: string, args: string[], at: number[], ids: string[], fix: Fix | null }} Finding
 *   at: indexes of the ways concerned; ids: other objects concerned
 */
(() => {
  /** Oneway and turn restrictions only count on roads; ferries keep to neither roads nor tracks. */
  const ROAD_ROUTES = new Set(['bus', 'trolleybus', 'coach', 'share_taxi', 'minibus']);
  const RAIL_ROUTES = new Set(['tram', 'light_rail', 'subway', 'train', 'monorail', 'funicular']);
  // Limits in metres, the same as in the wiki.
  /** A stop is served from ways this close, and of several places only those not much farther than the closest count. */
  const REACH = 60, FARTHER = 25;
  /** Stops may be this much out of order along the drive. */
  const SLACK = 30;
  /** Whole ways before the first and behind the last stop that are not worth a word. */
  const LOOSE = 50;
  /** The longest way around to turn at the last stop. */
  const TURNING = 400;
  /** Trains change direction this close to a stop. */
  const REVERSING = 300;
  /** Other bays of a stop at which the route calls already are this close; without a name only half as far. */
  const STATION = 250;
  const GAP_COST = 100;
  const WRONG_COST = 30;

  /** Stop or platform, also with the prefixes of the older scheme such as forward_stop; null = neither. @param {string} role */
  const kindOf = (role) => /** @type {'stop' | 'platform' | null} */ (/^(?:(?:alternate|forward|backward|both)[_:])*(stop|platform)/.exec(role || '')?.[1] ?? null);
  const isStopRole = (/** @type {string} */ role) => kindOf(role) !== null;
  const isRouteWay = (/** @type {Member} */ m) => m.type === 'way' && !isStopRole(m.role);

  /** @param {Tags} tags */
  const isRoute = (tags) => tags.type === 'route' && (ROAD_ROUTES.has(tags.route) || RAIL_ROUTES.has(tags.route) || tags.route === 'ferry');

  /**
   * Older scheme (version 1): all directions and variants in one relation, told apart by roles at best.
   * unknown = neither the version nor the roles say so; such a route is checked like a new one.
   * @param {Tags} tags @param {Member[]} members @returns {'new' | 'old' | 'unknown'}
   */
  function schemeOf(tags, members) {
    const version = tags['public_transport:version'];
    if (version === '2') return 'new';
    return version === '1' || members.some((m) => /^(forward|backward|alternate)/.test(m.role || '')) ? 'old' : 'unknown';
  }
  const isOldScheme = (/** @type {Tags} */ tags, /** @type {Member[]} */ members) => schemeOf(tags, members) === 'old';

  const ONEWAY = /^(yes|true|1)$/, REVERSE = /^(-1|reverse)$/;
  /** Classes that say something about all vehicles, not about public transport. */
  const GENERAL = new Set(['motor_vehicle', 'vehicle']);
  /** @type {Record<string, string[]>} */
  const VEHICLES = { bus: ['bus'], minibus: ['minibus', 'bus'], coach: ['coach', 'tourist_bus', 'bus'], trolleybus: ['trolleybus', 'bus'], share_taxi: ['share_taxi', 'minibus', 'taxi'] };
  /** Vehicle keys from special to general, after the hierarchy on the OSM wiki page Key:access. @param {string} mode  Value of route=* */
  const vehicleKeys = (mode) => [...(VEHICLES[mode] ?? VEHICLES.bus), 'psv', ...GENERAL];

  /** Allowed directions of a way for the route. @param {Tags} tags @param {Road} road @returns {{ forward: boolean, backward: boolean }} */
  function directions(tags, road) {
    if (!road) return { forward: true, backward: true };
    const keys = vehicleKeys(road === true ? 'bus' : road), of = (/** @type {string[]} */ list) => list.map((k) => tags[`oneway:${k}`]).find(Boolean);
    const special = of(keys.filter((k) => !GENERAL.has(k)));
    // A lane against the traffic opens the road for buses; busway=lane alone does not say in which direction it leads.
    const opposite = !special && [tags.busway, tags['busway:left'], tags['busway:right'], tags['busway:both']].some((v) => /^opposite/.test(v || ''));
    const implied = tags.junction === 'roundabout' || tags.highway === 'motorway' ? 'yes' : 'no';
    const value = special ?? (opposite ? 'no' : of([...GENERAL]) ?? tags.oneway ?? implied);
    return { forward: !REVERSE.test(value), backward: !ONEWAY.test(value) };
  }

  /** @type {Pass} */
  const UNKNOWN = { enter: '', leave: '', ring: null, unknown: true, wrong: false };

  /** The ways a route can drive along this member. @param {Item} item @param {Road} road @returns {Pass[]} */
  function passesOf({ way }, road) {
    if (!way || way.nodes.length < 2) return [UNKNOWN];
    const first = way.nodes[0], last = way.nodes[way.nodes.length - 1];
    // Roundabouts and other closed ways may be entered and left anywhere.
    if (first === last) return [{ enter: '', leave: '', ring: new Set(way.nodes), unknown: false, wrong: false }];
    const allowed = directions(way.tags, road);
    return [
      { enter: first, leave: last, ring: null, unknown: false, wrong: !allowed.forward },
      { enter: last, leave: first, ring: null, unknown: false, wrong: !allowed.backward },
    ];
  }

  /** @param {Pass} a @param {Pass} b */
  function connects(a, b) {
    if (a.unknown || b.unknown) return true;
    if (a.ring && b.ring) { for (const n of a.ring) if (b.ring.has(n)) return true; return false; }
    if (a.ring) return a.ring.has(b.enter);
    if (b.ring) return b.ring.has(a.leave);
    return a.leave === b.enter;
  }

  /**
   * Finds the best way to drive the members in the given order (each way forwards or
   * backwards) and reports what is wrong with it.
   * gaps: index i = no connection between member i-1 and i.
   * @param {Item[]} items @param {Road} road @returns {Analysis}
   */
  function analyse(items, road) {
    /** @type {Pass[][]} */ const options = items.map((item) => passesOf(item, road));
    /** @type {number[][]} */ const cost = [];
    /** @type {number[][]} */ const from = [];
    options.forEach((list, i) => {
      cost.push([]);
      from.push([]);
      list.forEach((pass) => {
        let best = i ? Infinity : 0, origin = 0;
        if (i) options[i - 1].forEach((before, j) => {
          const c = cost[i - 1][j] + (connects(before, pass) ? 0 : GAP_COST);
          if (c < best) { best = c; origin = j; }
        });
        cost[i].push(best + (pass.wrong ? WRONG_COST : 0));
        from[i].push(origin);
      });
    });
    /** @type {Pass[]} */ const passes = [];
    let total = 0;
    if (items.length) {
      const last = cost[items.length - 1];
      total = Math.min(...last);
      for (let i = items.length - 1, k = last.indexOf(total); i >= 0; k = from[i][k], i--) passes[i] = options[i][k];
    }
    /** @type {number[]} */ const gaps = [], /** @type {number[]} */ wrong = [], /** @type {number[]} */ missing = [];
    /** @type {Run[]} */ const runs = [];
    passes.forEach((pass, i) => {
      const gap = i > 0 && !connects(passes[i - 1], pass);
      if (gap) gaps.push(i);
      if (pass.wrong) wrong.push(i);
      if (pass.unknown) missing.push(i);
      if (!i || gap || passes[i - 1].wrong !== pass.wrong) runs.push({ from: i, to: i, wrong: pass.wrong });
      else runs[runs.length - 1].to = i;
    });
    return { passes, gaps, wrong, missing, cost: total, runs };
  }

  // --- Older scheme: a network instead of a drive ---------------------------------

  /** @param {Iterable<string>} starts @param {Array<Map<string, string[]>>} maps @returns {Set<string>} */
  function reachable(starts, ...maps) {
    const seen = new Set(starts), open = [...seen];
    for (let n = open.pop(); n !== undefined; n = open.pop()) {
      for (const map of maps) for (const to of map.get(n) ?? []) if (!seen.has(to)) { seen.add(to); open.push(to); }
    }
    return seen;
  }

  /**
   * Checks ways that are in no particular order: do they hang together, and can each be reached and
   * left again along the ways of the relation? All ways must be loaded.
   * @param {Item[]} items @param {Road} road @returns {Net}
   */
  function netOf(items, road) {
    /** @type {Map<string, string[]>} */ const next = new Map();
    /** @type {Map<string, string[]>} */ const before = new Map();
    const link = (/** @type {Map<string, string[]>} */ map, /** @type {string} */ a, /** @type {string} */ b) => { const list = map.get(a); if (list) list.push(b); else map.set(a, [b]); };
    const nodesAt = items.map(({ way }) => way?.nodes ?? []);
    items.forEach(({ way }) => {
      if (!way) return;
      const allowed = directions(way.tags, road);
      for (let i = 1; i < way.nodes.length; i++) {
        const [a, b] = [way.nodes[i - 1], way.nodes[i]];
        if (allowed.forward) { link(next, a, b); link(before, b, a); }
        if (allowed.backward) { link(next, b, a); link(before, a, b); }
      }
    });

    /** @type {Problem[]} */ const problems = [];
    /** @type {number[][]} */ const pieces = [];
    const placed = new Set();
    nodesAt.forEach((nodes, i) => {
      if (placed.has(i) || !nodes.length) return;
      const all = reachable([nodes[0]], next, before), piece = nodesAt.flatMap((list, k) => (list.length && all.has(list[0]) ? [k] : []));
      for (const k of piece) placed.add(k);
      pieces.push(piece);
    });
    pieces.sort((a, b) => b.length - a.length);
    const [main = [], ...others] = pieces;
    for (const at of others) problems.push({ kind: 'apart', at });
    const inMain = new Set(main.flatMap((i) => nodesAt[i]));

    // Parts within which every place can be reached from every other (Kosaraju's algorithm).
    /** @type {string[]} */ const order = [];
    const seen = new Set();
    for (const root of inMain) {
      if (seen.has(root)) continue;
      seen.add(root);
      const stack = [{ node: root, i: 0 }];
      while (stack.length) {
        const top = stack[stack.length - 1], to = next.get(top.node)?.[top.i++];
        if (to === undefined) { order.push(top.node); stack.pop(); } else if (!seen.has(to)) { seen.add(to); stack.push({ node: to, i: 0 }); }
      }
    }
    /** @type {Map<string, number>} */ const part = new Map();
    let parts = 0;
    for (const root of order.reverse()) {
      if (part.has(root)) continue;
      const open = [root], id = parts++;
      part.set(root, id);
      for (let n = open.pop(); n !== undefined; n = open.pop()) for (const to of before.get(n) ?? []) if (!part.has(to)) { part.set(to, id); open.push(to); }
    }
    /** Has the way a stretch whose ends both fulfil this? @param {number} i @param {(a: string, b: string) => boolean} test */
    const stretch = (i, test) => nodesAt[i].some((n, k) => k > 0 && test(nodesAt[i][k - 1], n));
    /** @type {number[]} */ const size = Array(parts).fill(0);
    for (const i of main) {
      const inside = new Set(nodesAt[i].filter((n, k) => k > 0 && part.get(n) === part.get(nodesAt[i][k - 1])).map((n) => part.get(n)));
      for (const id of inside) if (id !== undefined) size[id]++;
    }
    const largest = Math.max(0, ...size), best = size.indexOf(largest);
    // A relation with a single direction has no such part; reaching and leaving means nothing there.
    if (!road || largest * 2 < main.length) return { problems, directed: false, core: inMain };

    const core = new Set([...inMain].filter((n) => part.get(n) === best)), into = reachable(core, next);
    /** @type {Map<number, Problem['kind']>} */ const left = new Map();
    for (const i of main) if (!stretch(i, (a, b) => core.has(a) && core.has(b))) left.set(i, stretch(i, (a, b) => into.has(a) && into.has(b)) ? 'noWayOut' : 'noWayIn');
    while (left.size) {
      const [[first, kind]] = left, at = [first], nodes = new Set(nodesAt[first].filter((n) => !core.has(n)));
      left.delete(first);
      for (let grown = true; grown;) {
        grown = false;
        for (const [i, other] of left) {
          if (other !== kind || !nodesAt[i].some((n) => nodes.has(n))) continue;
          for (const n of nodesAt[i]) if (!core.has(n)) nodes.add(n);
          at.push(i);
          left.delete(i);
          grown = true;
        }
      }
      problems.push({ kind, at: at.sort((a, b) => a - b) });
    }
    return { problems, directed: true, core };
  }

  /** Like analyse(), for the older scheme: order means nothing, so there are no gaps, only problems of the network. @param {Item[]} items @param {Road} road @returns {Analysis} */
  function analyseNet(items, road) {
    const { passes, missing, cost } = analyse(items, road);
    // Ways that do form one drive are fine as they are.
    const net = !items.length || missing.length ? null : cost ? netOf(items, road) : { problems: [], directed: !!road, core: new Set(items.flatMap((x) => x.way?.nodes ?? [])) };
    return {
      passes: passes.map((pass, i) => (pass.wrong ? passesOf(items[i], road).find((p) => !p.wrong) ?? pass : pass)),
      gaps: [], wrong: [], missing, cost: 0, runs: items.length ? [{ from: 0, to: items.length - 1, wrong: false }] : [], net,
    };
  }


  /** @param {Point} a @param {Point} b  Metres. */
  function distance(a, b) {
    const rad = Math.PI / 180;
    return Math.hypot((b[0] - a[0]) * Math.cos((a[1] + b[1]) / 2 * rad), b[1] - a[1]) * 111195;
  }

  /** Role a stop or platform should have, judged by its tags; null = it is neither. @param {Tags} tags @returns {'stop' | 'platform' | null} */
  function roleFor(tags) {
    if (tags.public_transport === 'stop_position') return 'stop';
    if (tags.public_transport === 'platform' || tags.highway === 'platform' || tags.railway === 'platform' || tags.highway === 'bus_stop') return 'platform';
    // Older tags for the place on the track where trams and trains stop.
    return tags.railway === 'tram_stop' || tags.railway === 'stop' ? 'stop' : null;
  }

  /** PTv2 wants stops and platforms first, then the ways. @param {Member[]} members @returns {Member[] | null}  null = already so. */
  function stopsFirst(members) {
    const firstWay = members.findIndex(isRouteWay);
    if (firstWay < 0 || !members.slice(firstWay).some((m) => isStopRole(m.role))) return null;
    return [...members.filter((m) => isStopRole(m.role)), ...members.filter((m) => !isStopRole(m.role))];
  }

  /** Distance of a point to a line, how far along it the nearest point lies, and on which side (1 left, -1 right). @param {Point} p @param {Point[]} line */
  function nearest(p, line) {
    const kx = Math.cos(p[1] * Math.PI / 180) * 111195, ky = 111195;
    let best = Infinity, along = 0, walked = 0, side = 0;
    for (let i = 1; i < line.length; i++) {
      const ax = (line[i - 1][0] - p[0]) * kx, ay = (line[i - 1][1] - p[1]) * ky;
      const dx = (line[i][0] - p[0]) * kx - ax, dy = (line[i][1] - p[1]) * ky - ay;
      const len = Math.hypot(dx, dy);
      const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (len * len))) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best) { best = d; along = walked + t * len; side = d < 2 ? 0 : Math.sign(dy * ax - dx * ay); }
      walked += len;
    }
    return { distance: best, along, length: walked, side };
  }

  /** The same for the closest of several points. @param {Point[]} points @param {Point[]} line */
  function nearestOf(points, line) {
    let best = { distance: Infinity, along: 0, length: 0, side: 0 };
    for (const p of points) { const n = nearest(p, line); if (n.distance < best.distance) best = n; }
    return best;
  }

  /**
   * Groups stop and platform members into halts and finds where the route passes them.
   * A halt is misplaced if it is not part of the longest sequence in driving order.
   * @param {Member[]} members
   * @param {(m: Member) => { name: string, points: Point[] } | null} describe   null = not loaded
   * @param {Point[][]} lines   Geometry of the route's ways in driving direction; empty = unknown
   * @param {{ side?: number, ways?: string[] }} [more]   side: where platforms stand, 1 left, -1 right, 0 unknown; ways: id for each line, to recognise a road driven there and back
   * @returns {Halt[]}
   */
  function haltsOf(members, describe, lines, { side = 0, ways = [] } = {}) {
    /** @type {Array<Halt & { points: Point[], waiting: Point[] }>} */ const halts = [];
    members.forEach((m, index) => {
      const kind = kindOf(m.role);
      if (!kind) return;
      const info = describe(m);
      const points = info?.points ?? [], waiting = kind === 'platform' ? points : [];
      const last = halts[halts.length - 1];
      const near = last?.points.length && points.length ? Math.min(...points.map((p) => distance(p, last.points[0]))) < 120 : false;
      const sameName = !last?.name || !info?.name || sameStop(last.name, info.name) || (samePlace(last.name, info.name) && (!bayIn(last.name) || !bayIn(info.name)));
      if (last && near && sameName && !last.kinds.includes(kind) && last.indexes[last.indexes.length - 1] === index - 1) {
        last.members.push(m); last.indexes.push(index); last.kinds.push(kind);
        last.name ||= info?.name ?? '';
        last.waiting = [...last.waiting, ...waiting];
        // The stop position lies on the road, so it is the better measure.
        if (kind === 'stop') last.points = points;
      } else {
        halts.push({ members: [m], indexes: [index], kinds: [kind], points, waiting, name: info?.name ?? '', at: -1, metres: 0, far: false, misplaced: false, good: 0, places: [] });
      }
    });

    /** @type {number[]} */ const offsets = [];
    let total = 0;
    for (const line of lines) {
      offsets.push(total);
      total += lineLength(line);
    }
    for (const halt of halts) {
      if (!halt.points.length) continue;
      const all = lines.map((line, at) => {
        const best = nearestOf(halt.points, line);
        return { at, metres: offsets[at] + best.along, distance: best.distance, good: side && best.distance < REACH && halt.waiting.length ? nearestOf(halt.waiting, line).side * side : 0 };
      }).filter((x) => x.distance < REACH);
      const closest = Math.min(...all.map((x) => x.distance));
      // There and back on one road: the stop is served in the direction whose side it stands on.
      const served = new Set(all.filter((x) => x.good > 0).map((x) => ways[x.at]).filter(Boolean));
      // Of neighbouring ways only the closest counts; the route may come by again later.
      for (const x of all.filter((y) => y.distance < closest + FARTHER && !(y.good < 0 && served.has(ways[y.at])))) {
        const last = halt.places[halt.places.length - 1];
        if (last && x.metres - last.metres < 150) { if (x.distance < last.distance - 0.1) halt.places[halt.places.length - 1] = x; }
        else halt.places.push(x);
      }
      halt.far = !halt.places.length && lines.some((l) => l.length > 0);
    }

    const chain = chainOf(halts);
    for (const halt of halts) {
      const place = chain.get(halt) ?? [...halt.places].sort((a, b) => a.distance - b.distance)[0];
      halt.misplaced = !!place && !chain.has(halt);
      if (place) { halt.at = place.at; halt.metres = place.metres; halt.good = place.good; }
    }
    return halts.map(({ points: _points, waiting: _waiting, ...halt }) => halt);
  }

  /**
   * A single way says nothing about the direction of the drive; then the order of the stops does.
   * @param {Item[]} items @param {Analysis} analysis @param {Road} road @param {Member[]} members @param {(id: string) => Point[]} placeOf @param {Point[]} line   Geometry of the way as it is drawn @returns {Analysis}
   */
  function orient(items, analysis, road, members, placeOf, line) {
    if (items.length !== 1 || analysis.missing.length) return analysis;
    const [forward, backward] = passesOf(items[0], road);
    if (!backward || forward.wrong || backward.wrong) return analysis;
    const off = (/** @type {Point[]} */ l) => haltsOf(members, (m) => { const points = placeOf(m.id); return points.length ? { name: '', points } : null; }, [l]).filter((h) => h.misplaced).length;
    return { ...analysis, passes: [off([...line].reverse()) < off(line) ? backward : forward] };
  }

  /** The longest sequence of halts whose places do not go backwards. @template {{ places: Place[] }} T @param {T[]} halts @returns {Map<T, Place>} */
  function chainOf(halts) {
    /** @type {Array<{ halt: number, place: number, size: number, from: number }>} */ const chain = [];
    halts.forEach((halt, h) => halt.places.forEach((place, p) => {
      let size = 1, from = -1;
      chain.forEach((c, i) => {
        if (c.halt < h && c.size + 1 > size && halts[c.halt].places[c.place].metres <= place.metres + SLACK) { size = c.size + 1; from = i; }
      });
      chain.push({ halt: h, place: p, size, from });
    }));
    /** @type {Map<T, Place>} */ const placed = new Map();
    let end = chain.reduce((best, c, i) => (best < 0 || c.size > chain[best].size ? i : best), -1);
    for (; end >= 0; end = chain[end].from) placed.set(halts[chain[end].halt], halts[chain[end].halt].places[chain[end].place]);
    return placed;
  }

  /** The other half of a stop: stop position and platform listed apart. @param {Halt} halt @param {Halt[]} halts */
  const halfOf = (halt, halts) => halts.find((h) => h !== halt && !h.misplaced && !!h.name && !!halt.name && !h.kinds.some((k) => halt.kinds.includes(k)) && Math.abs(h.metres - halt.metres) < 100 && sameStop(h.name, halt.name)) ?? null;

  /**
   * H04: are the stops in driving order? apart: they are, but some stop positions and platforms are not listed
   * side by side; backwards: it is the ways that are the wrong way round.
   * @param {Halt[]} halts @param {boolean} [sure]   The side on which platforms stand is known from elsewhere, not from this route @returns {'ok' | 'order' | 'apart' | 'backwards'}
   */
  function orderOf(halts, sure = true) {
    const off = halts.filter((h) => h.misplaced);
    if (!off.length) return 'ok';
    const bad = off.filter((h) => h.good < 0).length, right = off.filter((h) => h.good > 0).length;
    if (sure && bad + right ? bad > right && bad > 1 : off.length > 1 && chainOf([...halts].reverse()).size > halts.length - off.length + 1) return 'backwards';
    return off.every((h) => halfOf(h, halts)) ? 'apart' : 'order';
  }

  // --- Turn restrictions --------------------------------------------------------

  const TURN = /^(no|only)_(left_turn|right_turn|straight_on|u_turn)$|^no_(entry|exit)$/;

  /**
   * What a restriction relation means for this kind of route; null = nothing, or it is broken.
   * A more special vehicle key wins over a more general one, and a condition over a plain value of the same key.
   * @param {Relation} relation @param {string} mode @returns {Restriction | null}
   */
  function restrictionFor({ id, tags, members }, mode) {
    const keys = vehicleKeys(mode), [, only] = /^restriction(?::(.+))?$/.exec(tags.type || '') ?? [null, null];
    if (only === null || (only && !keys.includes(only))) return null;
    const excepted = (tags.except || '').split(/[;,]/).some((v) => keys.includes(v.trim()));
    let value = '', sometimes = ['day_on', 'day_off', 'hour_on', 'hour_off'].some((k) => tags[k]);
    for (const key of [...keys.map((k) => `restriction:${k}`), 'restriction']) {
      // An exception refers to the general restriction, not to one made for this vehicle.
      if (key === 'restriction' && excepted) break;
      const plain = tags[key], timed = tags[`${key}:conditional`];
      if (timed) { sometimes = true; value ||= timed.split('@')[0].trim(); }
      if (plain) { if (TURN.test(plain) || !timed) value = plain; break; }
    }
    if (!TURN.test(value)) return null;
    const ids = (/** @type {string} */ role, /** @type {string} */ type) => members.filter((m) => m.role === role && m.type === type).map((m) => m.id);
    const from = ids('from', 'way'), to = ids('to', 'way'), ways = ids('via', 'way'), nodes = ids('via', 'node');
    if (!from.length || !to.length || (!ways.length && nodes.length !== 1)) return null;
    if ((from.length > 1 && value !== 'no_entry') || (to.length > 1 && value !== 'no_exit')) return null;
    return { id, value, sometimes, from: new Set(from), to: new Set(to), node: ways.length ? null : nodes[0], ways };
  }

  /** The node at which the route changes from one member to the next, if that is certain. @param {Pass} a @param {Pass} b */
  function jointOf(a, b) {
    if (a.unknown || b.unknown) return null;
    if (a.ring && b.ring) { const shared = [...a.ring].filter((n) => b.ring?.has(n)); return shared.length === 1 ? shared[0] : null; }
    const node = a.ring ? b.enter : a.leave;
    return connects(a, b) ? node : null;
  }

  /**
   * Turns of the route that a restriction forbids.
   * @param {Item[]} items @param {Pass[]} passes @param {(way: string) => Restriction[]} startingAt  Restrictions with this way as "from"
   * @param {(way: string) => Way | null} wayOf @returns {Ban[]}
   */
  function bansOf(items, passes, startingAt, wayOf) {
    /** @type {Ban[]} */ const bans = [];
    const joints = items.map((_x, i) => (i ? jointOf(passes[i - 1], passes[i]) : null));
    items.forEach((item, i) => {
      if (i + 1 >= items.length || !joints[i + 1]) return;
      for (const r of startingAt(item.member.id)) {
        const n = r.ways.length;
        if (n) {
          const driven = items.slice(i + 1, i + 1 + n).map((x) => x.member.id);
          if (driven.length < n || r.ways.some((w) => !driven.includes(w))) continue;
        }
        const last = i + 1 + n, node = joints[last];
        // Without the member behind it, or across a gap, nothing can be said.
        if (last >= items.length || !node || joints.slice(i + 1, last).some((x) => !x)) continue;
        if (!n && node !== r.node) continue;
        const hits = r.to.has(items[last].member.id);
        if (r.value.startsWith('no_')) { if (!hits) continue; }
        // "only" needs its way to be there and to start here, otherwise the relation itself is broken.
        else if (hits || ![...r.to].every((id) => wayOf(id)?.nodes.includes(node))) continue;
        bans.push({ id: r.id, value: r.value, sometimes: r.sometimes, at: i, to: last, node });
      }
    });
    return bans;
  }

  // --- Names ----------------------------------------------------------------------

  /** Words that say too little to tell two stops apart. */
  const GENERIC = new Set(['strasse', 'platz', 'weg', 'allee', 'bahnhof', 'hauptbahnhof', 'bahn', 'nord', 'sued', 'ost', 'west', 'mitte', 'kirche', 'schule', 'sankt', 'station', 'street', 'road', 'square', 'north', 'south', 'east', 'halt', 'haltestelle', 'busbahnhof']);

  /** @param {string} name @returns {string[]} */
  const wordsOf = (name) => name.toLowerCase().replace(/ß/g, 'ss').replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/str(\.|(?=$|[^\p{L}\p{N}]))/gu, 'strasse ').replace(/pl\./g, 'platz ').replace(/(^|[^\p{L}])st\.?(?=\s|-)/gu, '$1sankt ').replace(/hbf\b\.?/g, 'hauptbahnhof ').replace(/(bhf|(?<!\p{L})bf)\b\.?/gu, 'bahnhof ')
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean);

  /** The same place, perhaps with the town in front or abbreviated. @param {string} a @param {string} b */
  function sameStop(a, b) {
    const p = wordsOf(a), q = wordsOf(b);
    if (!p.length || !q.length) return false;
    return p.join('') === q.join('') || p.every((w) => q.includes(w)) || q.every((w) => p.includes(w));
  }

  const BAY = /\s*(?:[([]\s*(?:(?:bussteig|steig|bstg|gleis|bay|stand)\.?\s*)?(\d{1,3}[a-z]?|[a-z])\s*[)\]]|[\s,–-]\s*(?:bussteig|steig|bstg|gleis|bay)\.?\s*(\d{1,3}[a-z]?|[a-z]))\s*$/i;
  /** Which bay of a larger stop a name means: "Bahnhof (6)" and "ZOB, Steig B"; '' = none. @param {string} name */
  const bayIn = (name) => { const m = BAY.exec(name); return (m?.[1] ?? m?.[2] ?? '').toLowerCase(); };
  /** The name of the whole stop. @param {string} name */
  const placeName = (name) => name.replace(BAY, '') || name;
  /** The same stop, whichever bay is meant. @param {string} a @param {string} b */
  const samePlace = (a, b) => sameStop(placeName(a), placeName(b));

  /** One small typing difference. @param {string} a @param {string} b */
  function almost(a, b) {
    if (Math.min(a.length, b.length) < 6 || Math.abs(a.length - b.length) > 1) return false;
    let i = 0, j = 0;
    while (i < a.length && a[i] === b[i]) i++;
    while (j < Math.min(a.length, b.length) - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
    return Math.max(a.length, b.length) - i - j <= 1;
  }

  /** Could `from`/`to` mean this stop? In doubt yes. @param {string} a @param {string} b @param {Set<string>} [ignore]  Words that say nothing here, e.g. the town */
  function similarName(a, b, ignore = new Set()) {
    if (samePlace(a, b)) return true;
    const p = wordsOf(placeName(a)), q = wordsOf(placeName(b)), [x, y] = [p.join(''), q.join('')];
    if (Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x))) return true;
    return p.some((w) => w.length > 3 && !GENERIC.has(w) && !ignore.has(w) && q.some((v) => v === w || almost(v, w)));
  }

  // --- Tags -------------------------------------------------------------------------

  /** Built like public transport version 2: stops first, then ways without direction roles. @param {Member[]} members */
  const looksLikeV2 = (members) => !stopsFirst(members) && members.filter((m) => /^(stop|platform)(_(entry|exit)_only)?$/.test(m.role)).length > 1 && members.some(isRouteWay)
    && members.every((m) => /^((stop|platform)(_(entry|exit)_only)?|hail_and_ride)?$/.test(m.role || ''));

  /**
   * @param {Tags} tags @param {Member[]} members @param {{ first: string, last: string, names?: [string[], string[]] } | null} ends   Names of the first and last halt; null = not known for certain
   * @param {boolean} inOrder   All ways are known and form one drive
   * @returns {TagFinding[]}
   */
  function tagFindings(tags, members, ends, inOrder) {
    /** @type {TagFinding[]} */ const list = [];
    if (!tags['public_transport:version'] && inOrder && looksLikeV2(members)) list.push({ kind: 'noVersion', value: '', halt: '', change: { 'public_transport:version': '2' } });
    if (!tags.from) list.push({ kind: 'noFrom', value: '', halt: ends?.first ?? '', change: ends?.first ? { from: ends.first } : null });
    if (!tags.to) list.push({ kind: 'noTo', value: '', halt: ends?.last ?? '', change: ends?.last ? { to: ends.last } : null });
    if (!ends) return list;
    // The town in front of both names says nothing about which end is meant.
    const ignore = new Set(wordsOf(ends.first).filter((w) => wordsOf(ends.last).includes(w)));
    // Any of the names of a stop will do: name:en, alt_name and so on.
    const fits = (/** @type {string | undefined} */ tag, /** @type {string} */ halt) => !tag || !halt || [halt, ...(ends.names?.[halt === ends.first ? 0 : 1] ?? [])].some((name) => similarName(tag, name, ignore));
    const from = fits(tags.from, ends.first), to = fits(tags.to, ends.last);
    if (!from && !to && fits(tags.from, ends.last) && fits(tags.to, ends.first)) return [...list, { kind: 'swapped', value: `${tags.from} → ${tags.to}`, halt: `${ends.first} → ${ends.last}`, change: { from: tags.to, to: tags.from } }];
    if (!from) list.push({ kind: 'fromDiffers', value: tags.from, halt: ends.first, change: { from: ends.first } });
    if (!to) list.push({ kind: 'toDiffers', value: tags.to, halt: ends.last, change: { to: ends.last } });
    return list;
  }

  // --- Route master -------------------------------------------------------------------

  const MASTER_KEYS = ['ref', 'operator', 'network'];
  const plainValue = (/** @type {string | undefined} */ v) => (v || '').split(';').map((x) => x.trim().replace(/\s+/g, ' ')).filter(Boolean).sort().join(';');

  /** Values of a tag; line numbers are also joined with a slash or comma. @param {string} key @param {string | undefined} v */
  const valuesOf = (key, v) => (v || '').split(/^(ref|route_ref)$/.test(key) ? /[;,/|]/ : ';').map((x) => x.replace(/\s+/g, '').toLowerCase()).filter(Boolean);
  /** Do two values of a tag exclude each other? One in common is enough, and 43b is a variant of 43. @param {string} key @param {string | undefined} own @param {string | undefined} master */
  function contradicts(key, own, master) {
    const a = valuesOf(key, own), b = valuesOf(key, master);
    if (!a.length || !b.length || a.some((x) => b.includes(x))) return false;
    return key !== 'ref' || !a.some((x) => b.some((y) => /\d$/.test(y) && x.startsWith(y) && /^\p{L}+$/u.test(x.slice(y.length))));
  }
  /** All names of a stop. @param {Tags} tags */
  const namesOfStop = (tags) => Object.keys(tags).filter((k) => /^(name(:.+)?|alt_name|official_name|short_name)$/.test(k)).map((k) => tags[k]);

  /** Same line as far as the tags tell; needs the ref and one more tag that both have. @param {Tags} a @param {Tags} b */
  function sameLine(a, b) {
    if (!a.ref || plainValue(a.ref) !== plainValue(b.ref)) return false;
    const both = ['network', 'operator'].filter((k) => a[k] && b[k]);
    return both.length > 0 && both.every((k) => plainValue(a[k]) === plainValue(b[k]));
  }

  /**
   * @param {Named} route   The opened route
   * @param {Relation[]} masters   All loaded route masters
   * @param {Named[]} routes   All loaded routes, the opened one included
   * @returns {{ findings: MasterFinding[], masters: Relation[], unloaded: string[] }}   unloaded: variants nothing is known about
   */
  function masterFindings(route, masters, routes) {
    /** @type {MasterFinding[]} */ const findings = [];
    const mode = route.tags.route, known = new Map(routes.map((r) => [r.id, r]));
    const holds = (/** @type {Relation} */ m, /** @type {string} */ id) => m.members.some((x) => x.id === id);
    const own = masters.filter((m) => holds(m, route.id));
    const free = routes.filter((r) => r.tags.route === mode && !masters.some((m) => holds(m, r.id)));
    /** @type {Set<string>} */ const unloaded = new Set();
    for (const master of own) {
      const ids = master.members.filter((m) => m.type === 'relation').map((m) => m.id);
      const variants = /** @type {Named[]} */ (ids.map((id) => known.get(id)).filter(Boolean));
      for (const id of ids) if (!known.has(id)) unloaded.add(id);
      if (!master.tags.ref && route.tags.ref) findings.push({ kind: 'noRef', master: master.id });
      for (const variant of [...variants].sort((a, b) => Number(b.id === route.id) - Number(a.id === route.id))) {
        // The number an operator has for the line says more than ref, in which variants may differ.
        const numbers = Object.keys(master.tags).filter((k) => k.startsWith('ref:') && variant.tags[k]), proved = numbers.some((k) => !contradicts(k, variant.tags[k], master.tags[k]));
        for (const key of proved ? MASTER_KEYS.filter((k) => k !== 'ref') : [...numbers, ...MASTER_KEYS]) {
          const [a, b] = [variant.tags[key], master.tags[key]];
          // A tag that only one of them has is no contradiction.
          if (contradicts(key, a, b)) findings.push({ kind: 'tag', route: variant.id, key, own: a, value: b, master: master.id });
        }
      }
      const missing = free.filter((r) => [master, ...variants].some((v) => sameLine(r.tags, v.tags)));
      for (const r of missing) findings.push({ kind: 'variant', route: r.id, master: master.id });
      const { from, to, roundtrip } = route.tags;
      if (ids.length === 1 && !missing.length && roundtrip !== 'yes' && from && to && !sameStop(from, to)) findings.push({ kind: 'oneWay', master: master.id });
    }
    if (!own.length) {
      const fitting = masters.filter((m) => m.tags.route_master === mode && (sameLine(route.tags, m.tags) || m.members.some((x) => { const r = known.get(x.id); return r && sameLine(route.tags, r.tags); })));
      if (fitting.length === 1) findings.push({ kind: 'variant', route: route.id, master: fitting[0].id });
      const others = free.filter((r) => r.id !== route.id && sameLine(r.tags, route.tags));
      if (!fitting.length && others.length) findings.push({ kind: 'noMaster', routes: others.map((r) => r.id) });
    }
    return { findings, masters: own, unloaded: [...unloaded] };
  }


  const lineLength = (/** @type {Point[]} */ line) => line.reduce((sum, p, i) => sum + (i ? distance(line[i - 1], p) : 0), 0);

  /**
   * Compares route_ref at the platform with the routes that stop there.
   * @param {{ platforms: Array<{ tags: Tags }> }} side @param {string[]} refs   Route numbers of the loaded routes with this platform
   * @param {string[]} maybe   Those of routes that only have its stop position, which may belong to the other direction
   * @param {string[]} prefixes   Networks and operators that may stand in front of a number: UL806
   * @returns {{ value: string, untagged: string[], unknown: string[] } | null}   untagged: not in route_ref; unknown: no loaded route has it
   */
  function refFinding(side, refs, maybe = [], prefixes = []) {
    const split = (/** @type {string} */ v) => v.split(/[;,/|]/).map((x) => x.trim()).filter(Boolean);
    // "160(A)" is route 160, "Flixbus 030" route 030; "N 1" and "N1" are the same.
    const bare = (/** @type {string} */ v) => { const p = prefixes.find((x) => x && v.startsWith(x) && /^\s*\d/.test(v.slice(x.length))); return p ? v.slice(p.length) : v; };
    const forms = (/** @type {string} */ v) => { const words = bare(v.trim()).replace(/\(.*?\)/g, ' ').trim().toUpperCase().split(/\s+/); return [words.join(''), ...(words.length > 1 && /\d{2}/.test(words[words.length - 1]) ? [words[words.length - 1]] : [])]; };
    const among = (/** @type {string} */ v, /** @type {string[]} */ list) => list.some((w) => forms(w).some((x) => forms(v).includes(x)));
    const tagged = side.platforms.map((p) => p.tags.route_ref).filter(Boolean);
    if (!tagged.length) return null;
    const listed = [...new Set(tagged.flatMap(split))], driven = [...new Set(refs.flatMap(split))], perhaps = maybe.flatMap(split);
    const untagged = driven.filter((v) => !among(v, listed)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), unknown = listed.filter((v) => !among(v, driven) && !among(v, perhaps));
    return untagged.length || unknown.length ? { value: [...new Set(tagged)].join(' / '), untagged, unknown } : null;
  }

  // --- Which ways a mode may use (W03, W04, B01) ------------------------------------------

  const DRIVABLE = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road|busway|bus_guideway)(_link)?$/;
  /** City railways share tracks everywhere (measured in Cologne and the Ruhr area), so they are not told apart. */
  const CITY_TRACKS = ['tram', 'light_rail', 'subway', 'rail', 'narrow_gauge'];
  /** @type {Record<string, string[]>} */
  const TRACKS = { tram: CITY_TRACKS, light_rail: CITY_TRACKS, subway: CITY_TRACKS, train: ['rail', 'light_rail', 'narrow_gauge'], monorail: ['monorail'], funicular: ['funicular', 'rail', 'narrow_gauge'] };

  /**
   * Why vehicles of this mode cannot use a way; null = they can.
   * building: under construction; kind: not a road or track for them; access: closed to them.
   * @param {Tags} tags @param {string} mode @returns {{ why: 'building' | 'kind' | 'access', value: string } | null}
   */
  function unfit(tags, mode) {
    if (mode === 'ferry') return tags.route === 'ferry' ? null : { why: 'kind', value: tagOf(tags) };
    if (!ROAD_ROUTES.has(mode)) {
      if (tags.railway === 'construction') return { why: 'building', value: 'railway=construction' };
      return (TRACKS[mode] ?? []).includes(tags.railway) ? null : { why: 'kind', value: tagOf(tags) };
    }
    if (tags.highway === 'construction') return { why: 'building', value: 'highway=construction' };
    const closed = (/** @type {string} */ v) => /^(no|private)$/.test(v);
    for (const key of vehicleKeys(mode).filter((k) => !GENERAL.has(k))) {
      const given = [key, `${key}:forward`, `${key}:backward`].filter((k) => tags[k]);
      if (!given.length) continue;
      if (given.every((k) => closed(tags[k]))) return { why: 'access', value: `${given[0]}=${tags[given[0]]}` };
      return tags.highway ? null : { why: 'kind', value: tagOf(tags) };
    }
    if (!DRIVABLE.test(tags.highway || '')) return { why: 'kind', value: tagOf(tags) };
    const key = ['motor_vehicle', 'vehicle', 'access'].find((k) => tags[k]);
    return key && closed(tags[key]) ? { why: 'access', value: `${key}=${tags[key]}` } : null;
  }
  /** What a way is, in one tag. @param {Tags} tags */
  const tagOf = (tags) => {
    const key = ['highway', 'railway', 'route', 'waterway', 'aeroway', 'man_made', 'building'].find((k) => tags[k])
      // Roads and tracks that are gone keep their old tag behind a prefix.
      ?? Object.keys(tags).find((k) => /^(demolished|removed|razed|abandoned|disused|dismantled|proposed|construction|was):(highway|railway)$/.test(k));
    return key ? `${key}=${tags[key]}` : '';
  };

  // --- Findings about one route --------------------------------------------------------------

  /** @param {string} rule @param {string} kind @param {Array<string | number>} args @param {{ at?: number[], ids?: string[], fix?: Fix | null, level?: Level }} [more] @returns {Finding} */
  const finding = (rule, kind, args, { at = [], ids = [], fix = null, level = RULES[rule].level } = {}) => ({ rule, level, kind, args: args.map(String), at, ids, fix });

  /** W03, W04, B01, B05: one finding for each reason. @param {Item[]} items @param {string} mode @returns {Finding[]} */
  function unfitWays(items, mode) {
    /** @type {Map<string, { why: 'building' | 'kind' | 'access' | 'yard', value: string, at: number[] }>} */ const found = new Map();
    items.forEach(({ way }, i) => {
      if (!way) return;
      const bad = unfit(way.tags, mode) ?? (RAIL_ROUTES.has(mode) && way.tags.service === 'yard' ? { why: /** @type {const} */ ('yard'), value: 'service=yard' } : null);
      if (!bad) return;
      const key = `${bad.why} ${bad.value}`, known = found.get(key);
      if (known) known.at.push(i); else found.set(key, { ...bad, at: [i] });
    });
    const rail = !ROAD_ROUTES.has(mode);
    return [...found.values()].map(({ why, value, at }) => {
      if (why === 'building') return finding('W04', 'building', [at.length], { at });
      if (why === 'yard') return finding('B05', 'yard', [at.length], { at });
      return why === 'access' ? finding('W03', 'closed', [at.length, value], { at }) : finding(rail ? 'B01' : 'W03', rail ? 'track' : 'road', [at.length, value || '–'], { at });
    });
  }

  /** W08: roles of the older scheme, or unknown ones. @param {Item[]} items @param {Member[]} members @returns {Finding[]} */
  function wayRoles(items, members) {
    const at = items.flatMap(({ member: { role } }, i) => (role && role !== 'hail_and_ride' ? [i] : []));
    if (!at.length) return [];
    const wrong = new Set(at.map((i) => items[i].member));
    return [finding('W08', 'wayRole', [at.length, [...new Set(at.map((i) => items[i].member.role))].join(', ')], { at, fix: { members: members.map((m) => (wrong.has(m) ? { ...m, role: '' } : m)) } })];
  }

  /**
   * H02: roles that contradict the tags. Only clear tags count: a bus or tram stop that is not marked as
   * stop position or platform may be mapped on the road as well as beside it.
   * @param {Member[]} members @param {(id: string) => Tags | null} tagsOf @param {(m: Member) => boolean} onRoad @returns {Finding[]}
   */
  function wrongRoles(members, tagsOf, onRoad) {
    /** @type {Map<Member, string>} */ const right = new Map();
    for (const m of members) {
      const tags = tagsOf(m.id), kind = kindOf(m.role);
      if (!tags || !kind) continue;
      const should = tags.public_transport === 'stop_position' ? 'stop' : roleFor(tags) === 'platform' ? 'platform' : null;
      if (!should || should === kind || (should === 'platform' && onRoad(m))) continue;
      right.set(m, m.role.replace(kind, should));
    }
    return right.size ? [finding('H02', 'stopRole', [right.size], { ids: [...right.keys()].map((m) => m.id), fix: { members: members.map((m) => (right.has(m) ? { ...m, role: right.get(m) ?? m.role } : m)) } })] : [];
  }

  /**
   * W06: the drive goes on before the first or behind the last stop, or ends before it gets there.
   * Only for routes without gaps whose stops are in order.
   * @param {Item[]} items @param {Point[][]} lines @param {Halt[]} halts @param {(id: string) => Point[]} placeOf @returns {Finding[]}
   */
  function looseEnds(items, lines, halts, placeOf) {
    /** @type {Finding[]} */ const found = [];
    if (halts.length < 2 || !items.length) return found;
    const nodes = new Set(items.flatMap((x) => x.way?.nodes ?? []));
    for (const start of [true, false]) {
      const [end, next] = start ? halts : [halts[halts.length - 1], halts[halts.length - 2]];
      // A platform that is not loaded, with its stop position beside it.
      const halt = end.at >= 0 ? end : next.at >= 0 && next.name && sameStop(next.name, end.name) ? next : null;
      if (!halt) continue;
      const at = items.map((_x, i) => i).filter((i) => (start ? i < halt.at : i > halt.at)), metres = Math.round(at.reduce((sum, i) => sum + lineLength(lines[i]), 0));
      if (metres > LOOSE) {
        found.push(finding('W06', start ? 'before' : 'behind', [at.length, metres, halt.name], { at, fix: { order: items.filter((_x, i) => !at.includes(i)) } }));
        continue;
      }
      const stop = halt.members.find((m) => m.type === 'node' && kindOf(m.role) === 'stop' && !nodes.has(m.id)), line = lines[start ? 0 : lines.length - 1], [place] = stop ? placeOf(stop.id) : [];
      if (!stop || !place || line.length < 2) continue;
      const tip = distance(place, start ? line[0] : line[line.length - 1]);
      // Beside the drive it is a stop position that lost its road; beyond its end a way is missing.
      if (tip > 3 && Math.abs(nearest(place, line).distance - tip) < 0.5) found.push(finding('W06', start ? 'shortStart' : 'shortEnd', [Math.round(tip), halt.name], { at: [start ? 0 : items.length - 1], ids: [stop.id] }));
    }
    return found;
  }

  /**
   * W07: the bus passes its last platform on the wrong side and there is a way to turn close by.
   * @param {Item[]} items @param {Pass[]} passes @param {Halt | undefined} halt   The last one
   * @param {number} side @param {Road} road @param {(id: string) => Point[]} placeOf
   * @param {{ waysAt: WaysAt, lengthOf: (w: Way) => number, lineOf: (w: Way) => Point[] }} network @returns {Way[]}   To be added at the end
   */
  function turnBack(items, passes, halt, side, road, placeOf, { waysAt, lengthOf, lineOf }) {
    const last = passes[passes.length - 1], platform = halt?.members.find((m) => kindOf(m.role) === 'platform');
    if (!road || !side || !halt || !platform || halt.at < 0 || !last || last.unknown || last.ring || halt.places.some((p) => p.good >= 0)) return [];
    const back = items.slice(halt.at).reverse().map((x) => x.way), waiting = placeOf(platform.id);
    const twoWay = (/** @type {Way | null} */ w) => { const d = w && directions(w.tags, road); return !!d && d.forward && d.backward; };
    // At a bus station one gets on from islands, on either side.
    if (back.some((w) => /^(service|busway|bus_guideway)$/.test(w?.tags.highway || ''))) return [];
    if (back.length > 3 || !back.every(twoWay) || passes.slice(halt.at).some((p) => p.ring)) return [];
    /** Does the platform stand on the right side when this way is driven towards `to`? @param {Way} way @param {string} to */
    const fits = (way, to) => {
      const line = lineOf(way), n = nearestOf(waiting, way.nodes[way.nodes.length - 1] === to ? line : [...line].reverse());
      return n.distance < 30 && n.side === side;
    };
    /** @typedef {{ node: string, by: string, cost: number, path: Way[] }} State */
    /** @type {State[]} */ const open = [{ node: last.leave, by: items[items.length - 1].member.id, cost: 0, path: [] }];
    const seen = new Set();
    for (let step = 0; step < 2000 && open.length; step++) {
      open.sort((a, b) => a.cost - b.cost);
      const here = /** @type {State} */ (open.shift()), key = `${here.node} ${here.by}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const final = here.path[here.path.length - 1];
      if (final && here.node === last.leave) {
        if (final.nodes[0] !== final.nodes[final.nodes.length - 1] && fits(final, here.node)) return here.path;
        const whole = /** @type {Way[]} */ (back), end = passes[halt.at].enter;
        if (final !== whole[0] && fits(whole[whole.length - 1], end)) return [...here.path, ...whole];
      }
      for (const way of waysAt(here.node)) {
        if (way.id === here.by || /^(driveway|parking_aisle|drive-through)$/.test(way.tags.service || '')) continue;
        const cost = here.cost + lengthOf(way);
        if (cost > TURNING) continue;
        for (const pass of passesOf({ key: 0, member: { id: way.id, type: 'way', role: '' }, way }, road)) {
          if (pass.wrong || pass.unknown || (pass.ring ? !pass.ring.has(here.node) : pass.enter !== here.node)) continue;
          for (const node of pass.ring ?? [pass.leave]) open.push({ node, by: way.id, cost, path: [...here.path, way] });
        }
      }
    }
    return [];
  }

  /**
   * H06: platforms of both directions in one route.
   * @param {Tags} tags @param {Item[]} items @param {Point[][]} lines @param {Array<{ id: string, name: string, points: Point[] }>} platforms @returns {Finding[]}
   */
  function bothDirections(tags, items, lines, platforms) {
    if (!ROAD_ROUTES.has(tags.route) || tags.roundtrip === 'yes' || (tags.from && tags.to && sameStop(tags.from, tags.to))) return [];
    // A road listed twice is driven there and back: then both sides are right.
    if (items.length - new Set(items.map((x) => x.member.id)).size > 2) return [];
    /** @type {Map<string, Set<string>>} */ const named = new Map();
    /** @type {{ left: string[], right: string[] }} */ const on = { left: [], right: [] };
    for (const { id, name, points } of platforms) {
      let best = { distance: 20, side: 0 };
      for (const line of lines) { const n = nearestOf(points, line); if (n.distance < best.distance) best = n; }
      if (!best.side) continue;
      (best.side > 0 ? on.left : on.right).push(id);
      if (name) named.set(name, (named.get(name) ?? new Set()).add(id));
    }
    const pairs = [...named.values()].filter((ids) => ids.size > 1 && [...ids].some((id) => on.left.includes(id)) && [...ids].some((id) => on.right.includes(id)));
    const fewer = on.left.length < on.right.length ? on.left : on.right;
    return pairs.length >= 3 && fewer.length >= 0.2 * (on.left.length + on.right.length) ? [finding('H06', 'both', [pairs.length], { ids: fewer })] : [];
  }

  /** B02 to B04: tracks. @param {Item[]} items @param {Pass[]} passes @param {Point[][]} lines @param {string} mode @param {Point[]} stops   All places where the route stops @returns {Finding[]} */
  function trackFindings(items, passes, lines, mode, stops) {
    if (!RAIL_ROUTES.has(mode)) return [];
    /** @type {Finding[]} */ const found = [];
    // Trains change tracks at any time; only city railways keep to a direction.
    if (mode !== 'train' && mode !== 'funicular') {
      const at = items.flatMap(({ way }, i) => {
        const pass = passes[i], value = way && (way.tags[`oneway:${mode}`] ?? way.tags.oneway);
        if (!way || !value || pass.unknown || pass.ring) return [];
        const forward = pass.enter === way.nodes[0];
        return (ONEWAY.test(value) && !forward) || (REVERSE.test(value) && forward) ? [i] : [];
      });
      if (at.length) found.push(finding('B02', 'trackWay', [at.length], { at }));
    }
    const gauges = (/** @type {Item} */ x) => (x.way?.tags.gauge || '').split(';').map((v) => v.trim()).filter(Boolean);
    for (let i = 1; i < items.length; i++) {
      const [a, b] = [gauges(items[i - 1]), gauges(items[i])];
      if (a.length && b.length && !a.some((v) => b.includes(v))) found.push(finding('B04', 'gauge', [a.join(';'), b.join(';')], { at: [i - 1, i] }));
      if (mode === 'funicular' || !jointOf(passes[i - 1], passes[i]) || passes[i - 1].ring || passes[i].ring) continue;
      const before = lines[i - 1], behind = lines[i];
      if (before.length < 2 || behind.length < 2) continue;
      const joint = behind[0];
      // At a terminus the train goes back the way it came; anywhere else no switch is that sharp.
      if (bend(before[before.length - 2], joint, behind[1]) > 90 && !stops.some((p) => distance(p, joint) < REVERSING)) found.push(finding('B03', 'reversal', [], { at: [i - 1, i] }));
    }
    return found;
  }

  /** Change of direction at b, in degrees: 0 = straight on, 180 = back. @param {Point} a @param {Point} b @param {Point} c */
  function bend(a, b, c) {
    const k = Math.cos(b[1] * Math.PI / 180), angle = (/** @type {Point} */ p, /** @type {Point} */ q) => Math.atan2(q[1] - p[1], (q[0] - p[0]) * k);
    const turned = Math.abs(angle(b, c) - angle(a, b)) * 180 / Math.PI;
    return turned > 180 ? 360 - turned : turned;
  }

  /** T03, T04, T06, T07: tags compared with each other and with the stops. @param {Tags} tags @param {{ names: string[], points: Point[] }[] | null} halts   In driving order; null = not known for certain @returns {Finding[]} */
  function moreTags(tags, halts) {
    /** @type {Finding[]} */ const found = [];
    const parts = (tags.name || '').split(/=>|->|→|⇒/).map((x) => x.trim().replace(/[-=]+$/, '').trim()).filter(Boolean);
    if (parts.length > 1 && !/<|↔|⇔/.test(tags.name)) {
      const start = parts[0].includes(':') ? parts[0].slice(parts[0].lastIndexOf(':') + 1).trim() : '';
      const ignore = new Set(wordsOf(tags.from || '').filter((w) => wordsOf(tags.to || '').includes(w)));
      for (const [key, value] of [['from', start], ['to', parts[parts.length - 1]]]) if (value && tags[key] && !similarName(tags[key], value, ignore)) found.push(finding('T03', 'name', [key, tags[key], value]));
    }
    if (halts && halts.length > 2 && halts.every((h) => h.names.length)) {
      const unknown = (tags.via || '').split(/;|=>|->|→|⇒/).map((x) => x.trim()).filter((v) => v && !halts.some((h) => h.names.some((n) => similarName(v, n))));
      if (unknown.length) found.push(finding('T04', 'via', [unknown.join(', ')]));
    }
    if (halts && halts.length > 2) {
      const [a, b] = [halts[0], halts[halts.length - 1]], near = a.points.length && b.points.length ? distance(a.points[0], b.points[0]) < 200 : null;
      const same = a.names.some((x) => b.names.some((y) => sameStop(x, y)));
      if (tags.roundtrip === 'yes' && !same && near === false && a.names.length && b.names.length) found.push(finding('T06', 'noRound', [a.names[0], b.names[0]]));
      if (!tags.roundtrip && same && near) found.push(finding('T06', 'round', [a.names[0]], { fix: { tags: { roundtrip: 'yes' } } }));
    }
    for (const key of ['duration', 'interval']) if (tags[key] && !/^(\d+|\d+:[0-5]\d(:[0-5]\d)?)$/.test(tags[key])) found.push(finding('T07', 'time', [key, tags[key]]));
    if (tags.colour && !/^(#([0-9a-f]{3}|[0-9a-f]{6})|[a-z]+)$/i.test(tags.colour)) found.push(finding('T07', 'colour', [tags.colour]));
    if (tags.color && !tags.colour) found.push(finding('T07', 'color', [tags.color]));
    return found;
  }

  /** Modes that one line may have on the route and on its master. */
  const MODE_GROUPS = [['bus', 'trolleybus', 'coach', 'share_taxi', 'minibus'], ['tram', 'light_rail'], ['train', 'light_rail', 'subway', 'monorail']];
  /** M01 (mode), M02, M04. @param {Tags} tags @param {Relation[]} masters   Those the route is in @param {(id: string) => Tags | null} tagsOf @returns {Finding[]} */
  function moreMasters(tags, masters, tagsOf) {
    /** @type {Finding[]} */ const found = [];
    if (masters.length > 1) found.push(finding('M02', 'masters', [masters.length], { ids: masters.map((m) => m.id) }));
    for (const { id, tags: own, members } of masters) {
      const mode = own.route_master;
      if (mode && mode !== tags.route && !MODE_GROUPS.some((g) => g.includes(mode) && g.includes(tags.route))) found.push(finding('M01', 'mode', [tags.route, mode], { ids: [id] }));
      const strange = members.filter((m) => { const t = m.type === 'relation' ? tagsOf(m.id) : {}; return t && t.type !== 'route'; });
      if (strange.length) found.push(finding('M04', 'strange', [strange.length], { ids: [id, ...strange.map((m) => m.id)] }));
    }
    return found;
  }

  /**
   * S01, S02: the stops of the route as objects.
   * @param {Member[]} members @param {(id: string) => Tags | null} tagsOf @param {(id: string) => Tags[] | null} roadsAt   Tags of the ways at a node; null = the map is not loaded there @returns {Finding[]}
   */
  function stopObjects(members, tagsOf, roadsAt) {
    const nodes = [...new Set(members.filter((m) => m.type === 'node').map((m) => m.id))];
    const carries = (/** @type {Tags} */ t) => DRIVABLE.test(t.highway || '') || /^(pedestrian|construction)$/.test(t.highway || '') || CITY_TRACKS.includes(t.railway) || /^(monorail|funicular|construction)$/.test(t.railway || '') || t.route === 'ferry' || (!!t.aerialway && t.aerialway !== 'station');
    /** @param {string} value @param {(roads: Tags[]) => boolean} wrong */
    const of = (value, wrong) => nodes.filter((id) => { const roads = tagsOf(id)?.public_transport === value && roadsAt(id); return roads && wrong(roads); });
    const loose = of('stop_position', (roads) => !roads.some(carries)), inside = of('platform', (roads) => roads.some(carries));
    return [...(loose.length ? [finding('S01', 'loose', [loose.length], { ids: loose })] : []), ...(inside.length ? [finding('S02', 'inside', [inside.length], { ids: inside })] : [])];
  }

  // --- The rules and their words ------------------------------------------------------------------

  /**
   * All rules; what they mean is described in the wiki (Rule-Set). The ids never change and are the same in the wiki.
   * josm: number of the check in JOSM's PT Assistant (37_0xx), as of 2026-12-31.
   * @type {Record<string, { level: Level, josm: string }>}
   */
  const RULES = {
    W01: { level: 'error', josm: '010 011 012 054 076' }, W02: { level: 'error', josm: '031' }, W03: { level: 'hint', josm: '021' }, W04: { level: 'info', josm: '022' },
    W05: { level: 'error', josm: '083' }, W06: { level: 'hint', josm: '002 044' }, W07: { level: 'hint', josm: '085' }, W08: { level: 'hint', josm: '' },
    B01: { level: 'hint', josm: '' }, B02: { level: 'hint', josm: '031' }, B03: { level: 'hint', josm: '' }, B04: { level: 'hint', josm: '' }, B05: { level: 'info', josm: '' },
    H01: { level: 'hint', josm: '' }, H02: { level: 'hint', josm: '043 084' }, H03: { level: 'hint', josm: '' }, H04: { level: 'error', josm: '078' }, H05: { level: 'error', josm: '053' },
    H06: { level: 'hint', josm: '079' }, H07: { level: 'info', josm: '' },
    T01: { level: 'hint', josm: '' }, T02: { level: 'hint', josm: '001' }, T03: { level: 'info', josm: '080' }, T04: { level: 'info', josm: '081' }, T05: { level: 'hint', josm: '' },
    T06: { level: 'hint', josm: '' }, T07: { level: 'info', josm: '' },
    M01: { level: 'hint', josm: '077' }, M02: { level: 'hint', josm: '082' }, M03: { level: 'hint', josm: '' }, M04: { level: 'hint', josm: '' },
    S01: { level: 'hint', josm: '051' }, S02: { level: 'hint', josm: '052' }, S03: { level: 'hint', josm: '065' }, S04: { level: 'hint', josm: '061 062 063' },
    A01: { level: 'error', josm: '' }, A02: { level: 'hint', josm: '' },
  };

  const count = (/** @type {string} */ n, /** @type {string} */ one, /** @type {string} */ many) => `${n} ${n === '1' ? one : many}`;
  /** For each kind of finding: what is wrong, and what to think of. @type {{ de: Record<string, (...a: string[]) => [string, string]>, en: Record<string, (...a: string[]) => [string, string]> }} */
  const WORDS = {
    de: {
      road: (n, tag) => [`${count(n, 'Weg ist', 'Wege sind')} für diese Linie nicht befahrbar (${tag}).`, 'Vielleicht gehört ein anderer Weg in die Linie, oder an der Straße fehlt bus=yes.'],
      closed: (n, tag) => [`${count(n, 'Weg ist', 'Wege sind')} für diese Linie gesperrt (${tag}).`, 'Fährt sie dort wirklich, fehlt an der Straße wohl bus=yes oder psv=yes.'],
      building: (n) => [`${count(n, 'Weg ist', 'Wege sind')} im Bau.`, 'Fährt die Linie nur eine Umleitung, muss nichts geändert werden.'],
      wayRole: (n, roles) => [`${count(n, 'Weg hat', 'Wege haben')} eine Rolle, die es im neuen Schema nicht gibt (${roles}).`, 'Dort bleibt die Rolle leer oder heißt hail_and_ride.'],
      before: (n, m, name) => [`Vor der ersten Haltestelle „${name}“ stehen noch ${count(n, 'Weg', 'Wege')} (${m} m).`, 'Der Fahrweg soll an der ersten Haltestelle beginnen. Vielleicht fehlt aber auch eine Haltestelle.'],
      behind: (n, m, name) => [`Nach der letzten Haltestelle „${name}“ ${n === '1' ? 'folgt' : 'folgen'} noch ${count(n, 'Weg', 'Wege')} (${m} m).`, 'Der Fahrweg soll an der letzten Haltestelle enden. Vielleicht fehlt aber auch eine Haltestelle.'],
      shortStart: (m, name) => [`Der Fahrweg beginnt ${m} m hinter der ersten Haltestelle „${name}“.`, 'Der Weg, an dem sie liegt, fehlt wohl.'],
      shortEnd: (m, name) => [`Der Fahrweg endet ${m} m vor der letzten Haltestelle „${name}“.`, 'Der Weg, an dem sie liegt, fehlt wohl.'],
      turn: (name, n) => [`Die letzte Haltestelle „${name}“ liegt auf der anderen Straßenseite, die Linie wendet aber nicht.`, `Zum Wenden und Zurückfahren ${n === '1' ? 'fehlt 1 Weg' : `fehlen ${n} Wege`}.`],
      track: (n, tag) => [`${count(n, 'Weg passt', 'Wege passen')} nicht zu diesem Verkehrsmittel (${tag}).`, 'Vielleicht ist das Gleis stillgelegt, oder es gehört ein anderer Weg in die Linie.'],
      trackWay: (n) => [`${count(n, 'Gleis wird', 'Gleise werden')} gegen die eingetragene Richtung befahren.`, 'Meist gehört das Gleis daneben in die Linie.'],
      reversal: () => ['Die Bahn müsste hier auf der Strecke die Richtung wechseln.', 'Über die Weiche geht es so nicht. Meist ist ein falsches Gleis in der Linie, oder ein Halt fehlt.'],
      gauge: (a, b) => [`Die Spurweite wechselt von ${a} auf ${b} mm.`, 'Falsches Gleis, oder gauge ist falsch eingetragen.'],
      yard: (n) => [`${count(n, 'Gleis ist', 'Gleise sind')} als Rangiergleis eingetragen (service=yard).`, 'Fahrgastzüge fahren dort selten.'],
      stopRole: (n) => [`${count(n, 'Haltestelle hat', 'Haltestellen haben')} die falsche Rolle.`, 'Haltepositionen auf der Fahrbahn: stop. Steige daneben: platform.'],
      both: (n) => [`Die Linie enthält Haltestellen beider Richtungen (${n} Namen auf beiden Straßenseiten).`, 'Im neuen Schema hat jede Richtung ihre eigene Relation.'],
      backwards: () => ['Der Fahrweg läuft andersherum als die Haltestellen.', 'Die Haltestellen liegen auf der falschen Straßenseite. Wahrscheinlich gehören die Wege umgedreht, nicht die Haltestellen.'],
      name: (key, value, name) => [`${key} ist „${value}“, im Namen der Linie steht „${name}“.`, 'Eines von beiden ist wohl veraltet.'],
      via: (list) => [`via nennt keine Haltestelle dieser Linie: ${list}.`, 'Es darf auch eine Straße oder ein Ort sein.'],
      round: (name) => [`Die Linie beginnt und endet an „${name}“, roundtrip=yes fehlt.`, ''],
      noRound: (a, b) => [`roundtrip=yes, die Linie beginnt aber an „${a}“ und endet an „${b}“.`, 'Bei einer Ringlinie steht die erste Haltestelle am Ende noch einmal.'],
      time: (key, value) => [`${key}=${value} ist keine Zeitangabe.`, 'Üblich sind Minuten, HH:MM oder HH:MM:SS.'],
      colour: (value) => [`colour=${value} ist keine Farbe.`, 'Üblich sind #RRGGBB oder ein englischer Farbname ohne Zusatz.'],
      color: (value) => [`color=${value}: Der Schlüssel heißt colour.`, ''],
      masters: (n) => [`Die Linie steht in ${n} Master-Relationen.`, 'Üblich ist genau eine.'],
      mode: (own, master) => [`Die Linie ist route=${own}, der Master route_master=${master}.`, 'Vielleicht steht sie im falschen Master.'],
      strange: (n) => [`Der Master enthält ${count(n, 'Mitglied, das keine Linie ist', 'Mitglieder, die keine Linien sind')}.`, 'Vorgesehen sind nur Relationen mit type=route.'],
      loose: (n) => [`${count(n, 'Halteposition liegt', 'Haltepositionen liegen')} nicht auf einer Straße oder einem Gleis.`, 'Auf den Weg setzen, oder es ist ein Steig (public_transport=platform).'],
      inside: (n) => [`${count(n, 'Steig ist', 'Steige sind')} Teil einer Straße oder eines Gleises.`, 'Ein Steig gehört daneben; auf dem Weg liegt die Halteposition.'],
    },
    en: {
      road: (n, tag) => [`${count(n, 'way is', 'ways are')} not usable for this route (${tag}).`, 'Perhaps another way belongs in the route, or the road lacks bus=yes.'],
      closed: (n, tag) => [`${count(n, 'way is', 'ways are')} closed to this route (${tag}).`, 'If it really goes there, the road probably lacks bus=yes or psv=yes.'],
      building: (n) => [`${count(n, 'way is', 'ways are')} under construction.`, 'If the route is only diverted for a while, nothing has to change.'],
      wayRole: (n, roles) => [`${count(n, 'way has', 'ways have')} a role that the new scheme does not know (${roles}).`, 'It is empty there, or hail_and_ride.'],
      before: (n, m, name) => [`There ${n === '1' ? 'is' : 'are'} ${count(n, 'way', 'ways')} before the first stop “${name}” (${m} m).`, 'The ways should begin at the first stop. A stop may be missing instead.'],
      behind: (n, m, name) => [`There ${n === '1' ? 'is' : 'are'} ${count(n, 'way', 'ways')} behind the last stop “${name}” (${m} m).`, 'The ways should end at the last stop. A stop may be missing instead.'],
      shortStart: (m, name) => [`The ways begin ${m} m behind the first stop “${name}”.`, 'The way it lies on is probably missing.'],
      shortEnd: (m, name) => [`The ways end ${m} m before the last stop “${name}”.`, 'The way it lies on is probably missing.'],
      turn: (name, n) => [`The last stop “${name}” is on the other side of the road, but the route does not turn around.`, `${count(n, 'way is', 'ways are')} missing to turn and come back.`],
      track: (n, tag) => [`${count(n, 'way does', 'ways do')} not fit this kind of transport (${tag}).`, 'Perhaps the track is disused, or another way belongs in the route.'],
      trackWay: (n) => [`${count(n, 'track is', 'tracks are')} used against the direction given there.`, 'Usually the track beside it belongs in the route.'],
      reversal: () => ['The train would have to change direction here, away from any stop.', 'The switch cannot be used like that. Usually a wrong track is in the route, or a stop is missing.'],
      gauge: (a, b) => [`The gauge changes from ${a} to ${b} mm.`, 'A wrong track, or gauge is tagged wrongly.'],
      yard: (n) => [`${count(n, 'track is', 'tracks are')} tagged as part of a yard (service=yard).`, 'Passenger trains seldom go there.'],
      stopRole: (n) => [`${count(n, 'stop has', 'stops have')} the wrong role.`, 'Stop positions on the road: stop. Platforms beside it: platform.'],
      both: (n) => [`The route has the stops of both directions (${n} names on both sides of the road).`, 'In the new scheme each direction has a relation of its own.'],
      backwards: () => ['The ways run the other way round than the stops.', 'The stops are on the wrong side of the road. Probably the ways have to be turned around, not the stops.'],
      name: (key, value, name) => [`${key} is “${value}”, but the name of the route says “${name}”.`, 'One of them is probably out of date.'],
      via: (list) => [`via names no stop of this route: ${list}.`, 'It may be a street or a village, too.'],
      round: (name) => [`The route begins and ends at “${name}”, but roundtrip=yes is missing.`, ''],
      noRound: (a, b) => [`roundtrip=yes, but the route begins at “${a}” and ends at “${b}”.`, 'On a circular route the first stop is listed again at the end.'],
      time: (key, value) => [`${key}=${value} is not a time.`, 'Minutes, HH:MM or HH:MM:SS are usual.'],
      colour: (value) => [`colour=${value} is not a colour.`, '#RRGGBB or a plain colour name are usual.'],
      color: (value) => [`color=${value}: the key is colour.`, ''],
      masters: (n) => [`The route is in ${n} route masters.`, 'Usually it is exactly one.'],
      mode: (own, master) => [`The route is route=${own}, its master route_master=${master}.`, 'Perhaps it is in the wrong master.'],
      strange: (n) => [`The master has ${count(n, 'member that is not a route', 'members that are not routes')}.`, 'Only relations with type=route belong there.'],
      loose: (n) => [`${count(n, 'stop position is', 'stop positions are')} not on a road or track.`, 'Put it on the way, or it is a platform (public_transport=platform).'],
      inside: (n) => [`${count(n, 'platform is', 'platforms are')} part of a road or track.`, 'A platform belongs beside it; the stop position is on the way.'],
    },
  };

  const api = {
    STATION, bayIn, placeName, samePlace,
    CITY_TRACKS, DRIVABLE, FARTHER, GAP_COST, GENERAL, GENERIC, LOOSE, MASTER_KEYS, MODE_GROUPS,
    ONEWAY, RAIL_ROUTES, REACH, REVERSE, REVERSING, ROAD_ROUTES, RULES, SLACK, TRACKS,
    TURN, TURNING, UNKNOWN, VEHICLES, WORDS, WRONG_COST, almost, analyse, analyseNet,
    bansOf, bend, bothDirections, chainOf, connects, contradicts, count, directions, distance,
    finding, halfOf, haltsOf, isOldScheme, isRoute, isRouteWay, isStopRole, jointOf, kindOf,
    lineLength, looksLikeV2, looseEnds, masterFindings, moreMasters, moreTags, namesOfStop, nearest, nearestOf, orient,
    netOf, orderOf, passesOf, plainValue, reachable, refFinding, restrictionFor, roleFor, sameLine,
    sameStop, schemeOf, similarName, stopObjects, stopsFirst, tagFindings, tagOf, trackFindings, turnBack,
    unfit, unfitWays, valuesOf, vehicleKeys, wayRoles, wordsOf, wrongRoles,
  };
  if (typeof module !== 'undefined') module.exports = api;
  else /** @type {any} */ (globalThis).__obrRules = api;
})();
