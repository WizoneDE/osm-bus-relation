// @ts-check
/**
 * OSM Bus Relations – map script for iD.
 *
 * Runs in the page's own world, because it needs iD's data. Three parts:
 *  1. Route logic: pure functions, no browser needed (tested by dev/test.js).
 *  2. Access to iD: its context is caught when the editor starts.
 *  3. Panel, map layer and drag and drop.
 *
 * Every change is an ordinary iD edit (context.perform): it is listed in iD's
 * history, can be undone there, and is only uploaded when the mapper saves.
 */

/**
 * @typedef {import('./rules.js').Tags} Tags
 * @typedef {import('./rules.js').Point} Point
 * @typedef {import('./rules.js').Way} Way
 * @typedef {import('./rules.js').Member} Member
 * @typedef {import('./rules.js').Item} Item
 * @typedef {import('./rules.js').Pass} Pass
 * @typedef {import('./rules.js').Run} Run
 * @typedef {import('./rules.js').Analysis} Analysis
 * @typedef {import('./rules.js').Problem} Problem
 * @typedef {import('./rules.js').Net} Net
 * @typedef {import('./rules.js').Kind} Kind
 * @typedef {import('./rules.js').Suggestion} Suggestion
 * @typedef {import('./rules.js').WaysAt} WaysAt
 * @typedef {import('./rules.js').Halt} Halt
 * @typedef {import('./rules.js').Road} Road
 * @typedef {import('./rules.js').Relation} Relation
 * @typedef {import('./rules.js').Restriction} Restriction
 * @typedef {import('./rules.js').Ban} Ban
 * @typedef {import('./rules.js').TagFinding} TagFinding
 * @typedef {import('./rules.js').Named} Named
 * @typedef {import('./rules.js').MasterFinding} MasterFinding
 * @typedef {import('./rules.js').Finding} Finding
 */

(() => {
  // ===========================================================================
  // 1. Route logic: suggestions and comparisons; what is right or wrong is decided in rules.js
  // ===========================================================================

  const rules = /** @type {typeof import('./rules.js')} */ (typeof module !== 'undefined' ? require('./rules.js') : /** @type {any} */ (globalThis).__obrRules);
  if (typeof module === 'undefined') delete /** @type {any} */ (globalThis).__obrRules;
  const {
    DRIVABLE, RAIL_ROUTES, ROAD_ROUTES, WORDS, analyse, analyseNet, bansOf, directions, distance,
    finding, halfOf, haltsOf, isOldScheme, isRoute, isRouteWay, isStopRole, jointOf, kindOf, lineLength,
    looseEnds, masterFindings, namesOfStop, nearest, orderOf, passesOf, plainValue, refFinding, restrictionFor, roleFor,
    sameLine, sameStop, schemeOf, stopObjects, stopsFirst, tagFindings, turnBack, unfit, wayRoles,
    STATION, bayIn, placeName, samePlace, orient, unfitWays, moreMasters, moreTags, wrongRoles, bothDirections, trackFindings,
  } = rules;

  /** Only runs up to this length are re-ordered way by way. */
  const SHORT_RUN = 12;
  /** With more pieces than this the order says too little to suggest anything. */
  const MAX_RUNS = 30;

  /**
   * Loaded roads that connect a problem of the network; at most one suggestion, for the first problem that has one.
   * @param {Item[]} items @param {Road} road @param {Analysis} now @param {{ waysAt: WaysAt, lengthOf: (w: Way) => number }} network @returns {Suggestion[]}
   */
  function suggestNet(items, road, now, network) {
    for (const problem of now.net?.problems ?? []) {
      const own = new Set(problem.at.map((i) => items[i].key));
      /** Ways of this problem that still have one; without any connection counts double. @param {Item[]} order @param {Analysis} a */
      const open = (order, a) => (a.net?.problems ?? []).reduce((sum, p) => sum + p.at.filter((i) => own.has(order[i].key)).length * (p.kind === 'apart' ? 2 : 1), 0);
      let order = items, after = now, key = Math.max(...items.map((x) => x.key));
      /** @type {Item[]} */ const added = [];
      // The way in and the way out, or both ends of a turning loop, may need a road each.
      for (let round = 0; round < 4; round++) {
        const base = order, state = after, rest = state.net?.problems.find((p) => p.at.some((i) => own.has(base[i].key)));
        if (!rest || !state.net) break;
        const { core } = state.net, members = new Set(base.map((x) => x.member.id));
        const there = new Set(rest.at.flatMap((i) => base[i].way?.nodes ?? []).filter((n) => !core.has(n)));
        const here = new Set([...core].filter((n) => network.waysAt(n).some((w) => !members.has(w.id))));
        const path = rest.kind === 'noWayOut' ? drive(there, core, network.waysAt, network.lengthOf, members, road) : drive(here, there, network.waysAt, network.lengthOf, members, road);
        if (!path) break;
        const fresh = path.map((way) => ({ key: ++key, member: { id: way.id, type: 'way', role: '' }, way }));
        const at = base.findIndex((x) => own.has(x.key)), longer = [...base.slice(0, at), ...fresh, ...base.slice(at)], result = analyseNet(longer, road);
        if (open(longer, result) >= open(base, state)) break;
        // A short rest may be surplus: no long detours just to reach it.
        const length = (/** @type {Item[]} */ list) => list.reduce((sum, x) => sum + (x.way ? network.lengthOf(x.way) : 0), 0);
        const still = new Set(result.net?.problems.flatMap((p) => p.at.map((i) => longer[i].key)));
        if (problem.kind !== 'apart' && length(fresh) > 2 * length(rest.at.map((i) => base[i]).filter((x) => !still.has(x.key)))) break;
        order = longer;
        after = result;
        added.push(...fresh);
      }
      if (added.length) return [{ kind: 'add', order, moved: [], added, removed: [], after, unique: false }];
    }
    return [];
  }

  /** Nodes where the route can leave (or enter) the piece whose last (first) member this is. @param {Item} item @param {Road} road @param {'enter' | 'leave'} side @param {Pass} pass @param {boolean} alone */
  function doors(item, road, side, pass, alone) {
    const list = alone ? passesOf(item, road).filter((p) => !p.wrong) : [pass];
    return new Set(list.flatMap((p) => (p.ring ? [...p.ring] : [p[side]])));
  }

  /**
   * All orders in which some of the pool's ways lead from one of the start nodes to one of the target nodes.
   * @param {Set<string>} starts @param {Set<string>} targets @param {Item[]} pool @param {Road} road @returns {Item[][]}
   */
  function pathsThrough(starts, targets, pool, road) {
    /** @type {Item[][]} */ const found = [];
    let budget = 20000;
    /** @param {Set<string>} at @param {Item[]} path */
    const walk = (at, path) => {
      if (budget-- < 0 || found.length >= 20) return;
      if (path.length && [...at].some((n) => targets.has(n))) { found.push(path); return; }
      for (const item of pool) {
        if (path.includes(item)) continue;
        for (const pass of passesOf(item, road)) {
          if (pass.unknown || pass.wrong) continue;
          if (pass.ring) { if ([...at].some((n) => pass.ring?.has(n))) walk(pass.ring, [...path, item]); }
          else if (at.has(pass.enter)) walk(new Set([pass.leave]), [...path, item]);
        }
      }
    };
    walk(starts, []);
    return found;
  }

  /** The fewest members that changed place between two orders. @param {Item[]} before @param {Item[]} after */
  function movedBetween(before, after) {
    const place = new Map(before.map((x, i) => [x, i]));
    // Longest rising sequence of the old places = what stayed.
    /** @type {number[]} */ const tails = [], /** @type {number[]} */ previous = [];
    const old = after.map((x) => place.get(x) ?? -1);
    old.forEach((v, i) => {
      let k = tails.findIndex((t) => old[t] >= v);
      if (k < 0) k = tails.length;
      previous[i] = k ? tails[k - 1] : -1;
      tails[k] = i;
    });
    const stayed = new Set();
    for (let i = tails[tails.length - 1] ?? -1; i >= 0; i = previous[i]) stayed.add(i);
    return after.filter((_x, i) => !stayed.has(i));
  }

  /** Both orders put something different behind the same member: they answer the same question differently. @param {Item[]} old @param {Item[]} a @param {Item[]} b */
  function conflict(old, a, b) {
    const next = (/** @type {Item[]} */ list) => new Map(list.map((x, i) => [x, list[i + 1]]));
    const [o, p, q] = [next(old), next(a), next(b)];
    return old.some((x) => p.get(x) !== o.get(x) && q.get(x) !== o.get(x) && p.get(x) !== q.get(x));
  }

  const keysOf = (/** @type {Item[]} */ items) => items.map((x) => x.key).join();

  /** Re-orderings that make the route better, best first. @param {Item[]} items @param {Road} road @param {Analysis} now */
  function betterOrders(items, road, now) {
    const { runs, passes } = now;
    /** @type {Map<string, { order: Item[], moved: Item[], after: Analysis }>} */ const found = new Map();
    const consider = (/** @type {Item[]} */ order, /** @type {Item[]} */ piece) => {
      const id = keysOf(order);
      if (found.has(id)) return;
      const after = analyse(order, road);
      // Pushing a piece that fits nowhere to the end closes its old gap, but repairs nothing.
      const first = order.indexOf(piece[0]), next = first + piece.length;
      const fits = (first > 0 && !after.gaps.includes(first)) || (next < order.length && !after.gaps.includes(next));
      if (fits && after.cost < now.cost) found.set(id, { order, moved: movedBetween(items, order), after });
    };
    const part = (/** @type {Run} */ r) => items.slice(r.from, r.to + 1);

    // A whole piece belongs somewhere else, possibly in reverse order.
    for (const run of runs) {
      const moved = part(run);
      for (const at of [...runs.map((r) => r.from), items.length]) {
        for (const piece of run.from === run.to ? [moved] : [moved, [...moved].reverse()]) {
          if (at > run.from && at <= run.to) continue;
          const rest = (/** @type {number} */ a, /** @type {number} */ b) => items.slice(a, b).filter((x) => !moved.includes(x));
          const order = [...rest(0, at), ...piece, ...rest(at, items.length)];
          if (keysOf(order) !== keysOf(items)) consider(order, piece);
        }
      }
    }
    // Several short pieces together fill the space between two others.
    const short = runs.filter((r) => r.to - r.from < SHORT_RUN);
    for (let i = 0; i < runs.length; i++) {
      for (let j = i + 1; j < Math.min(runs.length, i + 7); j++) {
        const left = runs[i], right = runs[j], between = runs.slice(i + 1, j);
        if (!between.every((r) => short.includes(r))) break;
        const pool = short.filter((r) => r !== left && r !== right).flatMap(part);
        if (!pool.length || pool.length > 40) continue;
        const starts = doors(items[left.to], road, 'leave', passes[left.to], left.from === left.to);
        const targets = doors(items[right.from], road, 'enter', passes[right.from], right.from === right.to);
        for (const path of pathsThrough(starts, targets, pool, road)) {
          // Nothing may be left lying between the two.
          if (!between.every((r) => part(r).every((x) => path.includes(x)))) continue;
          const keep = (/** @type {Item[]} */ list) => list.filter((x) => !path.includes(x));
          consider([...keep(items.slice(0, left.to + 1)), ...path, ...keep(items.slice(right.from))], path);
        }
      }
    }
    return [...found.values()].sort((a, b) => a.after.cost - b.after.cost || a.moved.length - b.moved.length);
  }

  /**
   * Shortest legal drive over loaded roads that are not in `avoid`.
   * @param {Set<string>} starts @param {Set<string>} targets @param {WaysAt} waysAt @param {(w: Way) => number} lengthOf
   * @param {Set<string>} avoid @param {Road} road @returns {Way[] | null}
   */
  function drive(starts, targets, waysAt, lengthOf, avoid, road) {
    /** @type {Map<string, { cost: number, path: Way[], done: boolean }>} */ const seen = new Map();
    for (const n of starts) seen.set(n, { cost: 0, path: [], done: false });
    for (let step = 0; step < 3000; step++) {
      /** @type {string | null} */ let node = null;
      let best = 2000;
      for (const [id, e] of seen) if (!e.done && e.cost < best) { best = e.cost; node = id; }
      if (node === null) return null;
      const here = /** @type {{ cost: number, path: Way[], done: boolean }} */ (seen.get(node));
      if (targets.has(node) && here.path.length) return here.path;
      here.done = true;
      if (here.path.length >= 10) continue;
      for (const way of waysAt(node)) {
        if (avoid.has(way.id) || here.path.includes(way)) continue;
        const cost = here.cost + lengthOf(way);
        for (const pass of passesOf({ key: 0, member: { id: way.id, type: 'way', role: '' }, way }, road)) {
          if (pass.wrong || pass.unknown || (!pass.ring && pass.enter !== node)) continue;
          for (const next of pass.ring ?? [pass.leave]) {
            const known = seen.get(next);
            if (next !== node && (!known || cost < known.cost)) seen.set(next, { cost, path: [...here.path, way], done: false });
          }
        }
      }
    }
    return null;
  }

  /**
   * Suggestions to repair the route: first the re-orderings one after the other (each builds
   * on the one before), then what re-ordering cannot solve: missing, wrong or surplus ways.
   * @param {Item[]} items @param {Road} road @param {{ waysAt: WaysAt, lengthOf: (w: Way) => number }} [network]
   * @returns {Suggestion[]}
   */
  function suggest(items, road, network) {
    /** @type {Suggestion[]} */ const list = [];
    let order = items, now = analyse(items, road);
    if (now.missing.length || now.runs.length > MAX_RUNS) return list;
    while (now.cost > 0 && list.length < 8) {
      const better = betterOrders(order, road, now);
      if (!better.length) break;
      const [best] = better;
      // Leaving a piece out can be the better answer than shuffling around it (decided below).
      const drop = network && dropPiece(order, road, now);
      if (drop && drop.after.cost < best.after.cost) break;
      const base = order;
      const rival = better.some((b) => b !== best && b.after.cost === best.after.cost && b.moved.length === best.moved.length && conflict(base, best.order, b.order));
      list.push({ kind: 'move', order: best.order, moved: best.moved, added: [], removed: [], after: best.after, unique: !rival });
      order = best.order;
      now = best.after;
    }
    let key = Math.max(-1, ...items.map((x) => x.key));
    for (let round = 0; network && now.cost > 0 && round < 6; round++) {
      const fix = reroute(order, road, now, network, () => ++key) ?? dropPiece(order, road, now);
      if (!fix) break;
      list.push(fix);
      order = fix.order;
      now = fix.after;
    }
    return list;
  }

  /** Closes a gap, or drives round a wrong oneway, over roads the route does not use there yet. @param {Item[]} items @param {Road} road @param {Analysis} now @param {{ waysAt: WaysAt, lengthOf: (w: Way) => number }} network @param {() => number} newKey @returns {Suggestion | null} */
  function reroute(items, road, now, network, newKey) {
    /** Places to repair: members from..to-1 may be replaced. @type {Array<[number, number]>} */
    const places = [...now.gaps.map((g) => /** @type {[number, number]} */ ([g, g])),
      ...now.runs.filter((r) => r.wrong).map((r) => /** @type {[number, number]} */ ([r.from, r.to + 1]))];
    for (const [from, to] of places) {
      for (const [left, right] of [[0, 0], [1, 0], [0, 1], [1, 1], [2, 0], [0, 2], [2, 1], [1, 2], [2, 2]]) {
        const a = from - left, b = to + right;
        if (a < 1 || b >= items.length) continue;
        const removed = items.slice(a, b);
        const starts = doors(items[a - 1], road, 'leave', now.passes[a - 1], false);
        const targets = doors(items[b], road, 'enter', now.passes[b], false);
        const avoid = new Set([...removed.filter((_x, i) => now.passes[a + i].wrong).map((x) => x.member.id), items[a - 1].member.id, items[b].member.id]);
        const path = drive(starts, targets, network.waysAt, network.lengthOf, avoid, road);
        if (!path) continue;
        // Members that stay in use keep their entry (and role).
        const pool = [...removed];
        const fill = path.map((way) => {
          const at = pool.findIndex((x) => x.member.id === way.id);
          return at >= 0 ? pool.splice(at, 1)[0] : { key: newKey(), member: { id: way.id, type: 'way', role: '' }, way };
        });
        const order = [...items.slice(0, a), ...fill, ...items.slice(b)];
        const after = analyse(order, road);
        if (after.cost >= now.cost) continue;
        return { kind: pool.length ? 'replace' : 'add', order, moved: [], added: fill.filter((x) => !removed.includes(x)), removed: pool, after, unique: true };
      }
    }
    return null;
  }

  /** A short piece the route is better off without. @param {Item[]} items @param {Road} road @param {Analysis} now @returns {Suggestion | null} */
  function dropPiece(items, road, now) {
    /** @type {Suggestion | null} */ let best = null;
    for (const run of now.runs) {
      if (run.to - run.from > 2 || now.runs.length < 2) continue;
      const removed = items.slice(run.from, run.to + 1);
      const order = items.filter((x) => !removed.includes(x));
      const after = analyse(order, road);
      if (after.cost < now.cost && (!best || after.cost < best.after.cost)) best = { kind: 'remove', order, moved: [], added: [], removed, after, unique: false };
    }
    return best;
  }

  /**
   * Puts the given members in front of position `at` (counted in the current list). If they
   * connect better in another order among themselves, that order is used.
   * @param {Item[]} items @param {Set<number>} keys @param {number} at @param {Road} road
   * @returns {{ order: Item[], after: Analysis }}
   */
  function moveTo(items, keys, at, road) {
    const moved = items.filter((x) => keys.has(x.key));
    const before = items.slice(0, at).filter((x) => !keys.has(x.key));
    const behind = items.slice(at).filter((x) => !keys.has(x.key));
    const variants = [moved, [...moved].reverse()];
    if (moved.length > 1 && moved.length <= SHORT_RUN && before.length && behind.length) {
      const a = analyse(before, road), b = analyse(behind, road);
      variants.push(...pathsThrough(doors(before[before.length - 1], road, 'leave', a.passes[before.length - 1], before.length === 1),
        doors(behind[0], road, 'enter', b.passes[0], behind.length === 1), moved, road).filter((p) => p.length === moved.length));
    }
    /** @type {{ order: Item[], after: Analysis } | null} */ let best = null;
    for (const variant of variants) {
      const order = [...before, ...variant, ...behind];
      const after = analyse(order, road);
      if (!best || after.cost < best.after.cost) best = { order, after };
    }
    return /** @type {{ order: Item[], after: Analysis }} */ (best);
  }

  /** Best place for a way that is not in the route yet. @param {Item[]} items @param {Item} item @param {Road} road */
  function placeNew(items, item, road) {
    /** @type {{ order: Item[], after: Analysis } | null} */ let best = null;
    // Later places win ties, so without any connection it goes to the end.
    for (let at = 0; at <= items.length; at++) {
      const order = [...items.slice(0, at), item, ...items.slice(at)];
      const after = analyse(order, road);
      if (!best || after.cost <= best.after.cost) best = { order, after };
    }
    return /** @type {{ order: Item[], after: Analysis }} */ (best);
  }

  /**
   * Gives stops and platforms their missing role and puts them next to the halt they belong to.
   * @param {Member[]} members @param {(m: Member) => 'stop' | 'platform' | null} missingRole
   * @param {(m: Member, others: Member[]) => Member | null} partnerOf   The member of the same halt, if there is one.
   * @returns {Member[]}
   */
  function withRoles(members, missingRole, partnerOf) {
    let result = members;
    for (const m of members) {
      const role = missingRole(m);
      if (!role) continue;
      const rest = result.filter((x) => x !== m), stops = rest.filter((x) => isStopRole(x.role));
      const partner = partnerOf(m, stops) ?? stops[stops.length - 1];
      const at = partner ? rest.indexOf(partner) + (role === 'stop' && kindOf(partner.role) === 'platform' ? 0 : 1) : 0;
      result = [...rest.slice(0, at), { ...m, role }, ...rest.slice(at)];
    }
    return result;
  }

  /** Member list with the route's ways replaced by `ways`; all other members keep their place. @param {Member[]} members @param {Member[]} ways @param {(m: Member) => boolean} [isWay] @returns {Member[]} */
  function withWays(members, ways, isWay = isRouteWay) {
    /** @type {Member[]} */ const result = [];
    let next = 0;
    let end = 0;
    for (const m of members) {
      if (!isWay(m)) { result.push(m); continue; }
      if (next < ways.length) { result.push(ways[next++]); end = result.length; }
    }
    result.splice(next ? end : result.length, 0, ...ways.slice(next));
    return result;
  }

  /** Same for stops and platforms. @param {Member[]} members @param {Member[]} stops @returns {Member[]} */
  function withStops(members, stops) {
    let next = 0;
    return members.map((m) => (isStopRole(m.role) ? stops[next++] : m));
  }

  // --- Stops along the route --------------------------------------------------

  /** Halts in driving order; those without a known place stay behind their predecessor. @param {Halt[]} halts */
  function sortedHalts(halts) {
    const result = halts.filter((h) => !h.misplaced);
    for (const halt of halts.filter((h) => h.misplaced)) {
      // The other half of the same stop: stop position first, then the platform.
      const half = halfOf(halt, halts), beside = half ? result.indexOf(half) : -1;
      if (beside >= 0) { result.splice(beside + (halt.kinds.includes('stop') ? 0 : 1), 0, halt); continue; }
      let at = result.findIndex((h) => h.at >= 0 && h.metres > halt.metres);
      if (at < 0) at = result.length;
      result.splice(at, 0, halt);
    }
    return result;
  }

  // --- Other direction ------------------------------------------------------------------

  /**
   * @typedef {{ items: Item[], passes: Pass[], lines: Point[][], road: Road }} Drive   lines: in driving direction
   * @typedef {'parallel' | 'end' | 'oneway' | 'differs'} Split
   * @typedef {{ kind: Split, own: Run | null, other: Run | null, metres: number, otherMetres: number }} Fork
   */

  /** Metres both routes drive in opposite and in the same direction. @param {Drive} a @param {Drive} b */
  function overlap(a, b) {
    const entered = new Map(b.items.map((x, i) => [x.member.id, b.passes[i]]));
    let opposite = 0, same = 0;
    a.items.forEach((x, i) => {
      const p = a.passes[i], q = entered.get(x.member.id);
      if (!q || p.unknown || q.unknown || p.ring || q.ring) return;
      if (p.enter === q.enter) same += lineLength(a.lines[i]); else opposite += lineLength(a.lines[i]);
    });
    return { opposite, same };
  }

  /** How likely `b` is the way back of `a`; 0 = it is not. @param {Tags} a @param {Tags} b @param {{ opposite: number, same: number }} shared @param {boolean} sameMaster */
  function counterScore(a, b, shared, sameMaster) {
    if (a.route !== b.route || (!sameMaster && !sameLine(a, b)) || (sameMaster && a.ref && b.ref && plainValue(a.ref) !== plainValue(b.ref))) return 0;
    const like = (/** @type {string | undefined} */ x, /** @type {string | undefined} */ y) => (x && y && sameStop(x, y) ? 1 : 0);
    const turned = like(a.from, b.to) + like(a.to, b.from), alike = like(a.from, b.from) + like(a.to, b.to);
    if (shared.same > shared.opposite || (!shared.opposite && turned <= alike)) return 0;
    return 1 + (turned - alike) * 1000 + shared.opposite - shared.same;
  }

  /** Distance from the points of one line to the closest of the others. @param {Point[][]} lines @param {Point[][]} others */
  function farthest(lines, others) {
    const boxes = others.filter((l) => l.length > 1).map((line) => ({ line, west: Math.min(...line.map((p) => p[0])), east: Math.max(...line.map((p) => p[0])), south: Math.min(...line.map((p) => p[1])), north: Math.max(...line.map((p) => p[1])) }));
    let most = 0;
    for (const line of lines) for (const p of line) {
      let least = Infinity;
      for (const b of boxes) {
        // A box farther away than the best so far cannot help.
        const out = distance(p, [Math.max(b.west, Math.min(p[0], b.east)), Math.max(b.south, Math.min(p[1], b.north))]);
        if (out < least) least = Math.min(least, nearest(p, b.line).distance);
      }
      most = Math.max(most, least);
    }
    return most;
  }

  /** Carriageways of one road lie at most this far apart (metres). */
  const PARALLEL = 45;
  /** Turning loops at the terminus are at most this long. */
  const LOOP = 800;
  /** A pair of oneway streets needs some two-way street to reach it, but not much more than this. */
  const APPROACH = 400;

  /**
   * Where two directions of a line use different ways, in the driving order of `a`.
   * Separate carriageways, oneway pairs and turning loops are normal; only "differs" is worth a look.
   * @param {Drive} a @param {Drive} b @returns {{ sections: Fork[], shared: number }}   shared: share of a's length both use (0..1)
   */
  function compareDrives(a, b) {
    /** @param {Drive} x @param {Drive} y */
    const apart = (x, y) => {
      const ids = new Set(y.items.map((i) => i.member.id));
      /** @type {Run[]} */ const runs = [];
      x.items.forEach((item, i) => {
        if (ids.has(item.member.id)) return;
        const last = runs[runs.length - 1];
        if (last && last.to === i - 1) last.to = i; else runs.push({ from: i, to: i, wrong: false });
      });
      return runs;
    };
    const mine = apart(a, b), theirs = apart(b, a);
    const idAt = (/** @type {Drive} */ x, /** @type {number} */ i) => x.items[i]?.member.id;
    const linesOf = (/** @type {Drive} */ x, /** @type {Run} */ r) => x.lines.slice(r.from, r.to + 1);
    const metresOf = (/** @type {Drive} */ x, /** @type {Run | null} */ r) => (r ? linesOf(x, r).reduce((sum, l) => sum + lineLength(l), 0) : 0);
    /** Metres away from the other direction, on oneway and on two-way streets. @param {Drive} x @param {Run | null} r @param {Drive} y */
    const away = (x, r, y) => {
      const sum = { oneway: 0, both: 0 };
      if (r) for (let i = r.from; i <= r.to; i++) {
        const { way } = x.items[i], d = way && directions(way.tags, x.road);
        if (d && farthest([x.lines[i]], y.lines) > PARALLEL) sum[d.forward !== d.backward ? 'oneway' : 'both'] += lineLength(x.lines[i]);
      }
      return sum;
    };
    const atEnd = (/** @type {Drive} */ x, /** @type {Run | null} */ r) => !!r && (r.from === 0 || r.to === x.items.length - 1);
    /** @param {Run | null} own @param {Run | null} other @returns {Fork} */
    const section = (own, other) => {
      const metres = metresOf(a, own), otherMetres = metresOf(b, other);
      const p = away(a, own, b), q = away(b, other, a), oneway = p.oneway + q.oneway, both = p.both + q.both;
      const kind = !oneway && !both ? 'parallel' : (atEnd(a, own) || atEnd(b, other)) && Math.max(metres, otherMetres) <= LOOP ? 'end'
        : oneway && (both <= APPROACH || oneway >= both) ? 'oneway' : 'differs';
      return { kind, own, other, metres, otherMetres };
    };
    /** @type {Set<Run>} */ const used = new Set();
    /** @type {Fork[]} */ const sections = mine.map((own) => {
      const before = idAt(a, own.from - 1), behind = idAt(a, own.to + 1);
      // The way back leaves the shared part where this one joins it again.
      const other = theirs.find((r) => !used.has(r) && ((!!behind && idAt(b, r.from - 1) === behind) || (!!before && idAt(b, r.to + 1) === before))) ?? null;
      if (other) used.add(other);
      return section(own, other);
    });
    for (const r of theirs) if (!used.has(r)) sections.push(section(null, r));
    const total = metresOf(a, { from: 0, to: a.items.length - 1, wrong: false });
    return { sections, shared: total ? 1 - mine.reduce((sum, r) => sum + metresOf(a, r), 0) / total : 0 };
  }

  // --- Stops the route passes but does not have -------------------------------------------

  /**
   * @typedef {{ id: string, type: string, kind: 'stop' | 'platform', name: string, points: Point[], direction: string, refs: string[], elsewhere: number, used: number, partners: string[] }} Candidate
   *   elsewhere: metres to the closest road that does not belong to the route; used: how many other routes have it;
   *   partners: what stands next to it in those routes
   * @typedef {{ name: string, members: Member[], index: number, after: string, metres: number, extends: boolean, unsure: boolean, points: Point[] }} NewHalt
   */

  const MODES = ['bus', 'trolleybus', 'coach', 'minibus', 'share_taxi', 'tram', 'light_rail', 'subway', 'train', 'monorail', 'funicular', 'ferry', 'aerialway'];

  /** Is this stop or platform in use and meant for this kind of route? @param {Tags} tags @param {string} mode */
  function servesMode(tags, mode) {
    if (!roleFor(tags) || tags.disused === 'yes' || tags.abandoned === 'yes' || /^(no|private)$/.test(tags.access || '')) return false;
    const accepted = [mode, ...(ROAD_ROUTES.has(mode) && mode !== 'share_taxi' ? ['bus'] : [])];
    if (accepted.some((m) => tags[m] === 'no')) return false;
    if (MODES.some((m) => tags[m] === 'yes' || tags[m] === 'designated')) return accepted.some((m) => tags[m] === 'yes' || tags[m] === 'designated');
    if (tags.highway === 'bus_stop') return ROAD_ROUTES.has(mode);
    if (tags.railway) return RAIL_ROUTES.has(mode);
    return true;
  }

  /** On which side of the drive its platforms stand: 1 = left, -1 = right, 0 = too few to tell. @param {Array<{ points: Point[] }>} platforms @param {Point[][]} lines */
  function platformSide(platforms, lines) {
    let sum = 0, count = 0;
    for (const { points } of platforms) {
      let best = { distance: 20, side: 0 };
      for (const line of lines) for (const p of points) { const n = nearest(p, line); if (n.distance < best.distance) best = n; }
      if (best.side) { sum += best.side; count++; }
    }
    return { sum, count };
  }

  /**
   * Stops and platforms beside the drive that are not in the route: whole halts, or the missing half of one.
   * @param {Halt[]} halts @param {Array<{ points: Point[] }>} places   Position of each halt
   * @param {Drive} driven @param {Candidate[]} candidates @param {number} side   1 left, -1 right @param {string} ref @returns {NewHalt[]}
   */
  function missingHalts(halts, places, driven, candidates, side, ref) {
    const { items, passes, lines, road } = driven;
    /** @type {number[]} */ const offsets = [];
    let total = 0;
    for (const line of lines) { offsets.push(total); total += lineLength(line); }
    const between = (/** @type {Point[]} */ a, /** @type {Point[]} */ b) => Math.min(Infinity, ...a.flatMap((p) => b.map((q) => distance(p, q))));
    const has = (/** @type {Halt} */ h, /** @type {string} */ kind) => h.members.some((m) => m.role.startsWith(kind));
    // A route that lists only platforms (or only stop positions) does so on purpose.
    const uses = (/** @type {string} */ kind) => !halts.length || halts.filter((h) => has(h, kind)).length * 2 > halts.length;
    const oneway = (/** @type {number} */ i) => { const d = items[i].way && directions(items[i].way.tags, road); return !!d && d.forward !== d.backward; };

    /** @type {Array<{ c: Candidate, metres: number, distance: number, oneway: boolean }>} */ const good = [];
    /** @type {Candidate[]} */ const across = [];
    for (const c of candidates) {
      if (c.refs.length && !c.refs.some((r) => plainValue(ref).split(';').includes(r))) continue;
      const reach = c.kind === 'stop' ? 1 : 20;
      let best = { metres: 0, distance: Infinity, oneway: false }, seen = false;
      lines.forEach((line, i) => {
        for (const p of c.points) {
          const n = nearest(p, line);
          if (n.distance > reach || n.distance > c.elsewhere + 2) continue;
          seen = true;
          if (c.kind === 'platform' && n.side !== side) continue;
          const forward = !passes[i].enter || passes[i].enter === items[i].way?.nodes[0];
          if (c.kind === 'stop' && /^(forward|backward)$/.test(c.direction) && (c.direction === 'forward') !== forward) continue;
          if (n.distance < best.distance) best = { metres: offsets[i] + n.along, distance: n.distance, oneway: oneway(i) || c.direction !== '' };
        }
      });
      if (best.distance < Infinity) good.push({ c, ...best }); else if (seen && c.kind === 'platform') across.push(c);
    }
    // Other routes pair this stop position with a platform across the road: it belongs to the other direction.
    const turned = (/** @type {Candidate} */ c) => c.kind === 'stop' && across.some((x) => c.partners.includes(x.id));
    // Some routes list the platform's outline, others the pole beside it.
    const listed = halts.flatMap((h) => h.members.filter((m) => kindOf(m.role) === 'platform').map((m) => m.type));
    const habit = (/** @type {Candidate} */ c) => listed.filter((t) => t === c.type).length;

    /** @type {Array<{ halt: number, name: string, metres: number, parts: typeof good }>} */ const groups = [];
    // Platforms first: they decide on which side a halt lies. Of several, the one other routes use.
    for (const g of good.sort((a, b) => Number(b.c.kind === 'platform') - Number(a.c.kind === 'platform') || Number(turned(a.c)) - Number(turned(b.c)) || habit(b.c) - habit(a.c) || b.c.used - a.c.used || a.distance - b.distance)) {
      const belongs = (/** @type {string} */ name, /** @type {Point[]} */ points, /** @type {number} */ metres) => Math.abs(metres - g.metres) < 200
        && between(points, g.c.points) < (name && g.c.name ? (sameStop(name, g.c.name) ? 120 : 0) : 40);
      const own = halts.map((h, i) => (h.at >= 0 && belongs(h.name, places[i].points, h.metres) ? i : -1)).filter((i) => i >= 0), halt = own[0] ?? -1;
      const known = groups.find((x) => (halt >= 0 ? x.halt === halt : x.halt < 0 && x.parts.some((p) => belongs(p.c.name, p.c.points, p.metres))));
      if (own.some((i) => has(halts[i], g.c.kind))) continue;
      if (known) {
        const rival = known.parts.findIndex((p) => p.c.kind === g.c.kind);
        // Both directions often have a stop position under the same name: the one at the platform counts.
        const anchor = halt >= 0 ? places[halt].points : known.parts.find((p) => p.c.kind !== g.c.kind)?.c.points ?? [];
        // Where both directions share one stop position it lies right at this platform, too.
        if (rival < 0) { if (!turned(g.c) || between(anchor, g.c.points) <= 12) known.parts.push(g); }
        else if (g.c.kind === 'stop' && turned(g.c) === turned(known.parts[rival].c) && between(anchor, g.c.points) < between(anchor, known.parts[rival].c.points)) known.parts[rival] = g;
        known.name ||= g.c.name;
      }
      else if (!turned(g.c) || (halt >= 0 && between(places[halt].points, g.c.points) <= 12)) groups.push({ halt, name: g.c.name, metres: g.metres, parts: [g] });
    }

    /** @type {NewHalt[]} */ const result = [];
    for (const { halt, name, metres, parts } of groups) {
      const platform = parts.find((p) => p.c.kind === 'platform');
      const wanted = parts.filter((p) => uses(p.c.kind) || (halt < 0 && parts.length === 1)).sort((a, b) => Number(a.c.kind === 'platform') - Number(b.c.kind === 'platform'));
      if (!wanted.length) continue;
      const [stop] = parts.filter((p) => p.c.kind === 'stop');
      // A stop position whose only platform stands across the road serves the other direction.
      if (halt < 0 && !platform && !stop.oneway && across.some((c) => between(c.points, stop.c.points) < (c.name && name ? (sameStop(c.name, name) ? 120 : 0) : 40))) continue;
      const members = wanted.map((p) => ({ id: p.c.id, type: p.c.type, role: p.c.kind }));
      const points = wanted.flatMap((p) => p.c.points);
      if (halt >= 0) {
        const { indexes } = halts[halt];
        result.push({ name: halts[halt].name || name, members, index: members[0].role === 'stop' ? indexes[0] : indexes[indexes.length - 1] + 1, after: '', metres, extends: true, unsure: false, points });
        continue;
      }
      // At a bus station the other bays are for other routes. Something without a name so close is no stop of its own, either.
      if (halts.some((h, i) => { const far = between(places[i].points, points); return name ? far < STATION && samePlace(h.name, name) && !!(bayIn(h.name) || bayIn(name)) : far < STATION / 2; })) continue;
      const before = halts.filter((h) => h.at >= 0 && !h.misplaced && h.metres <= metres).pop();
      result.push({ name, members, index: before ? before.indexes[before.indexes.length - 1] + 1 : halts[0]?.indexes[0] ?? 0, after: before?.name ?? '', metres, extends: false, unsure: !platform && !stop.oneway, points });
    }
    return result.sort((a, b) => a.metres - b.metres);
  }

  // --- What belongs to a stop -----------------------------------------------------------

  /**
   * @typedef {{ id: string, type: string, tags: Tags, points: Point[] }} Thing
   * @typedef {{ platforms: Thing[], stops: Thing[], facilities: Thing[], footways: Thing[], roads: Array<{ tags: Tags, points: Point[] }>, areas: Relation[], groups: Relation[], pairs: Array<[string, string]> }} Surroundings
   *   groups: stop_area_group relations with stops or platforms as direct members
   *   pairs: platform and stop position that stand next to each other in a route
   * @typedef {{ platforms: Thing[], shared: Thing[], name: string, ref: string }} Side   One waiting place: often a pole and the platform behind it, mapped separately.
   *   shared: long platform with several poles, each of which is a waiting place of its own; ref: sign of the bay (local_ref)
   * @typedef {'stop' | 'sidewalk' | 'shelter' | 'bench' | 'bin' | 'tickets' | 'board' | 'other'} LinkKind
   *   why: ref = same local_ref; whole = belongs to the stop_area as a whole, not to one platform
   * @typedef {'sure' | 'guess' | 'unclear'} Certainty   In the same stop_area; near and on the same side of the road; just as near to another platform.
   * @typedef {{ thing: Thing, kind: LinkKind, certainty: Certainty, why: 'area' | 'ref' | 'route' | 'name' | 'near' | 'whole', distance: number, line: [Point, Point] }} Link
   */

  /** Separately mapped equipment of a stop; null = something else. @param {Tags} tags @returns {LinkKind | null} */
  function facilityOf(tags) {
    // Picnic shelters, lean-tos and the like do not belong to a bus stop.
    if (tags.amenity === 'shelter') return !tags.shelter_type || tags.shelter_type === 'public_transport' ? 'shelter' : null;
    if (tags.amenity === 'bench') return 'bench';
    if (tags.amenity === 'waste_basket') return 'bin';
    if (tags.amenity === 'vending_machine' && /public_transport_tickets/.test(tags.vending || '')) return 'tickets';
    if (tags.information === 'departures_board' || tags.highway === 'passenger_information_display') return 'board';
    return null;
  }

  const isStopArea = (/** @type {{ tags: Tags }} */ r) => r.tags.public_transport === 'stop_area';

  /** Is the point inside the closed shape? @param {Point} p @param {Point[]} shape */
  function insideOf(p, shape) {
    const last = shape[shape.length - 1];
    if (shape.length < 4 || shape[0][0] !== last[0] || shape[0][1] !== last[1]) return false;
    let inside = false;
    for (let i = 1; i < shape.length; i++) {
      const a = shape[i - 1], b = shape[i];
      if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
    return inside;
  }

  /** Shortest way between two shapes; a point inside a closed shape touches it. @param {Point[]} a @param {Point[]} b @returns {{ distance: number, line: [Point, Point] } | null} */
  function shortest(a, b) {
    if (!a.length || !b.length) return null;
    if (insideOf(a[0], b)) return { distance: 0, line: [a[0], a[0]] };
    if (insideOf(b[0], a)) return { distance: 0, line: [b[0], b[0]] };
    /** @type {{ distance: number, line: [Point, Point] }} */ let best = { distance: Infinity, line: [a[0], b[0]] };
    /** @param {Point[]} points @param {Point[]} shape @param {boolean} turned */
    const measure = (points, shape, turned) => {
      for (const p of points) {
        const kx = Math.cos(p[1] * Math.PI / 180) * 111195, ky = 111195;
        for (let i = Math.min(1, shape.length - 1); i < shape.length; i++) {
          const from = shape[Math.max(0, i - 1)], ax = (from[0] - p[0]) * kx, ay = (from[1] - p[1]) * ky;
          const dx = (shape[i][0] - from[0]) * kx, dy = (shape[i][1] - from[1]) * ky, len = dx * dx + dy * dy;
          const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0, d = Math.hypot(ax + t * dx, ay + t * dy);
          if (d >= best.distance) continue;
          /** @type {Point} */ const q = [from[0] + t * (shape[i][0] - from[0]), from[1] + t * (shape[i][1] - from[1])];
          best = { distance: d, line: turned ? [q, p] : [p, q] };
        }
      }
    };
    measure(a, b, false); measure(b, a, true);
    return best;
  }

  /** Does the straight line cross one of the roads? Touching a road's end does not count. @param {[Point, Point]} line @param {Array<{ points: Point[] }>} roads */
  function crossesRoad([p, q], roads) {
    const turn = (/** @type {Point} */ a, /** @type {Point} */ b, /** @type {Point} */ c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    return roads.some(({ points }) => points.some((b, i) => {
      if (!i) return false;
      const a = points[i - 1];
      return turn(p, q, a) * turn(p, q, b) <= 0 && turn(a, b, p) * turn(a, b, q) < 0;
    }));
  }

  const listOfRefs = (/** @type {string | undefined} */ v) => (v ?? '').split(/[;,]/).map((x) => x.trim().toUpperCase()).filter(Boolean);
  const bayOf = (/** @type {Tags} */ tags) => listOfRefs(tags.local_ref ?? tags.loc_ref);

  /**
   * Groups the pole and the platform behind it. Two platforms with a shape of their own stay apart,
   * and so do several poles along one platform, as at a bus station.
   * @param {Surroundings} here @returns {Side[]}
   */
  function sidesOf({ platforms, roads, pairs }) {
    const flat = platforms.filter((p) => p.points.length > 1), poles = platforms.filter((p) => p.points.length === 1);
    /** @type {Map<Thing, Thing[]>} */ const at = new Map(flat.map((p) => [p, []]));
    /** @param {Thing[]} things @param {Thing[]} shared @returns {Side} */
    const sideWith = (things, shared = []) => ({ platforms: things, shared, name: [...things, ...shared].map((p) => p.tags.name).find(Boolean) ?? '', ref: things.map((p) => bayOf(p.tags).join(';')).find(Boolean) ?? '' });
    /** @type {Side[]} */ const alone = [];
    for (const pole of poles) {
      const name = pole.tags.name || '';
      /** @type {{ behind: Thing, distance: number } | null} */ let best = null;
      for (const behind of flat) {
        const gap = shortest(pole.points, behind.points);
        if (!gap || gap.distance > 8 || (best && gap.distance >= best.distance) || (name && behind.tags.name && !sameStop(name, behind.tags.name)) || crossesRoad(gap.line, roads)) continue;
        best = { behind, distance: gap.distance };
      }
      if (best) at.get(best.behind)?.push(pole); else alone.push(sideWith([pole]));
    }
    const stopsOf = (/** @type {Thing} */ pole) => pairs.filter(([id]) => id === pole.id).map(([, stop]) => stop);
    /** Two signs of one waiting place? @param {Thing} a @param {Thing} b */
    const same = (a, b) => {
      const p = bayOf(a.tags), q = bayOf(b.tags), x = stopsOf(a), y = stopsOf(b);
      if (p.length && q.length) return p.some((v) => q.includes(v));
      return distance(a.points[0], b.points[0]) < 15 && (!x.length || !y.length || x.some((v) => y.includes(v)));
    };
    return [...[...at].flatMap(([behind, list]) => {
      /** @type {Thing[][]} */ const bays = [];
      for (const pole of list) { const bay = bays.find((b) => b.some((other) => same(pole, other))); if (bay) bay.push(pole); else bays.push([pole]); }
      return bays.length > 1 ? bays.map((bay) => sideWith(bay, [behind])) : [sideWith([behind, ...list])];
    }), ...alone];
  }

  /** Everything that belongs to one waiting place, or may do so. @param {Side} side @param {Side[]} sides @param {Surroundings} here @returns {Link[]} */
  function linksOf(side, sides, here) {
    const REACH = 20, MARGIN = 5;
    const { stops, facilities, footways, roads, areas, pairs } = here;
    const areasWith = (/** @type {string[]} */ ids) => areas.filter((a) => a.members.some((m) => ids.includes(m.id)));
    const idsOf = (/** @type {Side} */ s) => s.platforms.map((p) => p.id);
    const own = areasWith(idsOf(side)), others = sides.filter((s) => s !== side);
    /** @param {Side} s @param {Thing} thing */
    const gapTo = (s, thing) => {
      /** @type {{ distance: number, line: [Point, Point] } | null} */ let best = null;
      for (const p of s.platforms) { const gap = shortest(p.points, thing.points); if (gap && (!best || gap.distance < best.distance)) best = gap; }
      return best;
    };
    const together = (/** @type {Thing} */ thing) => own.some((a) => a.members.some((m) => m.id === thing.id));
    /** @type {Link[]} */ const links = [];

    for (const thing of facilities) {
      const gap = gapTo(side, thing), inArea = together(thing), kind = facilityOf(thing.tags) ?? 'other';
      if (!gap || (kind === 'other' && !inArea)) continue;
      // The bus station itself, a path and the like: part of the stop, but of no single platform.
      if (kind === 'other') { links.push({ thing, kind, certainty: 'sure', why: 'whole', ...gap }); continue; }
      if (!inArea && (gap.distance > REACH || areasWith([thing.id]).length || crossesRoad(gap.line, roads))) continue;
      if (!inArea && kind === 'shelter' && thing.tags.name && side.name && !sameStop(thing.tags.name, side.name)) continue;
      // The nearest platform has it, unless a second one is about as near.
      let mine = true, clear = true;
      for (const other of others) {
        if (inArea && !own.some((a) => a.members.some((m) => idsOf(other).includes(m.id)))) continue;
        const rival = gapTo(other, thing);
        // One roof over several bays of the same platform serves them all.
        if (rival && gap.distance <= 1 && rival.distance <= 1 && other.shared.some((p) => side.shared.includes(p))) continue;
        if (!rival || (!inArea && crossesRoad(rival.line, roads)) || rival.distance >= gap.distance + MARGIN || (gap.distance <= 1 && rival.distance > 3)) continue;
        clear = false;
        if (gap.distance >= rival.distance + MARGIN || (rival.distance <= 1 && gap.distance > 3)) mine = false;
      }
      if (mine) links.push({ thing, kind, certainty: clear ? inArea ? 'sure' : 'guess' : 'unclear', why: inArea ? 'area' : 'near', ...gap });
    }

    // Stop position: the one with the same sign, else what the routes pair with this platform, else the nearest of the same stop_area, else the nearest of that name.
    const ids = idsOf(side), bay = listOfRefs(side.ref);
    const signed = (/** @type {Thing} */ stop) => { const sign = bayOf(stop.tags); return !bay.length || !sign.length ? null : sign.some((v) => bay.includes(v)); };
    const named = (/** @type {Thing} */ stop) => !stop.tags.name || !side.name || sameStop(stop.tags.name, side.name);
    const paired = (/** @type {Thing} */ stop, /** @type {string[]} */ platforms) => pairs.some(([p, s]) => s === stop.id && platforms.includes(p));
    const near = stops.map((thing) => ({ thing, gap: gapTo(side, thing), inArea: together(thing), route: paired(thing, ids) && named(thing), ref: signed(thing) === true && named(thing) }))
      .filter((x) => x.gap && x.gap.distance < 80 && signed(x.thing) !== false && (x.inArea || named(x.thing))).sort((a, b) => /** @type {any} */ (a.gap).distance - /** @type {any} */ (b.gap).distance);
    // Routes pair it with another platform only, and it does not lie right here either.
    const free = near.filter((x) => x.route || /** @type {any} */ (x.gap).distance <= 12 || !others.some((o) => paired(x.thing, idsOf(o))));
    const byName = free.filter((x) => { const name = x.thing.tags.name || '', { distance: d } = /** @type {any} */ (x.gap); return name && side.name ? sameStop(name, side.name) && d < 40 : d < 15 && !areasWith([x.thing.id]).length; });
    const marked = near.filter((x) => x.ref && (x.inArea || /** @type {any} */ (x.gap).distance < 40)), routed = near.filter((x) => x.route), inside = free.filter((x) => x.inArea), chosen = marked.length ? marked : routed.length ? routed : inside.length ? inside : byName;
    const [first] = chosen;
    for (const x of chosen) {
      const gap = /** @type {{ distance: number, line: [Point, Point] }} */ (x.gap), least = /** @type {any} */ (first.gap).distance;
      if (!x.route && gap.distance > least + 3) break;
      const clear = x.route || chosen.length < 2 || /** @type {any} */ (chosen[1].gap).distance > least + 3;
      links.push({ thing: x.thing, kind: 'stop', certainty: clear ? x.inArea ? 'sure' : 'guess' : 'unclear', why: x.inArea ? 'area' : x.ref ? 'ref' : x.route ? 'route' : x.thing.tags.name && side.name ? 'name' : 'near', ...gap });
    }

    // A pole alone: people wait on the sidewalk.
    if (!side.shared.length && side.platforms.every((p) => p.points.length === 1)) {
      const [walk] = footways.map((thing) => ({ thing, gap: gapTo(side, thing) })).filter((x) => x.gap && x.gap.distance < 4 && !crossesRoad(x.gap.line, roads))
        .sort((a, b) => /** @type {any} */ (a.gap).distance - /** @type {any} */ (b.gap).distance);
      if (walk?.gap) links.push({ thing: walk.thing, kind: 'sidewalk', certainty: 'guess', why: 'near', ...walk.gap });
    }
    return links;
  }

  /** Is there a sidewalk by the tags of the road beside the platform? null = nothing tagged. @param {Side} side @param {Surroundings['roads']} roads */
  function sidewalkOfRoad(side, roads) {
    let best = { distance: 15, side: 0 }, /** @type {Tags} */ tags = {};
    for (const road of roads) for (const p of side.platforms.flatMap((x) => x.points)) { const n = nearest(p, road.points); if (n.distance < best.distance) { best = n; tags = road.tags; } }
    return sidewalkAt(tags, best.side);
  }

  /** Does the road's own sidewalk tag cover the side on which the platform stands? null = not tagged. @param {Tags} tags @param {number} side  1 left of the way's direction, -1 right @returns {boolean | null} */
  function sidewalkAt(tags, side) {
    if (!side) return null;
    const name = side > 0 ? 'left' : 'right', own = tags[`sidewalk:${name}`] ?? tags['sidewalk:both'];
    if (own) return own !== 'no';
    const all = tags.sidewalk;
    if (!all) return null;
    return all === 'both' || all === 'yes' || all === 'separate' || all === name;
  }

  /**
   * @typedef {{ key: string, value: string, links: Link[], clash: 'object' | 'tags' | '' }} Equipment
   *   value: tag at the platform; clash: "no" although it stands there, or pole and platform say different things
   */

  /** Equipment by the tags of the platform and by separate objects. @param {Side} side @param {Link[]} links @returns {Equipment[]} */
  function equipmentOf(side, links) {
    const CLOSE = 5;
    const read = (/** @type {Thing[]} */ list, /** @type {string} */ key) => [...new Set(list.map((p) => p.tags[key]).filter(Boolean))];
    // A platform with several bays only says something about all of them together, so the bay's own pole comes first.
    const values = (/** @type {string} */ key) => { const own = read(side.platforms, key); return own.length ? own : read(side.shared, key); };
    return ['shelter', 'bench', 'bin', 'lit', 'tactile_paving', 'wheelchair', 'departures_board', 'passenger_information_display'].map((key) => {
      const found = links.filter((l) => l.kind === key), all = values(key);
      const certain = found.some((l) => l.certainty === 'sure' || (l.certainty === 'guess' && l.distance <= CLOSE));
      const clash = all.includes('no') && certain ? 'object' : all.includes('no') && all.some((v) => v !== 'no') ? 'tags' : '';
      return { key, value: all.join(' / '), links: found, clash };
    });
  }

  /**
   * @typedef {{ kind: 'part' | 'none' | 'split' | 'group', area: string, name: string, members: Member[], others: string[], minor: boolean }} AreaFinding
   *   part: members are missing in `area`; none: no stop_area yet, `members` would be in it; split: several stop_areas share this stop;
   *   group: no stop_area, but a stop_area_group has the platforms and stop positions themselves
   *   minor: only the pole or only the outline of a platform is missing, the other one is there. Some mappers do so on purpose.
   */

  /** Checks the stop_area of one waiting place; null = in order, or too little is known. @param {Side} side @param {Side[]} sides @param {Surroundings} here @returns {AreaFinding | null} */
  function areaFinding(side, sides, here) {
    const { areas } = here;
    const memberOf = (/** @type {Thing} */ t, /** @type {string} */ role) => ({ id: t.id, type: t.type, role });
    /** @param {Side} s @returns {Member[]} */
    const core = (s) => [...[...s.platforms, ...s.shared].map((p) => memberOf(p, 'platform')), ...linksOf(s, sides, here).filter((l) => l.kind === 'stop' && l.certainty !== 'unclear').map((l) => memberOf(l.thing, 'stop'))];
    const mine = core(side), has = (/** @type {Relation} */ a, /** @type {Member} */ m) => a.members.some((x) => x.id === m.id);
    const own = areas.filter((a) => mine.some((m) => has(a, m)));
    const lost = mine.filter((m) => !own.some((a) => has(a, m)));
    if (own.length > 1) {
      // One stop_area that has everything is enough.
      return own.some((a) => mine.every((m) => has(a, m))) ? null : { kind: 'split', area: '', name: side.name, members: lost, others: own.map((a) => a.id), minor: false };
    }
    const twin = mine.some((m) => m.role === 'platform' && own.some((a) => has(a, m)));
    if (own.length) return lost.length ? { kind: 'part', area: own[0].id, name: own[0].tags.name || side.name, members: lost, others: [], minor: twin && lost.every((m) => m.role === 'platform') } : null;
    if (!side.name) return null;

    // Both directions of a stop share one stop_area.
    const group = sides.filter((s) => s === side || (s.name && sameStop(s.name, side.name) && s.platforms.some((p) => side.platforms.some((q) => (shortest(p.points, q.points)?.distance ?? Infinity) < 100))));
    const near = areas.filter((a) => (a.tags.name && sameStop(a.tags.name, side.name)) || group.some((s) => core(s).some((m) => has(a, m))));
    if (near.length > 1) return { kind: 'split', area: '', name: side.name, members: mine, others: near.map((a) => a.id), minor: false };
    if (near.length) return { kind: 'part', area: near[0].id, name: near[0].tags.name || side.name, members: mine, others: [], minor: false };
    const [direct] = here.groups.filter((a) => group.some((s) => core(s).some((m) => has(a, m))));
    if (direct) return { kind: 'group', area: direct.id, name: direct.tags.name || side.name, members: [], others: [], minor: false };
    /** @type {Map<string, Member>} */ const members = new Map();
    for (const s of group) for (const m of core(s)) members.set(m.id, m);
    const claims = new Set(group.flatMap((s) => linksOf(s, sides, here)).filter((l) => l.kind !== 'stop' && l.kind !== 'sidewalk').map((l) => l.thing));
    const strangers = new Set(sides.filter((s) => !group.includes(s)).flatMap((s) => linksOf(s, sides, here)).map((l) => l.thing));
    for (const thing of claims) if (!strangers.has(thing)) members.set(thing.id, memberOf(thing, ''));
    return { kind: 'none', area: '', name: side.name, members: [...members.values()].sort((a, b) => ['stop', 'platform', ''].indexOf(a.role) - ['stop', 'platform', ''].indexOf(b.role)), others: [], minor: false };
  }

  /**
   * @typedef {'tag' | 'area' | 'ref' | 'whole' | 'route' | 'name' | 'near' | 'unclear' | 'shelter' | 'platform' | 'road' | 'relation'} How
   * @typedef {{ key: string, how: How | '', value: string, links: Link[] }} Entry
   * @typedef {{ found: Entry[], denied: Entry[], missing: Entry[], untagged: Entry[] }} Overview
   *   denied: tagged as not there; missing: nothing found (or not looked for, if the map is not loaded); untagged: only a tag could tell
   */

  /** Sums up what is known about one waiting place. @param {Side} side @param {Link[]} links @param {Equipment[]} equipment @param {boolean} inArea @param {boolean | null} sidewalk   By the tags of the road @returns {Overview} */
  function overviewOf(side, links, equipment, inArea, sidewalk) {
    /** @type {Overview} */ const result = { found: [], denied: [], missing: [], untagged: [] };
    const add = (/** @type {keyof Overview} */ where, /** @type {string} */ key, /** @type {How | ''} */ how = '', /** @type {Link[]} */ list = [], value = '') => { result[where].push({ key, how, value, links: list }); };
    /** @param {Link[]} list @returns {How} */
    const reason = (list) => (list.every((l) => l.certainty === 'unclear') ? 'unclear' : (list.find((l) => l.certainty === 'sure') ?? list.find((l) => l.certainty === 'guess') ?? list[0]).why);
    const of = (/** @type {LinkKind} */ kind) => links.filter((l) => l.kind === kind);

    if (of('stop').length) add('found', 'stop', reason(of('stop')), of('stop')); else add('missing', 'stop');
    if (side.shared.length || side.platforms.some((p) => p.points.length > 1)) add('found', 'waiting', 'platform');
    else if (of('sidewalk').length) add('found', 'waiting', 'near', of('sidewalk'));
    else if (sidewalk) add('found', 'waiting', 'road'); else add(sidewalk === false ? 'denied' : 'missing', 'waiting');
    for (const { key, value, links: own } of equipment) {
      if (key === 'departures_board' || key === 'passenger_information_display') continue;
      const separate = key === 'shelter' || key === 'bench' || key === 'bin', says = value.split(' / ').filter(Boolean), yes = says.filter((v) => v !== 'no' && v !== 'separate');
      const clear = own.filter((l) => l.certainty !== 'unclear');
      const inside = key !== 'shelter' && separate ? of('shelter').filter((l) => l.certainty !== 'unclear' && /^yes$/.test(l.thing.tags[key] || '')) : [];
      if (clear.length) add('found', key, reason(clear), clear);
      else if (yes.length) add('found', key, 'tag', [], yes.filter((v) => v !== 'yes').join(', '));
      else if (inside.length) add('found', key, 'shelter', inside);
      else if (says.includes('no')) add('denied', key);
      else if (own.length) add('found', key, 'unclear', own);
      else add(separate ? 'missing' : 'untagged', key);
    }
    const boards = equipment.filter((e) => e.key === 'departures_board' || e.key === 'passenger_information_display').flatMap((e) => e.value.split(' / ')).filter(Boolean), board = boards.filter((v) => v !== 'no');
    if (of('board').length) add('found', 'board', reason(of('board')), of('board'));
    else if (board.length) add('found', 'board', 'tag', [], board.filter((v) => v !== 'yes').join(', '));
    else add(boards.length ? 'denied' : 'untagged', 'board');
    for (const kind of /** @type {LinkKind[]} */ (['tickets', 'other'])) if (of(kind).length) add('found', kind, reason(of(kind)), of(kind));
    if (inArea) add('found', 'stop_area', 'relation'); else add('missing', 'stop_area');
    return result;
  }

  // --- Damage by the current edits -----------------------------------------------------------

  /**
   * @typedef {{ gaps: number, wrong: number, road: boolean, missing: boolean, stops: number, misplaced: number, far: number, tags: number, master: number, turns: null | { bans: number, blind: number }, near: number, more?: number }} Marked
   *   stops: halts of the route; far: those away from the way; turns, near (hints about stops): only known for the opened route
   * @typedef {{ key: 'net' | 'reach' | 'way' | 'direction' | 'stops' | 'far' | 'tags' | 'master' | 'turns' | 'near' | 'more', state: 'good' | 'bad' | 'warn' | 'open', count: number }} Mark   open = not checked
   */

  /**
   * One mark for each kind of check. An incomplete route only gets marks for what is certainly wrong.
   * @param {Marked} m @returns {Mark[]}
   */
  function marksFor({ gaps, wrong, road, missing, stops, misplaced, far, tags, master, turns, near, more = 0 }) {
    /** @type {Mark[]} */ const marks = [];
    const add = (/** @type {Mark['key']} */ key, /** @type {number} */ count, /** @type {'bad' | 'warn'} */ worst, known = true) => { marks.push({ key, count, state: count ? worst : known && !missing ? 'good' : 'open' }); };
    add('way', gaps, 'bad');
    add('direction', wrong, 'bad', road);
    // With gaps the driving order is not known, so the order of the stops is not either.
    add('stops', misplaced, 'bad', !gaps && stops > 0);
    if (far) add('far', far, 'bad');
    add('tags', tags, 'warn', !gaps);
    if (master) add('master', master, 'warn');
    if (turns) add('turns', turns.bans, 'bad', !turns.blind);
    if (near) add('near', near, 'warn');
    if (more) add('more', more, 'warn');
    return missing ? marks.filter((m) => m.count) : marks;
  }

  /** Marks for a route of the older scheme. @param {{ net: Net | null, missing: boolean, far: number, tags: number, master: number, near: number, more?: number }} m @returns {Mark[]} */
  function marksForNet({ net, missing, far, tags, master, near, more = 0 }) {
    /** @type {Mark[]} */ const marks = [];
    const add = (/** @type {Mark['key']} */ key, /** @type {number} */ count, /** @type {'bad' | 'warn'} */ worst, known = true) => { marks.push({ key, count, state: count ? worst : known ? 'good' : 'open' }); };
    if (net) {
      const apart = net.problems.filter((p) => p.kind === 'apart').length;
      add('net', apart, 'bad');
      // The end of a line may lie in a oneway street, so this is only a hint.
      add('reach', net.problems.length - apart, 'warn', net.directed);
    }
    if (far) add('far', far, 'bad');
    if (tags || !missing) add('tags', tags, 'warn');
    if (master) add('master', master, 'warn');
    if (near) add('near', near, 'warn');
    if (more) add('more', more, 'warn');
    return marks;
  }

  /**
   * What an edit broke: more errors than before, or a deleted way at the start or end (which leaves no gap).
   * @param {{ items: Item[], analysis: Analysis }} before @param {{ items: Item[], analysis: Analysis }} now @param {(way: string) => boolean} exists
   */
  function damageOf(before, now, exists) {
    const count = (/** @type {Analysis} */ a) => a.gaps.length + a.wrong.length;
    const nodes = new Set(now.items.flatMap((x) => x.way?.nodes ?? []));
    const lost = (/** @type {number} */ i, /** @type {'enter' | 'leave'} */ side) => {
      const item = before.items[i], pass = before.analysis.passes[i];
      return !!item?.way && !pass.unknown && !pass.ring && !exists(item.member.id) && !nodes.has(pass[side]);
    };
    return { errors: Math.max(0, count(now.analysis) - count(before.analysis)), start: lost(0, 'enter'), end: lost(before.items.length - 1, 'leave') };
  }

  if (typeof module !== 'undefined') {
    module.exports = { ...rules, suggest, moveTo, placeNew, withWays, withStops, withRoles, sortedHalts, suggestNet, marksForNet, overlap, counterScore, compareDrives, servesMode, platformSide, missingHalts, damageOf, facilityOf, insideOf, shortest, crossesRoad, sidesOf, linksOf, sidewalkAt, sidewalkOfRoad, equipmentOf, areaFinding, overviewOf, marksFor };
    return;
  }

  // ===========================================================================
  // Texts
  // ===========================================================================

  const plural = (/** @type {number} */ n, /** @type {string} */ one, /** @type {string} */ many) => `${n} ${n === 1 ? one : many}`;
  const TEXT = {
    de: {
      title: 'Linien', drag: 'Ziehen verschiebt das Fenster', collapse: 'Einklappen', expand: 'Ausklappen', back: 'Zur Übersicht',
      map: 'Linie auf der Karte ein- oder ausblenden', whole: 'Ganze Linie', wholeTip: 'Karte so verschieben, dass die ganze Linie zu sehen ist', select: 'In iD öffnen', selectTip: 'Relation in iD auswählen',
      atSelection: 'Am gewählten Objekt', changed: 'Von deiner Bearbeitung betroffen', others: 'Weitere im geladenen Bereich', none: 'Keine Linien im geladenen Bereich. Näher heranzoomen, oder eine Straße oder ein Gleis wählen.',
      okSoFar: 'geladener Teil ohne Fehler', gaps: (/** @type {number} */ n) => plural(n, 'Lücke', 'Lücken'), wrong: (/** @type {number} */ n) => `${n}× gegen Einbahn`,
      fresh: 'neu durch deine Bearbeitung', scheme: { new: 'neues Schema (v2)', old: 'altes Schema (v1)', unknown: 'Schema nicht angegeben' },
      schemeTip: { new: 'public_transport:version=2: eine Relation je Richtung und Variante', old: 'Alle Richtungen und Varianten in einer Relation. Geprüft wird das Netz der Wege, nicht ihre Reihenfolge.', unknown: 'public_transport:version fehlt. Geprüft wird wie beim neuen Schema: eine Fahrt je Relation.' },
      trial: 'experimentell', convertOff: 'Umwandeln in Version 2 ist experimentell und ausgeschaltet. Einschalten: Symbol der Erweiterung in der Chrome-Leiste anklicken.', convert: 'In Version 2 umwandeln …', convertTip: 'Öffnet ein großes Fenster mit einem Entwurf: eine Relation je Richtung. Geändert wird erst beim Übernehmen.',
      fGap: (/** @type {string} */ a, /** @type {string} */ b) => `Lücke im Fahrweg zwischen „${a}“ und „${b}“.`, fWrong: (/** @type {string} */ a) => `„${a}“ wird gegen die Einbahnrichtung befahren.`, fOrder: (/** @type {string} */ a) => `Haltestelle „${a}“ steht nicht in Fahrtreihenfolge.`, fFar: (/** @type {string} */ a) => `Haltestelle „${a}“ liegt weit weg vom Fahrweg.`,
      netWhy: 'Alle Richtungen stehen in einer Relation. Geprüft wird, ob die Wege zusammenhängen und in beide Richtungen erreichbar sind.', allWays: 'Alle Wege, Reihenfolge ohne Bedeutung',
      problem: { apart: (/** @type {number} */ n, /** @type {string} */ what) => `${plural(n, 'Weg hängt', 'Wege hängen')} nicht mit dem Rest der Linie zusammen (${what}).`, noWayIn: (/** @type {number} */ n, /** @type {string} */ what) => `Kein Hinweg über die Wege der Linie: ${plural(n, 'Weg', 'Wege')} (${what}).`, noWayOut: (/** @type {number} */ n, /** @type {string} */ what) => `Kein Weg zurück über die Wege der Linie: ${plural(n, 'Weg', 'Wege')} (${what}).` },
      problemWhy: 'Vielleicht fehlt die Gegenfahrbahn oder ein Stück der Schleife, oder der Weg gehört nicht zur Linie. Beginnt oder endet die Linie hier in einer Einbahnstraße, ist es richtig so.',
      missing: (/** @type {number} */ n, /** @type {number} */ all) => `Nicht vollständig geladen: ${n} von ${all} Mitgliedern fehlen`,
      missingWhy: 'iD lädt nur den Kartenausschnitt. Erst mit allen Mitgliedern lassen sich Lücken sicher erkennen und Wege verschieben.',
      load: 'Jetzt nachladen', loadShort: 'Nachladen', loadAll: (/** @type {number} */ n) => `Alle ${n} laden`, loadAllTip: (/** @type {number} */ n) => `${n} unvollständige Linien nachladen`, loadedPart: (/** @type {number} */ n, /** @type {number} */ all) => `${n} von ${all} geladen`, withErrors: (/** @type {number} */ n) => plural(n, 'Linie mit Fehlern', 'Linien mit Fehlern'), allFine: 'Keine Fehler gefunden', search: 'Nummer, Ziel oder Betreiber suchen', route: 'Linie',
      kinds: { bus: 'Bus', tram: 'Tram', subway: 'U-Bahn', train: 'Zug', monorail: 'Schwebebahn', funicular: 'Standseilbahn', ferry: 'Fähre' },
      modes: { bus: 'Bus', trolleybus: 'Oberleitungsbus', coach: 'Reisebus', minibus: 'Kleinbus', share_taxi: 'Sammeltaxi', tram: 'Straßenbahn', light_rail: 'Stadtbahn', subway: 'U-Bahn', train: 'Zug', monorail: 'Schwebebahn', funicular: 'Standseilbahn', ferry: 'Fähre' },
      schemeShort: { new: 'v2', old: 'v1', unknown: 'v?' }, stopHints: (/** @type {string} */ name, /** @type {number} */ n) => `${name}: ${plural(n, 'Hinweis', 'Hinweise')}`, unchecked: (/** @type {number} */ n) => `Nicht geprüft: ${plural(n, 'Punkt', 'Punkte')}`, batchAsk: (/** @type {number} */ n) => `${n} Linien auf einmal nachladen?`, batchWhy: 'Jede Linie ist eine eigene Anfrage an den OSM-Server. Das kann dauern und iD langsamer machen.', batchGo: 'Alle laden', batchStop: 'Anhalten',
      mark: { net: 'Zusammenhang', reach: 'Hin- und Rückweg', way: 'Fahrweg', direction: 'Richtung', stops: 'Haltestellenfolge', far: '', tags: 'Tags', master: '', turns: 'Abbiegen', near: '', more: '' },
      markBad: { net: (/** @type {number} */ n) => plural(n, 'Stück ohne Verbindung', 'Stücke ohne Verbindung'), reach: (/** @type {number} */ n) => plural(n, 'Stelle ohne Hin- oder Rückweg', 'Stellen ohne Hin- oder Rückweg'), way: (/** @type {number} */ n) => plural(n, 'Lücke im Fahrweg', 'Lücken im Fahrweg'), direction: (/** @type {number} */ n) => `${n}× gegen Einbahn`, stops: (/** @type {number} */ n) => plural(n, 'Haltestelle in falscher Reihenfolge', 'Haltestellen in falscher Reihenfolge'), far: (/** @type {number} */ n) => plural(n, 'Haltestelle abseits des Fahrwegs', 'Haltestellen abseits des Fahrwegs'), tags: (/** @type {number} */ n) => plural(n, 'Hinweis zu Tags', 'Hinweise zu Tags'), master: (/** @type {number} */ n) => plural(n, 'Hinweis zur Master-Relation', 'Hinweise zur Master-Relation'), turns: (/** @type {number} */ n) => plural(n, 'Abbiegeverbot missachtet', 'Abbiegeverbote missachtet'), near: (/** @type {number} */ n) => plural(n, 'Hinweis zu Haltestellen', 'Hinweise zu Haltestellen'), more: (/** @type {number} */ n) => plural(n, 'weiterer Hinweis', 'weitere Hinweise') },
      markTip: { net: 'Hängen alle Wege der Linie zusammen?', reach: 'Ist jeder Weg über die Wege der Linie erreichbar, und führt einer zurück?', way: 'Hängen die Wege in dieser Reihenfolge lückenlos zusammen?', direction: 'Fährt die Linie irgendwo gegen eine Einbahnstraße?', stops: 'Stehen die Haltestellen in Fahrtreihenfolge?', far: 'Liegen die Haltestellen nah am Fahrweg?', tags: 'Tags der Linie', master: 'Passt die Master-Relation zur Linie?', turns: 'Verstößt der Fahrweg gegen Abbiegeverbote?', near: 'Widersprüche, stop_area, route_ref', more: 'Straßen und Gleise, Rollen, Anfang und Ende, Angaben der Linie' },
      markOpen: (/** @type {boolean} */ rail) => (rail ? 'Auf Schienen und Wasser gibt es keine Einbahnstraßen. Steht am Gleis einer Stadtbahn eine Richtung, meldet das der Reiter „Prüfung“.' : 'Nicht oder nicht ganz geprüft. Der Reiter „Prüfung“ nennt den Grund.'), cancel: 'Abbrechen',
      batchRuns: (/** @type {number} */ done, /** @type {number} */ n) => `${done} von ${n} Linien nachgeladen …`, batchLeft: (/** @type {number} */ n) => `${n} Linien wurden nicht nachgeladen. Bitte später noch einmal versuchen.`, loading: 'wird geladen …', loadFailed: 'Nachladen fehlgeschlagen. Bitte noch einmal versuchen.',
      ways: 'Fahrweg', halts: 'Haltestellen', waysCount: (/** @type {number} */ n) => plural(n, 'Weg', 'Wege'), start: 'Anfang bis zur ersten Haltestelle', unnamed: 'ohne Namen', notLoaded: 'nicht geladen',
      gap: 'Lücke', apart: (/** @type {number} */ m) => `${m} m Abstand`, midway: 'Die Wege berühren sich nur mittendrin: Weg dort teilen.', pickAbove: (/** @type {number} */ n) => `↑ Block wählen (${n})`, pickBelow: (/** @type {number} */ n) => `↓ Block wählen (${n})`, here: 'Auswahl hier einfügen',
      against: 'gegen die Einbahnrichtung', oneway: 'Einbahnstraße', next: 'Nächster Fehler',
      picked: (/** @type {number} */ n) => `${plural(n, 'Weg', 'Wege')} gewählt: an die richtige Stelle ziehen`, best: 'An beste Stelle', bestNone: 'Keine bessere Stelle gefunden.', remove: 'Aus Linie nehmen', clear: 'Abwählen', show: 'Zeigen', apply: 'Übernehmen', applyAll: (/** @type {number} */ n) => `Alle ${n} übernehmen`,
      hint: 'Klick wählt (⇧ Bereich, ⌘/Strg einzeln), Ziehen verschiebt.', pole: 'Mast',
      suggestion: 'Vorschlag', sMove: (/** @type {number} */ n, /** @type {string} */ what, /** @type {string} */ where) => `${plural(n, 'Weg', 'Wege')} (${what}) umsetzen: ${where}`,
      sAdd: (/** @type {number} */ n, /** @type {string} */ what, /** @type {string} */ where) => `${plural(n, 'Weg fehlt', 'Wege fehlen')} (${what}): einfügen ${where}`,
      sReplace: (/** @type {number} */ n, /** @type {string} */ what, /** @type {number} */ out) => `Fahrweg ersetzen: ${plural(n, 'neuer Weg', 'neue Wege')} (${what}) statt ${out}`,
      sRemove: (/** @type {number} */ n, /** @type {string} */ what) => `${plural(n, 'Weg passt', 'Wege passen')} nirgends (${what}): aus der Linie nehmen`,
      behind: (/** @type {string} */ way) => `hinter „${way}“`, atStart: 'an den Anfang', near: (/** @type {string} */ halt) => `, nach Halt „${halt}“`,
      then: (/** @type {string} */ state) => `Danach: ${state}`, clean: 'alles in Ordnung', unique: 'eindeutig', check: 'bitte auf der Karte prüfen',
      noIdea: 'Kein automatischer Vorschlag. Weg in der Liste an seine Stelle ziehen, oder das fehlende Stück in iD wählen und einfügen.',
      noRole: (/** @type {number} */ n) => `${n}× Haltestelle ohne Rolle`, nRoles: (/** @type {string} */ ref) => `Linie ${ref}: Rollen der Haltestellen gesetzt`,
      roleless: (/** @type {number} */ n, /** @type {string} */ names) => `${plural(n, 'Haltestelle hat', 'Haltestellen haben')} keine Rolle und ${n === 1 ? 'steht' : 'stehen'} zwischen den Wegen (${names}). Rolle setzen und bei der Haltestelle einsortieren.`,
      stopsFirst: 'Haltestellen stehen zwischen den Wegen. Üblich ist: erst alle Haltestellen, dann die Wege.', sortHalts: (/** @type {number} */ n) => `${plural(n, 'Haltestelle steht', 'Haltestellen stehen')} nicht in Fahrtreihenfolge.`, haltsAfter: 'Die Reihenfolge der Haltestellen wird geprüft, sobald der Fahrweg keine Lücken mehr hat.',
      listed: (/** @type {number} */ n) => `in der Liste an Stelle ${n}`, far: 'weit weg vom Fahrweg', stop: 'Halteposition', platform: 'Steig',
      insert: (/** @type {string} */ name) => `Gewählten Weg „${name}“ in die Linie einfügen`, fits: 'passt: keine Fehler', left: (/** @type {string} */ state) => `danach: ${state}`,
      undo: 'Rückgängig', manual: 'Noch nicht hochgeladen.', saving: 'iD speichert gerade: Änderungen erst nach Abbrechen des Speicherns möglich.', modal: 'Bitte zuerst die offene Frage von iD beantworten.', stale: 'Die Linie hat sich inzwischen geändert. Bitte noch einmal.',
      beforeSave: (/** @type {number} */ n) => `Vor dem Hochladen prüfen: ${plural(n, 'Linie hat', 'Linien haben')} durch deine Bearbeitung neue Fehler.`,
      checks: 'Prüfung', compare: 'Gegenrichtung', hintChecks: 'Hinweise vor dem Übernehmen auf der Karte prüfen.', hintCompare: 'Klick zeigt den Abschnitt auf der Karte.',
      harmed: (/** @type {number} */ n) => `Durch deine Bearbeitung ${n === 1 ? 'ist eine Linie' : `sind ${n} Linien`} beschädigt:`, dismiss: 'Hinweis ausblenden', lostStart: 'Weg am Anfang gelöscht', lostEnd: 'Weg am Ende gelöscht',
      lostWhy: 'Am Anfang oder Ende wurde ein Weg gelöscht, die Linie ist jetzt kürzer. Ersatz in iD wählen und einfügen, oder rückgängig machen.',
      turnWays: 'Wege umdrehen', nWayRoles: (/** @type {string} */ ref) => `Linie ${ref}: Rollen der Wege geleert`, ruleTip: 'Regel im Wiki nachlesen', justInfo: 'Nur zur Kenntnis.', joinHalts: (/** @type {number} */ n) => `${plural(n, 'Halteposition oder Steig steht', 'Haltepositionen oder Steige stehen')} nicht bei ${n === 1 ? 'der' : 'ihrer'} Haltestelle.`,
      noFindings: 'Keine Hinweise.', notChecked: 'Nicht geprüft', please: 'bitte prüfen',
      banNo: (/** @type {string} */ from, /** @type {string} */ to, /** @type {string} */ turn) => `Verboten: von „${from}“ nach „${to}“ (${turn}).`, banOnly: (/** @type {string} */ from, /** @type {string} */ to, /** @type {string} */ turn) => `Vorgeschrieben ist nach „${from}“: ${turn}. Die Linie fährt nach „${to}“.`,
      turn: { left_turn: 'links abbiegen', right_turn: 'rechts abbiegen', straight_on: 'geradeaus', u_turn: 'wenden', entry: 'Einfahrt verboten', exit: 'Ausfahrt verboten' },
      banTimed: 'Gilt nur zeitweise oder unter einer Bedingung.', banWhy: 'Darf die Linie hier fahren, fehlt am Verbot vielleicht except=psv.', openBan: 'Verbot in iD öffnen',
      noFrom: 'Start (from) fehlt.', noTo: 'Ziel (to) fehlt.', noVersion: 'Aufbau nach neuem Schema, aber public_transport:version=2 fehlt.', setTag: (/** @type {string} */ tag) => `Setzen: ${tag}`,
      fromDiffers: (/** @type {string} */ v, /** @type {string} */ h) => `Start (from) ist „${v}“, die erste Haltestelle heißt „${h}“. Das kann Absicht sein.`, toDiffers: (/** @type {string} */ v, /** @type {string} */ h) => `Ziel (to) ist „${v}“, die letzte Haltestelle heißt „${h}“. Das kann Absicht sein.`,
      swapped: (/** @type {string} */ v, /** @type {string} */ h) => `Start und Ziel sind wohl vertauscht: eingetragen ist ${v}, gefahren wird ${h}.`,
      mTag: (/** @type {string} */ key, /** @type {string} */ own, /** @type {string} */ value, /** @type {string} */ name) => `${key} weicht ab: „${own}“ bei ${name}, „${value}“ im Master.`, mSet: 'Wert des Masters übernehmen', mNoRef: 'Der Master hat keine Liniennummer (ref).', mThis: 'dieser Linie',
      mVariant: (/** @type {string} */ name) => `Variante fehlt im Master: ${name}`, mSelf: (/** @type {string} */ name) => `Diese Linie fehlt im Master „${name}“.`, mAdd: 'In den Master aufnehmen', mOneWay: 'Der Master enthält nur diese eine Richtung.',
      mNone: (/** @type {number} */ n) => `Kein Master geladen, obwohl es ${plural(n, 'weitere Variante', 'weitere Varianten')} dieser Linie gibt.`, openMaster: 'Master in iD öffnen', openLine: 'Linie öffnen',
      hSide: 'Fahrtrichtung unklar.', offers: (/** @type {number} */ n) => `${plural(n, 'Vorschlag', 'Vorschläge')}: Haltestellen am Weg`, offersWhy: 'Kein Fehler. Sie liegen an der Strecke, stehen aber nicht in der Linie. Meist halten dort andere Linien.',
      offerAfter: (/** @type {string} */ name) => `käme nach „${name}“`, offerFirst: 'käme an den Anfang', offerPart: (/** @type {string} */ what) => `${what} zu einer Haltestelle der Linie`, offerBays: (/** @type {number} */ n) => `${n} Steige`, offerAdd: (/** @type {string} */ name) => `„${name}“ in die Linie aufnehmen`,
      uTurns: (/** @type {number} */ n, /** @type {number} */ all) => `Abbiegeverbote an ${n} von ${all} Übergängen: Die Karte ist dort nicht geladen.`, uHalts: 'Vorschläge für Haltestellen, wo die Karte nicht geladen ist.', uSide: 'Vorschläge für Haltestellen: Es ist nicht erkennbar, auf welcher Seite man einsteigt.', uGaps: 'Vorschläge für Haltestellen sowie erste und letzte Haltestelle: Der Fahrweg hat Lücken.',
      uMissing: 'Haltestellen, Aufbau und nicht geladene Wege: Die Linie ist nicht vollständig geladen.', uOrder: 'Erste und letzte Haltestelle: Die Haltestellen stehen nicht in Fahrtreihenfolge.', uNames: 'Erste oder letzte Haltestelle hat keinen Namen.', uOld: 'Reihenfolge, Abbiegeverbote und fehlende Haltestellen: Im alten Schema stehen alle Richtungen in einer Relation.', uDirected: 'Hin- und Rückweg: Die Wege ergeben kein Netz, das in beide Richtungen befahrbar ist. Vielleicht enthält die Relation nur eine Richtung.', cOld: 'Altes Schema: Beide Richtungen stehen in dieser einen Relation, es gibt nichts zu vergleichen.',
      uVariants: (/** @type {number} */ n) => `${plural(n, 'Variante', 'Varianten')} des Masters: nicht geladen.`, loadVariants: 'Varianten nachladen', loadMap: (/** @type {number} */ n) => `Umgebung nachladen (${plural(n, 'Kachel', 'Kacheln')})`, loadingMap: (/** @type {number} */ n) => `Umgebung wird geladen, noch ${n} …`, zoomIn: 'Bitte zuerst die Karte näher heranholen, sonst lädt iD nichts.', loadMapTip: 'Lädt die Karte entlang der Linie: Abbiegeverbote und Haltestellen daneben',
      cNone: 'Keine Gegenrichtung im geladenen Bereich gefunden.', cPartial: 'Verglichen wird erst, wenn beide Richtungen vollständig geladen sind.', cOther: 'Andere Variante', cShared: (/** @type {number} */ n) => `${n} % des Wegs gemeinsam`, cNormal: (/** @type {number} */ n) => `Übliche Abweichungen (${n})`, cClean: 'Keine auffälligen Abweichungen.', cSame: 'Beide Richtungen nutzen dieselben Wege.',
      cHere: 'Hin', cThere: 'Rück', cOnlyHere: 'Halte nur hin', cOnlyThere: 'Halte nur zurück', fork: { parallel: 'getrennte Fahrbahnen', end: 'Wendeschleife', oneway: 'Einbahnstraße', differs: 'anderer Weg' },
      nTags: (/** @type {string} */ ref) => `Linie ${ref}: Tags geändert`, nMaster: (/** @type {string} */ ref) => `Master ${ref}: Variante aufgenommen`, nNewHalt: (/** @type {string} */ ref) => `Linie ${ref}: Haltestelle ergänzt`,
      siteHint: 'Klick zeigt, was dazugehört. Ziehen ändert die Reihenfolge.', siteOther: 'Gewählte Haltestelle', siteMany: 'Das Objekt gehört zu mehreren Steigen.', bay: 'Steig', bayShared: 'an einer Fläche mit mehreren Steigen',
      gFound: 'Vorhanden', gDenied: 'Laut Steig nicht vorhanden', gMissing: 'Nicht gefunden', gUnchecked: 'Nicht geprüft', gUntagged: 'Nicht eingetragen',
      things: { stop: 'Halteposition', waiting: 'Wartefläche', shelter: 'Häuschen', bench: 'Bank', bin: 'Mülleimer', lit: 'Beleuchtung', tactile_paving: 'Leitstreifen', wheelchair: 'Rollstuhl', board: 'Abfahrtstafel', tickets: 'Fahrkartenautomat', other: 'Weiteres', stop_area: 'stop_area', sidewalk: 'Gehsteig' },
      how: { tag: 'am Steig eingetragen', area: 'gleiche stop_area', ref: 'gleiche Steigkennung (local_ref)', whole: 'gehört zur ganzen Haltestelle', route: 'steht in einer Linie beim Steig', name: 'in der Nähe, gleicher Name', near: 'in der Nähe', unclear: 'mehrere Steige möglich', shelter: 'am Häuschen eingetragen', platform: 'Steig als Linie oder Fläche', road: 'Gehsteig laut Straße', relation: 'Relation vorhanden' },
      legend: { sure: 'gleiche stop_area', guess: 'vermutet', unclear: 'mehrere Steige möglich' }, blind: 'Die Karte ist hier nicht vollständig geladen.', openStop: 'Steig in iD öffnen', openThing: 'In iD wählen', details: 'Einzelheiten',
      clashObject: (/** @type {string} */ key, /** @type {string} */ what) => `Am Steig steht ${key}=no, daneben ist aber erfasst: ${what}.`, clashTags: (/** @type {string} */ keys) => `Mast und Steig widersprechen sich: ${keys}.`, clashWhy: 'Eintrag am Steig ändern oder das Objekt prüfen.',
      aPart: (/** @type {string} */ what, /** @type {string} */ name) => `In der stop_area „${name}“ fehlt: ${what}.`, aMinor: 'Mast oder Steigfläche ist schon enthalten. Manche lassen das zweite Objekt absichtlich weg.', aAdd: 'In stop_area aufnehmen', aOpen: 'Relation öffnen',
      aSplit: (/** @type {number} */ n) => `Zu dieser Haltestelle gibt es ${n} stop_areas.`, aGroup: (/** @type {string} */ name) => `Keine stop_area, aber die stop_area_group „${name}“ enthält Steige oder Haltepositionen direkt. Vielleicht ist stop_area gemeint.`, aNone: 'Keine stop_area. Das ist kein Fehler; sie fasst Steige, Haltepositionen und Ausstattung zusammen.', aNew: (/** @type {string} */ what) => `Neu wäre: ${what}.`, aCreate: 'stop_area anlegen', aLater: 'stop_area anlegen geht erst, wenn die Karte im Umkreis von 100 m geladen ist. Dazu die Karte etwas verschieben oder kleiner zoomen.', aSearching: 'Vorhandene stop_area wird gesucht …', aExists: 'Es gibt schon eine stop_area. Sie ist jetzt geladen.', aChanged: 'Es wurden weitere Objekte geladen. Bitte die neue Liste prüfen.', aNoSearch: 'Ob es schon eine stop_area gibt, ließ sich nicht prüfen. Nichts geändert.',
      aNoneList: (/** @type {number} */ n) => `${plural(n, 'Haltestelle', 'Haltestellen')} ohne stop_area. Kein Fehler, nur ein Angebot:`,
      rUntagged: (/** @type {string} */ refs, /** @type {string} */ value) => `route_ref=${value} am Steig nennt nicht: ${refs}. Laut Relation ${/, /.test(refs) ? 'halten diese Linien' : 'hält diese Linie'} hier.`, rUnknown: (/** @type {string} */ refs) => `route_ref am Steig nennt ${refs}, dafür ist keine Relation mit diesem Steig geladen. Die Linie kann trotzdem hier halten.`,
      uStops: (/** @type {number} */ n, /** @type {number} */ all) => `Ausstattung und stop_area an ${n} von ${all} Haltestellen: Die Karte ist dort nicht geladen.`, uSites: (/** @type {number} */ n) => `Ausstattung und stop_area an ${plural(n, 'Haltestelle', 'Haltestellen')}: Der Steig ist nicht eindeutig oder nicht geladen.`,
      nArea: (/** @type {string} */ name) => `stop_area ${name}: ergänzt`, nNewArea: (/** @type {string} */ name) => `stop_area ${name} angelegt`, nStopTags: (/** @type {string} */ name) => `Haltestelle ${name}: Tags geändert`,
      nMoved: (/** @type {string} */ ref, /** @type {number} */ n) => `Linie ${ref}: ${plural(n, 'Weg', 'Wege')} verschoben`, notApplied: 'Die Umwandlung ist nicht so angekommen wie entworfen und wurde zurückgenommen.', nSplit: 'Wege für die Linie geteilt', nWays: (/** @type {string} */ ref) => `Linie ${ref}: Fahrweg ergänzt`, nRemoved: (/** @type {string} */ ref) => `Linie ${ref}: Weg entfernt`, nHalts: (/** @type {string} */ ref) => `Linie ${ref}: Haltestellen geordnet`,
    },
    en: {
      title: 'Transit routes', drag: 'Drag to move the window', collapse: 'Collapse', expand: 'Expand', back: 'Back to the list',
      map: 'Show or hide the route on the map', whole: 'Whole route', wholeTip: 'Move the map to show the whole route', select: 'Open in iD', selectTip: 'Select the relation in iD',
      atSelection: 'At the selected feature', changed: 'Affected by your edits', others: 'Others in the loaded area', none: 'No routes in the loaded area. Zoom in, or select a road or track.',
      okSoFar: 'no errors in the loaded part', gaps: (/** @type {number} */ n) => plural(n, 'gap', 'gaps'), wrong: (/** @type {number} */ n) => `${n}× against oneway`,
      fresh: 'new, caused by your edits', scheme: { new: 'new scheme (v2)', old: 'old scheme (v1)', unknown: 'scheme not given' },
      schemeTip: { new: 'public_transport:version=2: one relation for each direction and variant', old: 'All directions and variants in one relation. The network of ways is checked, not their order.', unknown: 'public_transport:version is missing. Checked like the new scheme: one drive for each relation.' },
      trial: 'experimental', convertOff: 'Converting to version 2 is experimental and switched off. To switch it on, click the icon of the extension in the Chrome toolbar.', convert: 'Convert to version 2 …', convertTip: 'Opens a large window with a draft: one relation for each direction. Nothing changes until you apply it.',
      fGap: (/** @type {string} */ a, /** @type {string} */ b) => `Gap in the ways between “${a}” and “${b}”.`, fWrong: (/** @type {string} */ a) => `“${a}” is driven against the oneway.`, fOrder: (/** @type {string} */ a) => `Stop “${a}” is out of order.`, fFar: (/** @type {string} */ a) => `Stop “${a}” is far away from the ways.`,
      netWhy: 'All directions are in one relation. Checked is whether the ways hang together and can be reached both ways.', allWays: 'All ways, in no particular order',
      problem: { apart: (/** @type {number} */ n, /** @type {string} */ what) => `${plural(n, 'way is', 'ways are')} not connected to the rest of the route (${what}).`, noWayIn: (/** @type {number} */ n, /** @type {string} */ what) => `No way in along the ways of the route: ${plural(n, 'way', 'ways')} (${what}).`, noWayOut: (/** @type {number} */ n, /** @type {string} */ what) => `No way back along the ways of the route: ${plural(n, 'way', 'ways')} (${what}).` },
      problemWhy: 'The opposite carriageway or part of a loop may be missing, or the way is not part of the route. If the line starts or ends here in a oneway street, it is right as it is.',
      missing: (/** @type {number} */ n, /** @type {number} */ all) => `Not fully loaded: ${n} of ${all} members are missing`,
      missingWhy: 'iD only loads the visible area. Gaps can be found reliably, and ways moved, once all members are there.',
      load: 'Load now', loadShort: 'Load', loadAll: (/** @type {number} */ n) => `Load all ${n}`, loadAllTip: (/** @type {number} */ n) => `Load ${n} incomplete routes`, loadedPart: (/** @type {number} */ n, /** @type {number} */ all) => `${n} of ${all} loaded`, withErrors: (/** @type {number} */ n) => plural(n, 'route with errors', 'routes with errors'), allFine: 'No errors found', search: 'Search number, destination or operator', route: 'Route',
      kinds: { bus: 'Bus', tram: 'Tram', subway: 'Subway', train: 'Train', monorail: 'Monorail', funicular: 'Funicular', ferry: 'Ferry' },
      modes: { bus: 'Bus', trolleybus: 'Trolleybus', coach: 'Coach', minibus: 'Minibus', share_taxi: 'Share taxi', tram: 'Tram', light_rail: 'Light rail', subway: 'Subway', train: 'Train', monorail: 'Monorail', funicular: 'Funicular', ferry: 'Ferry' },
      schemeShort: { new: 'v2', old: 'v1', unknown: 'v?' }, stopHints: (/** @type {string} */ name, /** @type {number} */ n) => `${name}: ${plural(n, 'hint', 'hints')}`, unchecked: (/** @type {number} */ n) => `Not checked: ${plural(n, 'point', 'points')}`, batchAsk: (/** @type {number} */ n) => `Load ${n} routes at once?`, batchWhy: 'Each route is a request of its own to the OSM server. This may take a while and slow iD down.', batchGo: 'Load all', batchStop: 'Stop',
      mark: { net: 'Connected', reach: 'Ways in and out', way: 'Ways', direction: 'Direction', stops: 'Stop order', far: '', tags: 'Tags', master: '', turns: 'Turns', near: '', more: '' },
      markBad: { net: (/** @type {number} */ n) => plural(n, 'piece not connected', 'pieces not connected'), reach: (/** @type {number} */ n) => plural(n, 'place without a way in or out', 'places without a way in or out'), way: (/** @type {number} */ n) => plural(n, 'gap in the ways', 'gaps in the ways'), direction: (/** @type {number} */ n) => `${n}× against oneway`, stops: (/** @type {number} */ n) => plural(n, 'stop out of order', 'stops out of order'), far: (/** @type {number} */ n) => plural(n, 'stop away from the route', 'stops away from the route'), tags: (/** @type {number} */ n) => plural(n, 'hint on tags', 'hints on tags'), master: (/** @type {number} */ n) => plural(n, 'hint on the route_master', 'hints on the route_master'), turns: (/** @type {number} */ n) => plural(n, 'turn restriction broken', 'turn restrictions broken'), near: (/** @type {number} */ n) => plural(n, 'hint on stops', 'hints on stops'), more: (/** @type {number} */ n) => plural(n, 'more hint', 'more hints') },
      markTip: { net: 'Do all ways of the route hang together?', reach: 'Can each way be reached and left again along the ways of the route?', way: 'Do the ways connect in this order, without gaps?', direction: 'Does the route run against a oneway street?', stops: 'Are the stops in driving order?', far: 'Are the stops close to the route?', tags: 'Tags of the route', master: 'Does the route_master fit the route?', turns: 'Does the route break a turn restriction?', near: 'Contradictions, stop_area, route_ref', more: 'Roads and tracks, roles, start and end, tags of the route' },
      markOpen: (/** @type {boolean} */ rail) => (rail ? 'There are no oneway streets on rails and water. If a track of a city railway has a direction, the tab “Checks” tells.' : 'Not checked, or not completely. The tab “Checks” says why.'), cancel: 'Cancel',
      batchRuns: (/** @type {number} */ done, /** @type {number} */ n) => `${done} of ${n} routes loaded …`, batchLeft: (/** @type {number} */ n) => `${n} routes were not loaded. Please try again later.`, loading: 'loading …', loadFailed: 'Loading failed. Please try again.',
      ways: 'Ways', halts: 'Stops', waysCount: (/** @type {number} */ n) => plural(n, 'way', 'ways'), start: 'Start to the first stop', unnamed: 'unnamed', notLoaded: 'not loaded',
      gap: 'Gap', apart: (/** @type {number} */ m) => `${m} m apart`, midway: 'The ways only touch midway: split the way there.', pickAbove: (/** @type {number} */ n) => `↑ Select block (${n})`, pickBelow: (/** @type {number} */ n) => `↓ Select block (${n})`, here: 'Insert selection here',
      against: 'against the oneway direction', oneway: 'oneway', next: 'Next error',
      picked: (/** @type {number} */ n) => `${plural(n, 'way', 'ways')} selected: drag to the right place`, best: 'To the best place', bestNone: 'No better place found.', remove: 'Remove from route', clear: 'Deselect', show: 'Show', apply: 'Apply', applyAll: (/** @type {number} */ n) => `Apply all ${n}`,
      hint: 'Click selects (⇧ range, ⌘/Ctrl single), dragging moves.', pole: 'pole',
      suggestion: 'Suggestion', sMove: (/** @type {number} */ n, /** @type {string} */ what, /** @type {string} */ where) => `Move ${plural(n, 'way', 'ways')} (${what}) ${where}`,
      sAdd: (/** @type {number} */ n, /** @type {string} */ what, /** @type {string} */ where) => `${plural(n, 'way is', 'ways are')} missing (${what}): insert ${where}`,
      sReplace: (/** @type {number} */ n, /** @type {string} */ what, /** @type {number} */ out) => `Replace the path: ${plural(n, 'new way', 'new ways')} (${what}) instead of ${out}`,
      sRemove: (/** @type {number} */ n, /** @type {string} */ what) => `${plural(n, 'way fits', 'ways fit')} nowhere (${what}): remove from the route`,
      behind: (/** @type {string} */ way) => `behind “${way}”`, atStart: 'to the start', near: (/** @type {string} */ halt) => `, after stop “${halt}”`,
      then: (/** @type {string} */ state) => `Afterwards: ${state}`, clean: 'all in order', unique: 'unambiguous', check: 'please check on the map',
      noIdea: 'No automatic suggestion. Drag the way to its place in the list, or select the missing piece in iD and insert it.',
      noRole: (/** @type {number} */ n) => `${n}× stop without role`, nRoles: (/** @type {string} */ ref) => `Route ${ref}: added roles of stops`,
      roleless: (/** @type {number} */ n, /** @type {string} */ names) => `${plural(n, 'stop has', 'stops have')} no role and ${n === 1 ? 'is' : 'are'} listed among the ways (${names}). Set the role and move to the stop it belongs to.`,
      stopsFirst: 'Stops are listed between the ways. Usual order: all stops first, then the ways.', sortHalts: (/** @type {number} */ n) => `${plural(n, 'stop is', 'stops are')} not in driving order.`, haltsAfter: 'The order of the stops is checked once the ways have no gaps.',
      listed: (/** @type {number} */ n) => `number ${n} in the list`, far: 'far away from the route', stop: 'stop position', platform: 'platform',
      insert: (/** @type {string} */ name) => `Insert the selected way “${name}” into the route`, fits: 'fits: no errors', left: (/** @type {string} */ state) => `then: ${state}`,
      undo: 'Undo', manual: 'Not uploaded yet.', saving: 'iD is saving: cancel saving first to make changes.', modal: 'Please answer iD’s open question first.', stale: 'The route has changed in the meantime. Please try again.',
      beforeSave: (/** @type {number} */ n) => `Check before uploading: ${plural(n, 'route has', 'routes have')} new errors caused by your edits.`,
      checks: 'Checks', compare: 'Other direction', hintChecks: 'Check on the map before applying.', hintCompare: 'Click shows the section on the map.',
      harmed: (/** @type {number} */ n) => `Your edits have broken ${plural(n, 'route', 'routes')}:`, dismiss: 'Hide this notice', lostStart: 'way at the start deleted', lostEnd: 'way at the end deleted',
      lostWhy: 'A way at the start or end was deleted, so the route is shorter now. Select a replacement in iD and insert it, or undo.',
      turnWays: 'Turn the ways around', nWayRoles: (/** @type {string} */ ref) => `Route ${ref}: roles of the ways cleared`, ruleTip: 'Read about this rule in the wiki', justInfo: 'For information only.', joinHalts: (/** @type {number} */ n) => `${plural(n, 'stop position or platform is', 'stop positions or platforms are')} not listed with ${n === 1 ? 'its' : 'their'} stop.`,
      noFindings: 'Nothing found.', notChecked: 'Not checked', please: 'please check',
      banNo: (/** @type {string} */ from, /** @type {string} */ to, /** @type {string} */ turn) => `Forbidden: from “${from}” to “${to}” (${turn}).`, banOnly: (/** @type {string} */ from, /** @type {string} */ to, /** @type {string} */ turn) => `Mandatory after “${from}”: ${turn}. The route goes to “${to}”.`,
      turn: { left_turn: 'left turn', right_turn: 'right turn', straight_on: 'straight on', u_turn: 'U-turn', entry: 'no entry', exit: 'no exit' },
      banTimed: 'Applies only at times or under a condition.', banWhy: 'If the route may go here, the restriction perhaps lacks except=psv.', openBan: 'Open restriction in iD',
      noFrom: 'Start (from) is missing.', noTo: 'Destination (to) is missing.', noVersion: 'Built after the new scheme, but public_transport:version=2 is missing.', setTag: (/** @type {string} */ tag) => `Set ${tag}`,
      fromDiffers: (/** @type {string} */ v, /** @type {string} */ h) => `Start (from) is “${v}”, the first stop is called “${h}”. This may be intended.`, toDiffers: (/** @type {string} */ v, /** @type {string} */ h) => `Destination (to) is “${v}”, the last stop is called “${h}”. This may be intended.`,
      swapped: (/** @type {string} */ v, /** @type {string} */ h) => `Start and destination are probably swapped: tagged ${v}, driven ${h}.`,
      mTag: (/** @type {string} */ key, /** @type {string} */ own, /** @type {string} */ value, /** @type {string} */ name) => `${key} differs: “${own}” on ${name}, “${value}” on the master.`, mSet: 'Use the master’s value', mNoRef: 'The master has no route number (ref).', mThis: 'this route',
      mVariant: (/** @type {string} */ name) => `Variant missing from the master: ${name}`, mSelf: (/** @type {string} */ name) => `This route is missing from the master “${name}”.`, mAdd: 'Add to the master', mOneWay: 'The master only has this one direction.',
      mNone: (/** @type {number} */ n) => `No master loaded, although there ${n === 1 ? 'is 1 more variant' : `are ${n} more variants`} of this route.`, openMaster: 'Open master in iD', openLine: 'Open route',
      hSide: 'Direction unclear.', offers: (/** @type {number} */ n) => `${plural(n, 'suggestion', 'suggestions')}: stops along the way`, offersWhy: 'Not an error. They are along the way but not in the route. Usually other routes call there.',
      offerAfter: (/** @type {string} */ name) => `would come after “${name}”`, offerFirst: 'would come first', offerPart: (/** @type {string} */ what) => `${what} for a stop of the route`, offerBays: (/** @type {number} */ n) => `${n} bays`, offerAdd: (/** @type {string} */ name) => `Add “${name}” to the route`,
      uTurns: (/** @type {number} */ n, /** @type {number} */ all) => `Turn restrictions at ${n} of ${all} transitions: the map is not loaded there.`, uHalts: 'Suggestions for stops where the map is not loaded.', uSide: 'Suggestions for stops: it cannot be told on which side one gets on.', uGaps: 'Missing stops, first and last stop: the ways have gaps.',
      uMissing: 'Stops, structure and ways not loaded: the route is incomplete.', uOrder: 'First and last stop: the stops are not in driving order.', uNames: 'The first or last stop has no name.', uOld: 'Order, turn restrictions and missing stops: in the old scheme all directions are in one relation.', uDirected: 'Ways in and out: the ways do not form a network that can be driven both ways. The relation may hold a single direction.', cOld: 'Old scheme: both directions are in this one relation, there is nothing to compare.',
      uVariants: (/** @type {number} */ n) => `${plural(n, 'variant', 'variants')} of the master: not loaded.`, loadVariants: 'Load variants', loadMap: (/** @type {number} */ n) => `Load surroundings (${plural(n, 'tile', 'tiles')})`, loadingMap: (/** @type {number} */ n) => `Loading surroundings, ${n} left …`, zoomIn: 'Please zoom in first, iD does not load anything at this zoom.', loadMapTip: 'Loads the map along the route: turn restrictions and stops beside it',
      cNone: 'No opposite direction found in the loaded area.', cPartial: 'The comparison needs both directions fully loaded.', cOther: 'Other variant', cShared: (/** @type {number} */ n) => `${n}% of the way shared`, cNormal: (/** @type {number} */ n) => `Usual differences (${n})`, cClean: 'No striking differences.', cSame: 'Both directions use the same ways.',
      cHere: 'There', cThere: 'Back', cOnlyHere: 'Stops only there', cOnlyThere: 'Stops only on the way back', fork: { parallel: 'separate carriageways', end: 'turning loop', oneway: 'oneway street', differs: 'different way' },
      nTags: (/** @type {string} */ ref) => `Route ${ref}: changed tags`, nMaster: (/** @type {string} */ ref) => `Master ${ref}: added variant`, nNewHalt: (/** @type {string} */ ref) => `Route ${ref}: added stop`,
      siteHint: 'Click shows what belongs to it. Dragging changes the order.', siteOther: 'Selected stop', siteMany: 'This feature belongs to several platforms.', bay: 'Bay', bayShared: 'on a platform with several bays',
      gFound: 'Present', gDenied: 'Not there, says the platform', gMissing: 'Not found', gUnchecked: 'Not checked', gUntagged: 'Not tagged',
      things: { stop: 'stop position', waiting: 'waiting area', shelter: 'shelter', bench: 'bench', bin: 'waste basket', lit: 'lighting', tactile_paving: 'tactile paving', wheelchair: 'wheelchair', board: 'departures board', tickets: 'ticket machine', other: 'other', stop_area: 'stop_area', sidewalk: 'sidewalk' },
      how: { tag: 'tagged at the platform', area: 'same stop_area', ref: 'same sign (local_ref)', whole: 'belongs to the stop as a whole', route: 'listed with the platform in a route', name: 'nearby, same name', near: 'nearby', unclear: 'several platforms possible', shelter: 'tagged at the shelter', platform: 'platform mapped as line or area', road: 'sidewalk tagged at the road', relation: 'relation exists' },
      legend: { sure: 'same stop_area', guess: 'assumed', unclear: 'several platforms possible' }, blind: 'The map is not fully loaded here.', openStop: 'Open platform in iD', openThing: 'Select in iD', details: 'Details',
      clashObject: (/** @type {string} */ key, /** @type {string} */ what) => `The platform says ${key}=no, but next to it is mapped: ${what}.`, clashTags: (/** @type {string} */ keys) => `Pole and platform contradict each other: ${keys}.`, clashWhy: 'Change the tag at the platform or check the feature.',
      aPart: (/** @type {string} */ what, /** @type {string} */ name) => `Missing in the stop_area “${name}”: ${what}.`, aMinor: 'The pole or the platform is already in it. Some mappers leave out the second feature on purpose.', aAdd: 'Add to the stop_area', aOpen: 'Open relation',
      aSplit: (/** @type {number} */ n) => `There are ${n} stop_areas for this stop.`, aGroup: (/** @type {string} */ name) => `No stop_area, but the stop_area_group “${name}” has platforms or stop positions as direct members. Perhaps stop_area is meant.`, aNone: 'No stop_area. That is no error; it groups platforms, stop positions and equipment.', aNew: (/** @type {string} */ what) => `It would contain: ${what}.`, aCreate: 'Create stop_area', aLater: 'A stop_area can be created once the map is loaded within 100 m. Move the map a little or zoom out.', aSearching: 'Looking for an existing stop_area …', aExists: 'There already is a stop_area. It is loaded now.', aChanged: 'More features have been loaded. Please check the new list.', aNoSearch: 'Could not check whether there already is a stop_area. Nothing changed.',
      aNoneList: (/** @type {number} */ n) => `${plural(n, 'stop', 'stops')} without a stop_area. No error, just an offer:`,
      rUntagged: (/** @type {string} */ refs, /** @type {string} */ value) => `route_ref=${value} at the platform does not list: ${refs}. By relation ${/, /.test(refs) ? 'these routes stop' : 'this route stops'} here.`, rUnknown: (/** @type {string} */ refs) => `route_ref at the platform lists ${refs}, but no relation with this platform is loaded for it. The route may still stop here.`,
      uStops: (/** @type {number} */ n, /** @type {number} */ all) => `Equipment and stop_area at ${n} of ${all} stops: the map is not loaded there.`, uSites: (/** @type {number} */ n) => `Equipment and stop_area at ${plural(n, 'stop', 'stops')}: the platform is ambiguous or not loaded.`,
      nArea: (/** @type {string} */ name) => `stop_area ${name}: added members`, nNewArea: (/** @type {string} */ name) => `Created stop_area ${name}`, nStopTags: (/** @type {string} */ name) => `Stop ${name}: changed tags`,
      nMoved: (/** @type {string} */ ref, /** @type {number} */ n) => `Route ${ref}: moved ${plural(n, 'way', 'ways')}`, notApplied: 'The conversion did not arrive as drafted and was undone.', nSplit: 'Ways split for the route', nWays: (/** @type {string} */ ref) => `Route ${ref}: added ways`, nRemoved: (/** @type {string} */ ref) => `Route ${ref}: removed way`, nHalts: (/** @type {string} */ ref) => `Route ${ref}: sorted stops`,
    },
  };

  // ===========================================================================
  // 2. Access to iD
  // ===========================================================================
  // openstreetmap.org keeps iD's context in a local variable. This script runs before iD
  // is loaded, so it can watch window.iD being set and note the context when it is created.
  // Everything else about iD stays as it is.

  /** iD's context (not typed: it belongs to iD). @type {any} */ let context = null;
  /** @type {any} */ let iD;
  try {
    Object.defineProperty(window, 'iD', {
      configurable: true, enumerable: true,
      get: () => iD,
      set: (value) => {
        iD = value;
        const create = value?.coreContext;
        if (typeof create !== 'function') return;
        iD = Object.create(value, {
          coreContext: {
            configurable: true, enumerable: true,
            value: (/** @type {any[]} */ ...args) => {
              const made = create(...args);
              context ??= made;
              return made;
            },
          },
        });
      },
    });
  } catch { return; /* another script has locked window.iD */ }

  let settings = { enabled: true, line: true, halts: true, links: true, watch: true, convert: false, lang: /** @type {'de' | 'en'} */ ('de') };
  let started = false;
  const text = () => TEXT[settings.lang];

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.__obr !== 'settings') return;
    const s = msg.settings ?? {};
    settings = { enabled: s.enabled !== false, line: s.line !== false, halts: s.halts !== false, links: s.links !== false, watch: s.watch !== false, convert: s.convert === true, lang: s.lang === 'en' ? 'en' : 'de' };
    if (started) refresh();
  });

  // iD is ready once its map exists.
  const waitForMap = setInterval(() => {
    if (context?.graph && document.querySelector('.main-map .layer-osm')) { clearInterval(waitForMap); start(); }
  }, 500);

  /**
   * @typedef {{ relation: Relation, items: Item[], road: Road, old: boolean, analysis: Analysis, missing: number, roleless: Set<Member> }} Route
   */

  /** @param {any} graph @param {Relation} relation @returns {Route} */
  function readRoute(graph, relation) {
    // An unchanged relation is the same object before and after the edits, its ways may not be.
    const cache = graph === context.history().base() ? cacheBefore : cacheNow;
    const road = roadOf(relation.tags);
    // Stops and platforms without a role would otherwise look like ways the bus drives on.
    const roleless = new Set(relation.members.filter((m) => { const e = m.role ? null : graph.hasEntity(m.id); return e && roleFor(e.tags); }));
    const items = relation.members.filter((m) => isRouteWay(m) && !roleless.has(m)).map((member, key) => ({ key, member, way: /** @type {Way | null} */ (graph.hasEntity(member.id) ?? null) }));
    const missing = relation.members.filter((m) => m.type !== 'relation' && !graph.hasEntity(m.id)).length;
    const known = cache.get(relation);
    if (known && known.missing === missing && known.roleless.size === roleless.size && known.items.length === items.length && known.items.every((x, i) => x.way === items[i].way)) return known;
    const old = isOldScheme(relation.tags, relation.members);
    const route = { relation, items, road, old, analysis: old ? analyseNet(items, road) : orient(items, analyse(items, road), road, relation.members, (id) => pointsIn(graph, id), items[0]?.way ? pointsIn(graph, items[0].member.id) : []), missing, roleless };
    cache.set(relation, route);
    return route;
  }
  /** Place of a node or way in the data before or after the edits. @param {any} graph @param {string} id @returns {Point[]} */
  const pointsIn = (graph, id) => { const e = graph.hasEntity(id); return e?.loc ? [e.loc] : (e?.nodes ?? []).map((/** @type {string} */ n) => graph.hasEntity(n)?.loc).filter(Boolean); };
  /** @type {WeakMap<Relation, Route>} */ const cacheNow = new WeakMap();
  /** @type {WeakMap<Relation, Route>} */ const cacheBefore = new WeakMap();

  const errorsOf = (/** @type {Analysis} */ a) => a.gaps.length + a.wrong.length + (a.net?.problems.length ?? 0);

  /** What this editing session has broken in the route; null = nothing. @param {Route} route */
  function damage(route) {
    const base = context.history().base(), graph = context.graph();
    const before = base === graph ? null : base.hasEntity(route.relation.id);
    if (!before) return null;
    const was = readRoute(base, before);
    if (was.old !== route.old || (was.items.length === route.items.length && was.items.every((x, k) => x.way === route.items[k].way))) return null;
    if (route.old) {
      const errors = was.analysis.net && route.analysis.net ? errorsOf(route.analysis) - errorsOf(was.analysis) : 0;
      return errors > 0 ? { errors, start: false, end: false } : null;
    }
    const found = damageOf(was, route, (id) => !!graph.hasEntity(id));
    return found.errors || found.start || found.end ? found : null;
  }
  const isWorse = (/** @type {Route} */ route) => !!damage(route);

  /** Routes at the given entities. @param {Iterable<string>} ids @returns {Relation[]} */
  function around(ids) {
    const graph = context.graph(), found = [];
    for (const id of ids) {
      const e = graph.hasEntity(id);
      if (!e) continue;
      found.push(e, ...graph.parentRelations(e));
      if (e.type === 'node') for (const way of graph.parentWays(e)) found.push(...graph.parentRelations(way));
    }
    return found.filter((e) => e.type === 'relation');
  }
  const touched = () => around(Object.keys(context.history().difference().changes()).filter((id) => id[0] !== 'n'));

  /** Goes up whenever iD has loaded something; its graph stays the same object then. */
  let loads = 0;
  /** @type {{ graph: any, loads: number, list: Relation[] }} */ let loadedRelations = { graph: null, loads: -1, list: [] };
  /** All loaded relations. */
  function allRelations() {
    const graph = context.graph();
    if (loadedRelations.graph !== graph || loadedRelations.loads !== loads) {
      /** @type {Relation[]} */ const list = [];
      // The graph's list of entities inherits from the one that was loaded.
      for (const id in graph.entities) if (id[0] === 'r') { const e = graph.hasEntity(id); if (e) list.push(e); }
      loadedRelations = { graph, loads, list };
    }
    return loadedRelations.list;
  }

  /** Relations to list: at the selection, touched by the edits, all others loaded. @returns {Array<{ key: 'here' | 'changed' | 'others', title: string, routes: Route[] }>} */
  function listRoutes() {
    const graph = context.graph(), t = text();
    /** @type {Set<string>} */ const used = new Set();
    /** @param {Iterable<any>} relations */
    const collect = (relations) => {
      /** @type {Route[]} */ const list = [];
      for (const r of relations) {
        if (!r || used.has(r.id) || !isRoute(r.tags)) continue;
        used.add(r.id);
        list.push(readRoute(graph, r));
      }
      return list.sort((a, b) => Number(isWorse(b)) - Number(isWorse(a)) || errorsOf(b.analysis) - errorsOf(a.analysis)
        || (a.relation.tags.ref || '').localeCompare(b.relation.tags.ref || '', undefined, { numeric: true }) || (a.relation.tags.name || '').localeCompare(b.relation.tags.name || ''));
    };
    /** @type {Array<{ key: 'here' | 'changed' | 'others', title: string, routes: Route[] }>} */ const groups = [{ key: 'here', title: t.atSelection, routes: collect(around(context.selectedIDs())) },
      { key: 'changed', title: t.changed, routes: collect(touched()) }];
    groups.push({ key: 'others', title: t.others, routes: collect(allRelations()) });
    return groups.filter((g) => g.routes.length);
  }

  /** @type {Set<string>} */ const loading = new Set();
  /** @type {Set<string>} */ const failed = new Set();

  /** Has iD load all members of a relation (one request); unsaved edits stay untouched. @param {string} id @returns {Promise<void>} */
  function loadRoute(id) {
    if (loading.has(id)) return Promise.resolve();
    loading.add(id);
    failed.delete(id);
    render();
    return new Promise((resolve) => {
      const done = (/** @type {boolean} */ good) => {
        if (!loading.delete(id)) return;
        clearTimeout(timer);
        if (!good) failed.add(id);
        refresh();
        resolve();
      };
      const timer = setTimeout(() => done(false), 30000);
      // iD answers twice: with the relation's members, and with the relations it is part of.
      context.loadEntity(id, (/** @type {any} */ error, /** @type {any} */ result) => {
        if (error) done(false);
        else if (result?.data?.some((/** @type {any} */ e) => e.id === id)) done(true);
      });
    });
  }

  /** More routes than this in one go need a confirmation. */
  const MANY = 20;
  /** Several routes being loaded, or waiting for the confirmation. @type {null | { ids: string[], done: number, state: 'ask' | 'run' | 'stop' }} */
  let batch = null;
  /** What became of the last batch, if not all went well. */
  let batchNote = '';

  /** @param {string[]} ids */
  function loadRoutes(ids) {
    if (batch && batch.state !== 'ask') {
      const { ids: queue } = batch;
      if (ids.length <= MANY) queue.push(...ids.filter((id) => !queue.includes(id)));
      return;
    }
    batch = { ids, done: 0, state: 'ask' };
    batchNote = '';
    if (ids.length > MANY) render(); else runBatch();
  }

  /** One after the other, to spare the server; gives up when it fails three times in a row. */
  async function runBatch() {
    const mine = batch;
    if (!mine || mine.state !== 'ask') return;
    mine.state = 'run';
    let lost = 0, row = 0;
    for (const id of mine.ids) {
      if (mine.state !== 'run' || !settings.enabled || row >= 3) break;
      await loadRoute(id);
      if (failed.has(id)) { lost++; row++; } else row = 0;
      mine.done++;
    }
    batch = null;
    const left = mine.ids.length - mine.done + lost;
    if (left && mine.state === 'run') batchNote = text().batchLeft(left);
    refresh();
  }

  /** Tiles of the map around the route that iD has not loaded; one place in each. @param {Route} route @returns {Point[]} */
  function unloadedPlaces(route) {
    /** @type {Map<string, Point>} */ const tiles = new Map(), n = 2 ** 16;
    const stops = route.relation.members.filter((m) => isStopRole(m.role)).flatMap((m) => { const [p] = placeOf(m.id); return p ? cornersOf([p], SEEN) : []; });
    for (const p of [...pointsOf(route.items), ...stops]) {
      if (mapLoaded(p)) continue;
      const lat = p[1] * Math.PI / 180;
      tiles.set(`${Math.floor((p[0] + 180) / 360 * n)}/${Math.floor((1 - Math.asinh(Math.tan(lat)) / Math.PI) / 2 * n)}`, p);
    }
    return [...tiles.values()];
  }

  /** Relation whose surroundings are being loaded. */
  let surrounding = '';
  /** Loads the map along the route, tile by tile, as iD does when the map is moved there. @param {string} id */
  async function loadSurroundings(id) {
    if (surrounding) return;
    // Zoomed out, iD does not load anything.
    if (!context.editableDataEnabled()) { say(text().zoomIn); return; }
    surrounding = id;
    failed.delete(`${id} map`);
    const wait = (/** @type {number} */ ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    while (view.id === id && open) {
      const [place] = unloadedPlaces(open.route);
      if (!place) break;
      render();
      // Moving the map cancels iD's requests, so ask again now and then.
      let tries = 0;
      for (; tries < 100 && !mapLoaded(place) && view.id === id; tries++) {
        if (tries % 25 === 0) context.loadTileAtLoc(place, () => {});
        await wait(300);
      }
      if (tries >= 100) { failed.add(`${id} map`); break; }
    }
    surrounding = '';
    refresh();
  }

  const refOf = (/** @type {Relation} */ r) => r.tags.ref || r.tags.name || r.id;

  /**
   * Changes data, like applyMigration() for the assistant, and nothing else does: one undoable step in iD's history.
   * @param {{ id: string } | Array<{ id: string, tags: Tags }> | null} entity   Several: `change.tags` is added to the tags of each; null = create a new relation
   * @param {{ members?: Member[], tags?: Tags }} change @param {string} note
   */
  function edit(entity, change, note) {
    const list = Array.isArray(entity) ? entity : entity ? [entity] : [];
    if (!mayEdit(list)) return false;
    const created = entity ? null : new iD.osmRelation(change);
    context.perform((/** @type {any} */ graph) => {
      if (created) return graph.replace(created);
      return list.reduce((g, e) => { const old = g.entity(e.id); return g.replace(old.update(Array.isArray(entity) ? { tags: { ...old.tags, ...change.tags } } : change)); }, graph);
    }, note);
    return true;
  }

  /** Is iD ready for a change, and are these still the entities it is meant for? @param {Array<{ id: string }>} list */
  function mayEdit(list) {
    if (context.mode()?.id === 'save' || context.inIntro()) { say(text().saving); return false; }
    // E.g. the question whether to restore unsaved changes: answer that first.
    if (!context.container().select('.modal').empty()) { say(text().modal); return false; }
    if (list.some((e) => context.graph().hasEntity(e.id) !== e)) { say(text().stale); refresh(); return false; }
    return true;
  }

  // --- Geometry -----------------------------------------------------------------

  const locOf = (/** @type {string} */ node) => /** @type {Point | undefined} */ (context.graph().hasEntity(node)?.loc);
  const lineOf = (/** @type {Way} */ way) => /** @type {Point[]} */ (way.nodes.map(locOf).filter(Boolean));
  const lengthOf = (/** @type {Way} */ way) => { const l = lineOf(way); return l.reduce((sum, p, i) => sum + (i ? distance(l[i - 1], p) : 0), 0); };

  /** Whose oneway rules count for a route. @param {Tags} tags @returns {Road} */
  const roadOf = (tags) => ROAD_ROUTES.has(tags.route) && tags.route;

  /** Loaded ways at a node that this kind of route may use. @param {Route} route @returns {WaysAt} */
  const networkOf = (route) => (node) => {
    const graph = context.graph(), entity = graph.hasEntity(node);
    if (!entity) return [];
    return graph.parentWays(entity).filter((/** @type {Way} */ { tags }) => !unfit(tags, route.relation.tags.route));
  };

  /** The route's ways as lines in driving direction; empty = not loaded. @param {Route} route @returns {Point[][]} */
  const linesOf = ({ items, analysis }) => items.map((x, i) => {
    if (!x.way) return [];
    const line = lineOf(x.way), { enter } = analysis.passes[i];
    return enter && enter !== x.way.nodes[0] ? line.reverse() : line;
  });

  /** @param {string} id @returns {Point[]} */
  const placeOf = (id) => { const e = context.graph().hasEntity(id); return e?.loc ? [e.loc] : e?.nodes ? lineOf(e) : []; };

  /** @param {Route} route @param {Point[][]} lines */
  const haltsIn = (route, lines) => haltsOf(route.relation.members, (m) => { const e = context.graph().hasEntity(m.id); return e ? { name: e.tags.name || '', points: shapeOf(e) } : null; }, lines, { side: route.road ? sideOfPlatforms(route) : 0, ways: route.items.map((x) => x.member.id) })
    .map((h) => (route.old ? { ...h, misplaced: false } : h));

  /** Has iD loaded everything around this place, not just single members? @param {Point | undefined} loc */
  const mapLoaded = (loc) => !!loc && context.connection()?.isDataLoaded?.(loc) === true;

  // --- Stops and what belongs to them -----------------------------------------------

  /** Radius in which things may belong to a stop, and in which the other direction's platform stands (metres). */
  const SEEN = 30, WIDE = 100;

  /** Corners of a box around some points. @param {Point[]} points @param {number} pad  metres @returns {Point[]} */
  function cornersOf(points, pad) {
    if (!points.length) return [];
    const lon = points.map((p) => p[0]), lat = points.map((p) => p[1]), dy = pad / 111195, dx = dy / Math.cos(lat[0] * Math.PI / 180);
    const [w, e, s, n] = [Math.min(...lon) - dx, Math.max(...lon) + dx, Math.min(...lat) - dy, Math.max(...lat) + dy];
    return [[w, s], [w, n], [e, s], [e, n]];
  }
  const allLoaded = (/** @type {Point[]} */ points, /** @type {number} */ pad) => points.length > 0 && cornersOf(points, pad).every(mapLoaded);

  /** Platforms may be multipolygons, too. @param {any} e @returns {Point[]} */
  function shapeOf(e) {
    if (e.type !== 'relation') return placeOf(e.id);
    // The outline may consist of several ways in any order and direction.
    const parts = e.members.filter((/** @type {Member} */ m) => m.type === 'way' && m.role !== 'inner').map((/** @type {Member} */ m) => placeOf(m.id)).filter((/** @type {Point[]} */ l) => l.length > 1);
    /** @type {Point[]} */ const shape = parts.shift() ?? [];
    const meets = (/** @type {Point} */ a, /** @type {Point} */ b) => a[0] === b[0] && a[1] === b[1];
    for (;;) {
      const end = shape[shape.length - 1], next = parts.findIndex((/** @type {Point[]} */ l) => meets(l[0], end) || meets(l[l.length - 1], end));
      if (next < 0) return shape;
      const [line] = parts.splice(next, 1);
      shape.push(...(meets(line[0], end) ? line : [...line].reverse()).slice(1));
    }
  }

  /** Everything around a place that matters for stops. @param {Point} place @returns {Surroundings} */
  function surroundingsOf(place) {
    const graph = context.graph(), [a, , , b] = cornersOf([place], 180);
    /** @type {Surroundings} */ const here = { platforms: [], stops: [], facilities: [], footways: [], roads: [], areas: [], groups: [], pairs: [] };
    /** @type {Map<string, Relation>} */ const areas = new Map(), /** @type {Map<string, Relation>} */ groups = new Map();
    for (const e of context.history().intersects(iD.geoExtent(a, b))) {
      const role = roleFor(e.tags);
      /** @type {Relation[]} */ const parents = role || e.tags.amenity || e.tags.information ? graph.parentRelations(e) : [];
      const inside = parents.filter(isStopArea);
      for (const area of inside) areas.set(area.id, area);
      if (role) for (const parent of parents) if (parent.tags.public_transport === 'stop_area_group') groups.set(parent.id, parent);
      if (e.type === 'relation' && role !== 'platform') continue;
      const highway = e.tags.highway || '', road = e.type === 'way' && highway !== 'service' && DRIVABLE.test(highway), walk = e.type === 'way' && /^(footway|path|pedestrian)$/.test(highway);
      if (!role && !road && !walk && !facilityOf(e.tags) && !inside.length) continue;
      const thing = { id: e.id, type: e.type, tags: e.tags, points: shapeOf(e) };
      if (!thing.points.length || e.tags.disused === 'yes' || e.tags.abandoned === 'yes') continue;
      if (role === 'platform') {
        here.platforms.push(thing);
        for (const { tags, members } of parents) if (isRoute(tags)) members.forEach((m, i) => {
          if (m.id === e.id) for (const n of [members[i - 1], members[i + 1]]) if (n && kindOf(n.role) === 'stop') here.pairs.push([e.id, n.id]);
        });
      } else if (role === 'stop') here.stops.push(thing);
      else if (road) here.roads.push(thing);
      else if (walk) here.footways.push(thing);
      else here.facilities.push(thing);
    }
    here.areas = [...areas.values()];
    here.groups = [...groups.values()];
    return here;
  }

  /**
   * @typedef {{ side: Side, links: Link[], equipment: Equipment[], overview: Overview, area: AreaFinding | null, wide: boolean, refs: { value: string, untagged: string[], unknown: string[] } | null, loaded: boolean }} Site
   *   loaded: iD has everything close by; wide: also around the other direction's platform
   */

  /** @type {{ graph: any, loads: number, lang: string }} */ let known = { graph: null, loads: -1, lang: '' };
  /** The same object as long as neither data nor language change. */
  function dataState() {
    const graph = context.graph();
    if (known.graph !== graph || known.loads !== loads || known.lang !== settings.lang) known = { graph, loads, lang: settings.lang };
    return known;
  }

  /** @type {{ state: object | null, found: Map<string, Site[]> }} */ let siteCache = { state: null, found: new Map() };
  /** The waiting places an object belongs to: one for a platform, perhaps several for a stop position or a shelter. @param {string} id @returns {Site[]} */
  function sitesAt(id) {
    const state = dataState();
    if (siteCache.state !== state) siteCache = { state, found: new Map() };
    const before = siteCache.found.get(id);
    if (before) return before;
    const graph = context.graph(), e = graph.hasEntity(id), [place] = e ? shapeOf(e) : [];
    /** @type {Site[]} */ let sites = [];
    if (place && (roleFor(e.tags) || facilityOf(e.tags))) {
      const here = surroundingsOf(place), sides = sidesOf(here);
      const own = sides.find((s) => s.platforms.some((p) => p.id === id));
      const bays = own ? [own] : sides.filter((s) => s.shared.some((p) => p.id === id));
      const chosen = bays.length ? bays.map((side) => ({ side, links: linksOf(side, sides, here) })) : sides.map((side) => ({ side, links: linksOf(side, sides, here) })).filter((x) => x.links.some((l) => l.thing.id === id));
      sites = chosen.map(({ side, links }) => {
        const points = side.platforms.flatMap((p) => p.points), equipment = equipmentOf(side, links), loaded = allLoaded(points, SEEN), wide = allLoaded(points, WIDE);
        const area = areaFinding(side, sides, here);
        const numbers = (/** @type {string[]} */ ids) => [...new Set(ids.flatMap((x) => graph.parentRelations(graph.entity(x))).filter((r) => isRoute(r.tags) && r.tags.ref).map((r) => /** @type {string} */ (r.tags.ref)))];
        const nets = [...new Set(side.platforms.flatMap((p) => graph.parentRelations(graph.entity(p.id))).filter((r) => isRoute(r.tags)).flatMap((r) => [r.tags.network, r.tags.operator]))];
        const refs = refFinding(side, numbers(side.platforms.map((p) => p.id)), numbers([...side.shared.map((p) => p.id), ...links.filter((l) => l.kind === 'stop').map((l) => l.thing.id)]), nets);
        const inArea = here.areas.some((a) => a.members.some((m) => side.platforms.some((p) => p.id === m.id)));
        // Without the map around it, a missing relation only means that it is not known.
        return { side, links, equipment, overview: overviewOf(side, links, equipment, inArea, sidewalkOfRoad(side, here.roads)), area: area && (area.kind === 'none' ? wide : loaded) ? area : null, wide,
          refs: refs && !loaded ? (refs.untagged.length ? { ...refs, unknown: [] } : null) : refs, loaded };
      });
    }
    siteCache.found.set(id, sites);
    return sites;
  }

  /** The waiting place of a halt in the route. @param {Halt} halt @param {Point[][]} lines @param {number} side  Where platforms stand: 1 left, -1 right, 0 unknown @returns {Site | null} */
  function siteOf(halt, lines, side) {
    const platform = halt.members.find((m) => kindOf(m.role) === 'platform'), all = sitesAt((platform ?? halt.members[0]).id);
    // A platform with several bays: the stop position tells which one.
    const exact = all.filter((s) => s.links.some((l) => l.kind === 'stop' && l.certainty !== 'unclear' && halt.members.some((m) => m.id === l.thing.id))), sites = platform && exact.length ? exact : all;
    if (sites.length < 2 || !side || halt.at < 0) return sites.length === 1 ? sites[0] : null;
    // Only a stop position, which both directions may share: the platform on the driving side counts.
    const right = sites.filter((s) => nearest(s.side.platforms[0].points[0], lines[halt.at]).side === side);
    return right.length === 1 ? right[0] : null;
  }

  const clashOf = (/** @type {Site} */ site) => site.equipment.filter((e) => e.clash);
  /** Number of hints about a stop; the offer to create a stop_area is none. @param {Site | null} site */
  const hintsOf = (site) => (site ? clashOf(site).filter((e) => e.clash === 'object').length + Number(clashOf(site).some((e) => e.clash === 'tags')) + Number(!!site.area && site.area.kind !== 'none' && !site.area.minor) + Number(!!site.refs) : 0);

  // --- Checks of the opened route -------------------------------------------------

  /**
   * @typedef {{ bans: Ban[], tags: TagFinding[], master: MasterFinding[], masters: Relation[], unloaded: string[], halts: NewHalt[], sites: Array<Site | null>, notes: string[], blind: number, more: Finding[] }} Checks
   *   more: findings of all other rules, see rules.js
   *   blind: joints whose surroundings are not loaded, so that turn restrictions are unknown there
   *   sites: what belongs to each halt, in the order of the halts
   *   notes: what could not be checked
   */

  const namedRoutes = () => allRelations().filter((r) => isRoute(r.tags));

  /** @type {WeakMap<Route, { sum: number, count: number }>} */ const votes = new WeakMap();
  /** What the platforms of one route tell about the side on which one gets on. @param {Route} route */
  function votesOf(route) {
    const before = votes.get(route);
    if (before) return before;
    // Without gaps the driving direction of every way is certain.
    const found = route.old || route.missing || route.analysis.gaps.length || route.items.length < 3 ? { sum: 0, count: 0 }
      : platformSide(route.relation.members.filter((m) => kindOf(m.role) === 'platform').map((m) => ({ points: placeOf(m.id) })), linesOf(route));
    votes.set(route, found);
    return found;
  }

  /** 1 = platforms stand left of the drive, -1 = right, 0 = unknown. @param {Route} route */
  const sideOfPlatforms = (route) => sideFor(route).side;
  /** The map data itself tells; sure: other routes say so, not just this one. @param {Route} route @returns {{ side: number, sure: boolean }} */
  function sideFor(route) {
    const clear = (/** @type {{ sum: number, count: number }} */ { sum, count }) => (count >= 3 && Math.abs(sum) * 2 >= count ? Math.sign(sum) : 0);
    // Other routes first: a route whose ways run the wrong way round would only confirm itself.
    const nearby = { sum: 0, count: 0 };
    let asked = 0;
    for (const r of namedRoutes().filter((x) => x.id !== route.relation.id && x.tags.route === route.relation.tags.route).slice(0, 12)) {
      const found = votesOf(readRoute(context.graph(), r));
      if (!found.count) continue;
      nearby.sum += found.sum; nearby.count += found.count;
      if (++asked >= 2 && nearby.count >= 10) break;
    }
    const told = asked >= 2 ? clear(nearby) : 0;
    return told ? { side: told, sure: true } : { side: clear(votesOf(route)) || clear(nearby), sure: false };
  }

  /** Loaded stops and platforms beside the route that it does not have. @param {Route} route @returns {Candidate[]} */
  function candidatesFor(route) {
    const { relation, items } = route, network = networkOf(route);
    const own = new Set(relation.members.map((m) => m.id));
    /** @type {Map<string, any>} */ const near = new Map();
    /** @param {Point[]} points @returns {any[]} */
    const about = (points) => {
      const lon = points.map((p) => p[0]), lat = points.map((p) => p[1]), pad = 25 / 111195, wide = pad / Math.cos(lat[0] * Math.PI / 180);
      return context.history().intersects(iD.geoExtent([Math.min(...lon) - wide, Math.min(...lat) - pad], [Math.max(...lon) + wide, Math.max(...lat) + pad]));
    };
    for (const way of new Set(items.map((x) => x.way))) if (way) for (const e of about(lineOf(way))) if (!own.has(e.id) && e.type !== 'relation' && servesMode(e.tags, relation.tags.route)) near.set(e.id, e);
    return [...near.values()].map((e) => {
      const others = context.graph().parentRelations(e).filter((/** @type {Relation} */ r) => r.id !== relation.id && isRoute(r.tags));
      const partners = others.flatMap((/** @type {Relation} */ { members }) => { const i = members.findIndex((m) => m.id === e.id); return [members[i - 1], members[i + 1]].filter((m) => m && isStopRole(m.role)).map((m) => m.id); });
      const points = placeOf(e.id), kind = /** @type {'stop' | 'platform'} */ (roleFor(e.tags));
      let elsewhere = Infinity;
      if (kind === 'platform') for (const w of about(points)) if (w.type === 'way' && !own.has(w.id) && network(w.nodes[0]).includes(w)) for (const p of points) elsewhere = Math.min(elsewhere, nearest(p, lineOf(w)).distance);
      return { id: e.id, type: e.type, kind, name: e.tags.name || '', points, direction: e.tags.direction || '', refs: (e.tags.route_ref || '').split(/[;,]/).map((/** @type {string} */ x) => x.trim()).filter(Boolean), elsewhere, used: others.length, partners };
    });
  }

  /** @param {Route} route @param {Halt[]} halts @returns {Checks} */
  function checksOf(route, halts) {
    const t = text(), { relation, items, road, analysis, old, missing } = route, graph = context.graph();
    /** @type {string[]} */ const notes = [];
    const all = allRelations(), whole = !missing && !analysis.gaps.length;
    const { findings, masters, unloaded } = masterFindings(relation, all.filter((r) => r.tags.type === 'route_master'), namedRoutes());
    if (unloaded.length) notes.push(t.uVariants(unloaded.length));
    if (old) {
      if (missing) notes.push(t.uMissing); else if (road && analysis.net && !analysis.net.directed) notes.push(t.uDirected);
      return { bans: [], tags: tagFindings(relation.tags, relation.members, null, false), master: findings, masters, unloaded, halts: [], sites: halts.map((h) => siteOf(h, [], 0)), notes: [t.uOld, ...notes], blind: 0, more: moreOf(route, halts, masters, 0) };
    }
    if (missing) notes.push(t.uMissing); else if (!whole) notes.push(t.uGaps);

    /** @type {Ban[]} */ let bans = [];
    let blind = 0;
    if (road && items.length > 1) {
      /** @type {Map<string, Restriction[]>} */ const starting = new Map();
      for (const r of all) {
        const found = /^restriction/.test(r.tags.type || '') && restrictionFor(r, relation.tags.route);
        if (found) for (const id of found.from) starting.set(id, [...starting.get(id) ?? [], found]);
      }
      bans = bansOf(items, analysis.passes, (id) => starting.get(id) ?? [], (id) => graph.hasEntity(id) ?? null);
      // Restrictions only come with the map, not with the members of a route.
      const joints = items.slice(1).map((_x, i) => jointOf(analysis.passes[i], analysis.passes[i + 1]));
      blind = joints.filter((n) => !n || !mapLoaded(locOf(n))).length;
      if (blind) notes.push(t.uTurns(blind, joints.length));
    }

    const [first, last] = [halts[0], halts[halts.length - 1]], inOrder = halts.length > 1 && !halts.some((h) => h.misplaced);
    const ends = whole && inOrder ? { first: first.name, last: last.name, names: endNames(halts) } : null;
    if (whole && halts.length > 1) { if (!inOrder) notes.push(t.uOrder); else if (!first.name || !last.name) notes.push(t.uNames); }
    const tags = tagFindings(relation.tags, relation.members, ends, whole);

    /** @type {NewHalt[]} */ let found = [];
    const side = whole && items.length ? sideOfPlatforms(route) : 0, lines = linesOf(route);
    if (whole && items.length) {
      if (!side) notes.push(t.uSide);
      else {
        found = missingHalts(halts, halts.map((h) => ({ points: h.members.flatMap((m) => placeOf(m.id)) })), { items, passes: analysis.passes, lines, road }, candidatesFor(route), side, relation.tags.ref || '');
        if (lines.some((l) => !mapLoaded(l[0]) || !mapLoaded(l[l.length - 1]))) notes.push(t.uHalts);
      }
    }
    const sites = halts.map((h) => siteOf(h, lines, side));
    const dark = sites.filter((s) => s && !s.loaded).length, lost = sites.filter((s) => !s).length;
    if (dark) notes.push(t.uStops(dark, halts.length));
    if (lost && !missing) notes.push(t.uSites(lost));
    return { bans, tags, master: findings, masters, unloaded, halts: found, sites, notes, blind, more: moreOf(route, halts, masters, side) };
  }

  /** All names a stop has, from its stop position and its platform. @param {Halt} halt */
  const allNames = (halt) => halt.members.flatMap((m) => namesOfStop(context.graph().hasEntity(m.id)?.tags ?? {}));
  /** @param {Halt[]} halts @returns {[string[], string[]]} */
  const endNames = (halts) => [allNames(halts[0]), allNames(halts[halts.length - 1])];

  /** The rules that need no display of their own. @param {Route} route @param {Halt[]} halts @param {Relation[]} masters @param {number} side @returns {Finding[]} */
  function moreOf(route, halts, masters, side) {
    const { relation: { tags, members }, items, road, analysis: { passes, gaps }, old, missing } = route, graph = context.graph(), mode = tags.route;
    const tagsOf = (/** @type {string} */ id) => /** @type {Tags | null} */ (graph.hasEntity(id)?.tags ?? null), pointsAt = (/** @type {string} */ id) => { const e = graph.hasEntity(id); return e ? shapeOf(e) : []; };
    // Members do not bring the ways around them; without the map nothing is known about them.
    const roadsAt = (/** @type {string} */ id) => (mapLoaded(locOf(id)) ? graph.parentWays(graph.entity(id)).map((/** @type {Way} */ w) => w.tags) : null);
    const whole = !missing && !gaps.length && items.length > 0, order = old ? 'ok' : orderOf(halts, sideFor(route).sure), inOrder = whole && halts.length > 1 && order === 'ok';
    const found = [...unfitWays(items, mode), ...stopObjects(members, tagsOf, roadsAt), ...moreMasters(tags, masters, tagsOf),
      ...moreTags(tags, !old && inOrder ? halts.map((h) => ({ names: allNames(h), points: h.members.flatMap((m) => pointsAt(m.id)) })) : null)];
    if (old) return found;
    const lines = linesOf(route), onRoad = (/** @type {Member} */ m) => m.type === 'node' && (!mapLoaded(locOf(m.id)) || !!stopObjects([m], (id) => ({ ...tagsOf(id), public_transport: 'platform' }), roadsAt).length);
    found.push(...wrongRoles(members, tagsOf, onRoad), ...(schemeOf(tags, members) === 'new' ? wayRoles(items, members) : []));
    if (!whole) return found;
    const platforms = members.filter((m) => kindOf(m.role) === 'platform').map((m) => ({ id: m.id, name: tagsOf(m.id)?.name || '', points: pointsAt(m.id) }));
    if (order === 'backwards') found.unshift(finding('H04', 'backwards', []));
    else found.push(...bothDirections(tags, items, lines, platforms));
    found.push(...trackFindings(items, passes, lines, mode, members.filter((m) => isStopRole(m.role)).flatMap((m) => pointsAt(m.id))));
    if (inOrder && !halts.some((h) => h.far)) {
      const loose = looseEnds(items, lines, halts, pointsAt), last = halts[halts.length - 1];
      found.push(...loose);
      const back = turnBack(items, passes, last, side, road, pointsAt, { waysAt: networkOf(route), lengthOf, lineOf });
      let key = Math.max(...items.map((x) => x.key));
      if (back.length) {
        const longer = [...items, ...back.map((way) => ({ key: ++key, member: { id: way.id, type: 'way', role: '' }, way }))];
        found.push(finding('W07', 'turn', [last.name, back.length], { at: [items.length - 1], ids: back.map((w) => w.id), fix: { order: longer } }));
      }
    }
    return found;
  }


  /** Loaded routes that may be the way back, best first. @param {Route} route @returns {Route[]} */
  function countersOf(route) {
    if (route.old) return [];
    const graph = context.graph(), { relation } = route, masters = allRelations().filter((r) => r.tags.type === 'route_master' && r.members.some((m) => m.id === relation.id));
    /** @type {Array<{ other: Route, score: number }>} */ const list = [];
    for (const r of namedRoutes()) {
      const together = masters.some((m) => m.members.some((x) => x.id === r.id));
      if (r.id === relation.id || (!together && !sameLine(r.tags, relation.tags))) continue;
      const other = readRoute(graph, r);
      if (other.old) continue;
      const score = counterScore(relation.tags, r.tags, overlap(driveIn(route), driveIn(other)), together);
      if (score > 0) list.push({ other, score });
    }
    return list.sort((a, b) => b.score - a.score).map((x) => x.other);
  }

  /** @param {Route} route @returns {Drive} */
  const driveIn = (route) => ({ items: route.items, passes: route.analysis.passes, lines: linesOf(route), road: route.road });

  // ===========================================================================
  // 3. Panel, map layer, drag and drop
  // ===========================================================================

  /** Shown in the panel: Chrome may still run an older script than the one installed. dev/test.js compares it with manifest.json. */
  /** The assistant of migrate.js, which runs just before this file. */
  const migration = /** @type {any} */ (globalThis).__obrMigrate;
  delete /** @type {any} */ (globalThis).__obrMigrate;
  const look = /** @type {typeof import('./look.js')} */ (/** @type {any} */ (globalThis).__obrLook);
  delete /** @type {any} */ (globalThis).__obrLook;
  const { CLASSES, classOf, icon, inkOn, shortName } = look;

  const VERSION = '0.5.0';
  const STORE = 'obr-panel';
  /** Place and size of the panel and its last tab, kept between visits. @type {{ pos: { x: number, y: number } | null, collapsed: boolean, mode: string }} */
  const frame = { pos: null, collapsed: false, mode: 'bus' };
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) || '{}');
    if (Number.isFinite(saved?.pos?.x) && Number.isFinite(saved?.pos?.y)) frame.pos = { x: saved.pos.x, y: saved.pos.y };
    frame.collapsed = saved?.collapsed === true;
    if (CLASSES.some((c) => c.key === saved?.mode)) frame.mode = saved.mode;
  } catch { /* unreadable – keep the defaults */ }
  const saveFrame = () => { try { localStorage.setItem(STORE, JSON.stringify(frame)); } catch { /* storage blocked */ } };

  // openstreetmap.org's Content Security Policy forbids style attributes and <style>, but allows this.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    .obr { --bg:#14181e; --raise:#1f252d; --lift:#2c343f; --rule:#36404c; --text:#eef2f6; --soft:#aab4c0; --act:#2f6fdf; --link:#8db8ff; --good:#63d495; --warn:#ffc857; --bad:#ff8a7d; --route:#2f6fdf; --ink:#fff;
      color-scheme:dark; scrollbar-width:thin; position:fixed; right:56px; top:76px; z-index:1000; width:390px; max-width:calc(100vw - 8px); max-height:calc(100vh - 130px); display:flex; flex-direction:column; box-sizing:border-box;
      border-radius:12px; border:1px solid var(--rule); background:var(--bg); color:var(--text); font:13px/1.4 system-ui,sans-serif; user-select:none; box-shadow:0 8px 28px rgba(0,0,0,.45); overflow:hidden; }
    @media (max-width:480px) { .obr { right:4px; } }
    .obr * { box-sizing:border-box; }
    .obr-icon { width:16px; height:16px; flex:none; display:inline-block; vertical-align:-3px; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round; }
    .obr button { display:inline-flex; align-items:center; gap:5px; font:inherit; color:inherit; border:0; border-radius:7px; background:var(--lift); padding:3px 9px; margin:0; height:auto; min-height:26px; width:auto; cursor:pointer; text-align:left; }
    .obr button:hover { background:#3a4552; }
    .obr button:focus-visible, .obr [tabindex]:focus-visible, .obr a:focus-visible { outline:2px solid var(--link); outline-offset:1px; }
    .obr button.main { background:var(--act); color:#fff; font-weight:600; } .obr button.main:hover { background:#4581ea; }
    .obr button:disabled { opacity:.5; cursor:default; }
    .obr button.obr-ib { justify-content:center; width:28px; min-height:28px; padding:0; background:none; color:var(--soft); flex:none; } .obr button.obr-ib:hover { background:var(--lift); color:var(--text); } .obr button.obr-ib.on { color:var(--link); }
    .obr-head { display:flex; gap:4px; align-items:center; padding:7px 7px 7px 12px; flex:none; } .obr-head.sub { padding-left:6px; }
    .obr-version { margin-left:7px; font-weight:400; font-size:11px; color:var(--soft); }
    .obr-grip { flex:1; min-width:0; cursor:move; touch-action:none; font-weight:600; overflow:hidden; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow-wrap:anywhere; }
    .obr-badge { flex:none; display:inline-flex; align-items:center; justify-content:center; min-width:42px; max-width:88px; min-height:24px; padding:1px 7px; border-radius:6px; background:var(--route); color:var(--ink); font-weight:700; font-variant-numeric:tabular-nums; box-shadow:inset 0 0 0 1px rgba(255,255,255,.28); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .obr-head .obr-badge { margin-right:6px; }
    .obr-top, .obr-foot { padding:0 10px 8px; flex:none; display:flex; flex-direction:column; gap:7px; }
    .obr-foot { border-top:1px solid var(--rule); padding-top:7px; }
    .obr-line { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
    .obr-tabs { display:flex; flex:none; border-bottom:1px solid var(--rule); padding:0 6px; overflow-x:auto; scrollbar-width:none; } .obr-top + .obr-tabs { margin-top:-2px; }
    .obr button.obr-tab { flex:1 0 58px; flex-direction:column; justify-content:center; gap:2px; padding:6px 4px 5px; border-radius:0; background:none; color:var(--soft); font-size:11px; line-height:1.25; position:relative; border-bottom:3px solid transparent; white-space:nowrap; }
    .obr button.obr-tab:hover { color:var(--text); background:none; } .obr button.obr-tab[aria-selected=true] { color:var(--text); font-weight:600; border-bottom-color:var(--link); }
    .obr-tab .obr-icon { width:20px; height:20px; } .obr-tab b { font-weight:inherit; font-variant-numeric:tabular-nums; }
    .obr-pin { position:absolute; top:3px; left:calc(50% + 9px); min-width:15px; height:15px; padding:0 4px; border-radius:8px; font:700 10px/15px system-ui,sans-serif; text-align:center; color:#14181e; background:var(--warn); } .obr-pin.bad { background:var(--bad); }
    .obr-scroll { flex:1 1 auto; min-height:90px; overflow-y:auto; overflow-x:hidden; position:relative; overscroll-behavior:contain; }
    .obr-muted { color:var(--soft); } .obr a.obr-rule { margin-left:auto; color:var(--soft); font-size:11px; text-decoration:underline; text-underline-offset:2px; } .obr a.obr-rule:hover { color:var(--text); }
    .obr-box { border-radius:8px; padding:8px 10px; background:var(--raise); display:flex; flex-direction:column; gap:6px; border-left:3px solid var(--rule); }
    .obr-box.warn { border-left-color:var(--warn); } .obr-box.bad { border-left-color:var(--bad); } .obr-box.good { border-left-color:var(--good); }
    .obr-say { display:flex; gap:8px; align-items:flex-start; } .obr-say > .obr-icon { margin-top:1px; }
    .i-good { color:var(--good); } .i-warn { color:var(--warn); } .i-bad { color:var(--bad); } .i-info, .i-part { color:var(--soft); }
    .obr-ideas { max-height:220px; overflow-y:auto; display:flex; flex-direction:column; gap:6px; }
    .obr-title { display:flex; align-items:center; gap:8px; min-height:30px; padding:6px 10px 2px 12px; font-size:12px; color:var(--soft); } .obr-title .obr-main { font-weight:600; }
    .obr-family { display:flex; gap:10px; align-items:flex-start; padding:3px 6px 3px 12px; } .obr-family + .obr-family { border-top:1px solid rgba(255,255,255,.06); } .obr-family > .obr-badge { margin-top:6px; width:62px; } .obr [hidden] { display:none; }
    .obr-search { display:flex; align-items:center; gap:7px; margin:8px 10px 0 12px; padding:0 9px; border-radius:7px; background:var(--raise); color:var(--soft); } .obr-search:focus-within { outline:2px solid var(--link); }
    .obr input.obr-find-line { flex:1; min-width:0; height:30px; margin:0; padding:0; border:0; outline:0; background:none; color:var(--text); font:inherit; box-shadow:none; }
    .obr-lines { flex:1; min-width:0; }
    .obr-card { display:flex; gap:8px; align-items:center; min-height:36px; padding:4px 6px 4px 8px; border-radius:7px; cursor:pointer; }
    .obr-card:hover, .obr-row:hover { background:rgba(255,255,255,.07); }
    .obr-main { flex:1; min-width:0; overflow-wrap:anywhere; } .obr-main > .obr-muted, .obr-why { font-size:12px; }
    .obr-why.bad { color:var(--bad); } .obr-why.warn { color:var(--warn); }
    .obr-bar { height:4px; border-radius:2px; background:var(--lift); overflow:hidden; } .obr-bar i { display:block; height:100%; width:var(--part); background:var(--link); }
    .obr-tag { display:inline-flex; align-items:center; gap:4px; border-radius:5px; padding:0 6px; margin:1px 4px 1px 0; background:var(--lift); font-size:12px; } .obr-tag .obr-icon { width:13px; height:13px; }
    .obr button.obr-tag { min-height:24px; padding:0 7px; margin:0; }
    .obr-tag.bad, .obr button.obr-tag.bad { background:#4a211f; color:#ffc4bc; } .obr-tag.warn, .obr button.obr-tag.warn { background:#443714; color:#ffe09a; } .obr-tag.good { background:#173b29; color:#a8ecc6; }
    .obr-tag.tagged-old { background:#3f3060; color:#dccbff; }
    .obr-halt { display:flex; gap:9px; align-items:center; min-height:34px; padding:4px 8px 4px 8px; background:var(--raise); cursor:pointer; position:sticky; top:0; z-index:2; }
    .obr-halt.drag { cursor:grab; position:relative; top:auto; z-index:auto; background:none; touch-action:none; } .obr-halt.drag:hover { background:rgba(255,255,255,.05); }
    .obr-halt::before { content:''; position:absolute; left:19px; top:0; bottom:0; width:5px; background:var(--band); } .obr-halt:first-child::before { top:50%; } .obr-halt.last::before { bottom:50%; } .obr-halt.drag.open::before { bottom:0; }
    .obr-dot { flex:none; position:relative; min-width:27px; height:22px; line-height:18px; border-radius:11px; border:2px solid var(--band); background:#fff; color:#14181e; text-align:center; font-weight:700; font-size:11px; padding:0 3px; font-variant-numeric:tabular-nums; }
    .obr-dot.bad { border-color:var(--bad); background:var(--bad); }
    .obr-kinds { display:inline-flex; gap:3px; color:var(--soft); } .obr-kinds .obr-icon { width:14px; height:14px; }
    .obr-row { display:flex; gap:6px; align-items:center; margin-left:19px; padding:4px 8px 4px 14px; border-left:5px solid var(--band); cursor:grab; touch-action:none; }
    .obr-row.stray { border-left-color:#f08a3c; background:rgba(240,138,60,.14); }
    .obr-row.wrong { border-left-color:var(--bad); } .obr-row.unknown { border-left-color:#80868b; border-left-style:dashed; cursor:default; }
    .obr-row.picked { background:#5c4a10; } .obr-row.current { box-shadow:inset 0 0 0 1px var(--link); }
    .obr-num { flex:none; width:26px; text-align:right; color:var(--soft); font-variant-numeric:tabular-nums; }
    .obr-gap { margin:0 8px 0 19px; padding:5px 8px 5px 12px; border-left:5px dotted var(--bad); background:#3a1d1c; border-radius:0 7px 7px 0; display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
    .obr-drop { position:absolute; left:0; right:0; height:0; border-top:3px solid var(--warn); z-index:3; pointer-events:none; }
    .obr-drop.good { border-top-color:var(--good); }
    .obr-drop span { position:absolute; right:6px; top:2px; padding:1px 7px; border-radius:4px; background:var(--warn); color:#14181e; font-weight:600; }
    .obr-drop.good span { background:var(--good); }
    .obr-ghost { position:fixed; z-index:1001; pointer-events:none; padding:3px 9px; border-radius:7px; background:#ffc857; color:#14181e; font:600 13px/1.4 system-ui,sans-serif; box-shadow:0 2px 8px rgba(0,0,0,.4); }
    .obr-site { padding:4px 10px 10px 45px; position:relative; display:flex; flex-direction:column; gap:5px; } .obr-site::before { content:''; position:absolute; left:19px; top:0; bottom:0; width:5px; background:var(--band); } .obr-site.free { padding-left:12px; } .obr-site.free::before, .obr-site.last::before { content:none; } .obr-place { padding:3px 10px 0 12px; }
    .obr-tag.sure, .obr button.obr-tag.sure { background:#0d4a52; } .obr-tag.guess, .obr button.obr-tag.guess { background:#66331a; } .obr-tag.tagged { background:#1f4a33; }
    .obr button.obr-site-tag { margin:1px 4px 1px 0; }
    .obr-tag.unclear, .obr button.obr-tag.unclear { background:#4a525c; }
    .obr-legend { display:flex; flex-wrap:wrap; gap:2px 12px; color:var(--soft); font-size:12px; } .obr-dash { display:inline-block; width:26px; height:0; margin-right:5px; vertical-align:middle; border-top:3px dashed #26a5b3; }
    .obr-dash.guess { border-top:3px dotted #f08a4b; } .obr-dash.unclear { border-top:2px dotted #bdc1c6; }
    .obr-alert { margin:0 10px 8px; flex:none; }
    .obr-list { display:flex; flex-direction:column; gap:6px; padding:8px 10px; }
    .obr-list ul { margin:0; padding-left:16px; list-style:disc; }
    .obr-offers { margin:4px 10px 10px; border:1px dashed #4b6690; border-radius:8px; overflow:hidden; } .obr-offer-head { display:flex; gap:8px; align-items:flex-start; padding:8px 10px; cursor:pointer; } .obr-offer-head:hover { background:rgba(141,184,255,.08); } .obr-offer-head > .i-add { color:var(--link); margin-top:2px; } .obr-offers > .obr-line { padding:4px 10px 8px; }
    .obr-offer { display:flex; gap:6px; align-items:center; padding:3px 6px 3px 34px; border-top:1px solid rgba(255,255,255,.06); } .obr-offer.bay { padding-left:50px; } .obr-offer[role=button] { cursor:pointer; padding-right:10px; }
    .obr-find { border-radius:8px; background:var(--raise); } .obr-find-head { display:flex; gap:8px; align-items:flex-start; padding:7px 6px 7px 10px; cursor:pointer; border-radius:8px; } .obr-find-head:hover { background:rgba(255,255,255,.05); }
    .obr-find-head > .obr-icon { margin-top:2px; } .obr-find-head > .obr-ib { margin:-3px 0; } .obr-find-more { padding:0 10px 9px 34px; display:flex; flex-direction:column; gap:7px; }
    .obr-map path, .obr-map line { fill:none; stroke-linecap:round; stroke-linejoin:round; }
    .obr-map .casing { stroke:#fff; stroke-width:9px; stroke-opacity:.75; }
    .obr-map .way { stroke:#1a73e8; stroke-width:5px; stroke-opacity:.85; }
    .obr-map .way.stray { stroke:#e8710a; } .obr-map .way.wrong { stroke:#d93025; }
    .obr-map .way.idea { stroke:#34a853; stroke-dasharray:9 7; }
    .obr-map .way.other { stroke:#9334e6; } .obr-map .casing.fork { stroke:#fbbc04; stroke-width:15px; stroke-opacity:.9; }
    .obr-map .way.picked { stroke:#fbbc04; stroke-width:7px; stroke-opacity:1; }
    .obr-map .way.hover { stroke:#fbbc04; stroke-width:11px; stroke-opacity:.8; }
    .obr-map .arrow { stroke:#fff; stroke-width:2px; }
    .obr-map .gap { stroke:#d93025; stroke-width:3px; stroke-dasharray:3 7; }
    .obr-map .end { fill:#d93025; stroke:#fff; stroke-width:2px; }
    .obr-map .halt { fill:#0b57d0; stroke:#fff; stroke-width:2px; } .obr-map .halt.bad { fill:#b3261e; }
    .obr-map .ban { fill:#fff; stroke:#d93025; stroke-width:4px; } .obr-map .new { fill:#fff; stroke:#2f6fdf; stroke-width:2px; stroke-dasharray:3 2; } .obr-map .plus { stroke:#2f6fdf; stroke-width:2px; }
    .obr-map .place { stroke:#00838f; stroke-width:4px; stroke-opacity:.9; } .obr-map .anchor { fill:#00838f; stroke:#fff; stroke-width:2px; }
    .obr-map .place.shared { stroke-width:2px; stroke-dasharray:2 5; stroke-opacity:.7; }
    .obr-map .link { stroke-width:3px; stroke-linecap:butt; } .obr-map .link.back { stroke:#fff; stroke-width:6px; stroke-opacity:.8; }
    .obr-map .link.sure { stroke:#00838f; stroke-dasharray:12 5; } .obr-map .link.guess { stroke:#c2410c; stroke-dasharray:4 5; } .obr-map .link.unclear { stroke:#5f6368; stroke-dasharray:2 7; }
    .obr-map .target { fill:#fff; stroke:#00838f; stroke-width:3px; } .obr-map .target.guess { stroke:#c2410c; } .obr-map .target.unclear { stroke:#5f6368; }
    .obr-map text.label { fill:#202124; stroke:#fff; stroke-width:4px; paint-order:stroke; stroke-linejoin:round; }
    .obr-map text { fill:#fff; font:700 11px system-ui,sans-serif; text-anchor:middle; dominant-baseline:central; }
  `);

  /** @type {HTMLDivElement | null} */ let panel = null;
  /** @type {HTMLElement | null} */ let scroller = null;
  /** What the panel shows. @type {{ id: string | null, mode: string, seen: string, filter: string, tab: 'ways' | 'halts' | 'checks' | 'compare', other: string | null, usual: boolean, picked: Set<number>, anchor: number, open: Map<string, boolean>, line: boolean, message: string, saving: boolean, focus: string, chosen: boolean, seeking: boolean }} */
  // focus: stop (or a part of it) whose belongings are shown; chosen: by clicking in the panel, not by selecting in iD
  const view = { id: null, mode: frame.mode, seen: '', filter: '', tab: 'ways', other: null, usual: false, picked: new Set(), anchor: -1, open: new Map(), line: true, message: '', saving: false, focus: '', chosen: false, seeking: false };
  /** The opened route with everything derived from it. @type {null | { route: Route, halts: Halt[], cuts: Array<{ halt: Halt, number: number, cut: number }>, ideas: Suggestion[], stray: Set<number>, checks: Checks, state: { graph: any, loads: number, lang: string } }} */
  let open = null;
  /** The way back of the opened route, worked out when its tab is shown. @type {null | { state: object, id: string | null, list: Route[], other: Route | null, sections: Fork[], shared: number, onlyHere: string[], onlyThere: string[] }} */
  let back = null;
  let selection = '';

  /**
   * @param {string} tag @param {string} name  CSS classes
   * @param {Array<Node | string | null | undefined | false>} children @returns {HTMLElement}
   */
  function el(tag, name, ...children) {
    const node = document.createElement(tag);
    if (name) node.className = name;
    node.append(.../** @type {Array<Node | string>} */ (children.filter((c) => c)));
    return node;
  }

  /** @param {string} label @param {() => void} action @param {string} [name] @param {string} [title] */
  function button(label, action, name = '', title = '') {
    const node = /** @type {HTMLButtonElement} */ (el('button', name, label));
    node.type = 'button';
    if (title) { node.title = title; node.setAttribute('aria-label', title); }
    node.addEventListener('click', (event) => { event.stopPropagation(); action(); });
    return node;
  }

  /** For what is done again and again: a drawing instead of words, which are in its title. @param {string} name @param {string} title @param {() => void} action @param {string} [more] */
  function iconButton(name, title, action, more = '') {
    const node = button('', action, `obr-ib ${more}`.trim(), title);
    node.append(icon(name));
    return node;
  }
  /** A sentence behind its icon. @param {string} name @param {Array<Node | string | null | undefined | false>} words */
  const saying = (name, ...words) => { const node = el('div', 'obr-say', el('div', 'obr-main', ...words)); node.prepend(icon(name)); return node; };

  /**
   * @param {Array<{ key: string, label: string, icon: string, count?: number, state?: 'bad' | 'warn' | '', pin?: string, title?: string }>} tabs @param {string} current @param {(key: string) => void} pick
   */
  function tabBar(tabs, current, pick) {
    const bar = el('div', 'obr-tabs');
    bar.setAttribute('role', 'tablist');
    for (const one of tabs) {
      const node = button('', () => pick(one.key), 'obr-tab', '');
      node.append(icon(one.icon), el('span', '', one.label, one.count !== undefined && el('b', '', ` ${one.count}`)), ...(one.state ? [el('span', `obr-pin ${one.state}`, one.pin ?? '!')] : []));
      node.setAttribute('role', 'tab');
      node.setAttribute('aria-selected', String(one.key === current));
      node.dataset.tab = one.key;
      if (one.title) node.title = one.title;
      node.addEventListener('keydown', (event) => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const next = tabs[(tabs.indexOf(one) + step + tabs.length) % tabs.length].key;
        pick(next);
        /** @type {HTMLElement | null | undefined} */ (panel?.querySelector(`.obr-tab[data-tab="${next}"]`))?.focus();
      });
      bar.append(node);
    }
    return bar;
  }

  const pencil = document.createElement('canvas').getContext('2d');
  /** The colour a line has in the data as #rrggbb; '' = none, or not a colour. @param {Tags} tags */
  function colourOf(tags) {
    if (!pencil || !tags.colour || !CSS.supports('color', tags.colour)) return '';
    pencil.fillStyle = '#000000';
    pencil.fillStyle = tags.colour;
    const found = String(pencil.fillStyle);
    return /^#[0-9a-f]{6}$/i.test(found) ? found : '';
  }
  /** Has everything inside use the colour of the line. @param {HTMLElement} node @param {Tags} tags */
  function paint(node, tags) {
    const colour = colourOf(tags) || '#2f6fdf';
    node.style.setProperty('--route', colour);
    node.style.setProperty('--ink', inkOn(colour));
    node.style.setProperty('--band', `color-mix(in srgb, ${colour} 78%, #ffffff)`);
    return node;
  }
  /** The number of a line as its sign. @param {Tags} tags */
  const badge = (tags) => { const node = paint(el('span', 'obr-badge', tags.ref || '–'), tags); node.title = `${text().modes[/** @type {'bus'} */ (tags.route)] ?? tags.route} ${tags.ref || ''}`.trim(); return node; };

  /** Makes a row usable by keyboard too. @param {HTMLElement} node @param {(event: MouseEvent | KeyboardEvent) => void} action */
  function clickable(node, action) {
    node.tabIndex = 0;
    node.setAttribute('role', 'button');
    node.addEventListener('click', action);
    node.addEventListener('keydown', (event) => {
      if (event.target !== node || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault(); event.stopPropagation(); action(event);
    });
    return node;
  }

  const nameOf = (/** @type {Item} */ x) => (x.way ? x.way.tags.name || x.way.tags.ref || x.way.tags.highway || x.way.tags.railway || text().unnamed : text().notLoaded);
  /** Different names once each, shortened. @param {Item[]} items */
  const namesOf = (items) => { const all = [...new Set(items.map(nameOf))]; return all.slice(0, 3).join(', ') + (all.length > 3 ? ' …' : ''); };

  /** What is wrong, and what to think of. @param {Finding} f */
  const wordsFor = (f) => WORDS[settings.lang === 'de' ? 'de' : 'en'][f.kind](...f.args);
  /** Number of the rule, leading to its description. @param {string} rule */
  function ruleLink(rule) {
    const german = settings.lang === 'de', link = /** @type {HTMLAnchorElement} */ (el('a', 'obr-rule', rule));
    link.href = `https://github.com/WizoneDE/osm-bus-relation/wiki/${german ? 'Regelwerk' : 'Rule-Set'}#${rule.toLowerCase()}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = text().ruleTip;
    return link;
  }

  /** @param {Analysis} a @param {string} [good] */
  function stateText(a, good = text().clean) {
    const t = text();
    if (a.net) return marksForNet({ net: a.net, missing: true, far: 0, tags: 0, master: 0, near: 0 }).filter((m) => m.count).map((m) => t.markBad[m.key](m.count)).join(', ') || good;
    return [a.gaps.length && t.gaps(a.gaps.length), a.wrong.length && t.wrong(a.wrong.length)].filter(Boolean).join(', ') || good;
  }

  /** Shows a short message at the bottom. @param {string} message */
  function say(message) { view.message = message; render(); }

  // --- Data for the panel -------------------------------------------------------

  /** Reads the opened relation again and works out halts and suggestions. */
  function readOpen() {
    const graph = context.graph();
    const relation = view.id && graph.hasEntity(view.id);
    if (!relation || !isRoute(relation.tags)) { view.id = null; open = null; return; }
    const route = readRoute(graph, relation);
    const { items, analysis } = route;
    const lines = linesOf(route), halts = haltsIn(route, lines);
    let walked = 0;
    const middle = lines.map((line) => { let len = 0; line.forEach((p, i) => { if (i) len += distance(line[i - 1], p); }); walked += len; return walked - len / 2; });
    // Without an order, stops do not divide the ways into sections.
    const cuts = route.old ? [] : halts.map((halt, i) => ({ halt, number: i + 1, cut: halt.metres < middle[halt.at] ? halt.at : halt.at + 1 }))
      .filter((c) => c.halt.at >= 0).sort((a, b) => a.cut - b.cut || a.number - b.number);
    // Short pieces next to a gap are the ones that probably stand in the wrong place.
    const longest = Math.max(0, ...analysis.runs.map((r) => r.to - r.from));
    /** @type {Set<number>} */ const stray = new Set(analysis.net?.problems.flatMap((p) => p.at));
    if (analysis.runs.length > 1) for (const r of analysis.runs) if (r.to - r.from < SHORT_RUN && r.to - r.from < longest) for (let i = r.from; i <= r.to; i++) stray.add(i);
    const same = open?.route === route ? open : null;
    // Other relations and the surroundings matter here too, so any change of the data counts.
    const state = dataState();
    const network = { waysAt: networkOf(route), lengthOf };
    const ideas = route.missing ? [] : route.old ? (same?.state === state ? same.ideas : suggestNet(items, route.road, analysis, network)) : same?.ideas ?? suggest(items, route.road, network);
    open = { route, halts, cuts, stray, state, checks: same?.state === state ? same.checks : checksOf(route, halts), ideas };
    if (!same) view.picked.clear();
  }

  /** The way back, compared with the opened route. */
  function readBack() {
    if (!open) return null;
    if (back && back.state === open.state && back.id === view.other) return back;
    const { route, halts } = open, list = countersOf(route), other = list.find((r) => r.relation.id === view.other) ?? list[0] ?? null;
    back = { state: open.state, id: view.other, list, other, sections: [], shared: 0, onlyHere: [], onlyThere: [] };
    if (!other || other.missing || route.missing) return back;
    const { sections, shared } = compareDrives(driveIn(route), driveIn(other));
    const names = (/** @type {Halt[]} */ hs) => [...new Set(hs.map((h) => h.name).filter(Boolean))];
    const here = names(halts), there = names(haltsIn(other, linesOf(other)));
    Object.assign(back, { sections, shared, onlyHere: here.filter((n) => !there.some((m) => sameStop(m, n))), onlyThere: there.filter((n) => !here.some((m) => sameStop(m, n))) });
    return back;
  }

  // --- Watching the edits -----------------------------------------------------------

  /** Routes in the notice, and those the mapper has already put aside. @type {{ shown: string[], aside: Set<string> }} */
  const alert = { shown: [], aside: new Set() };
  /** @type {ReturnType<typeof setTimeout> | undefined} */ let alertTimer;

  /** Routes this session has broken. @returns {Route[]} */
  function harmedRoutes() {
    if (!context.history().hasChanges()) return [];
    const graph = context.graph();
    return [...new Set(touched())].filter((r) => isRoute(r.tags)).map((r) => readRoute(graph, r)).filter(isWorse);
  }

  /** Takes repaired routes out of the notice at once, but adds new ones only after a pause. */
  function watch() {
    clearTimeout(alertTimer);
    const harmed = settings.watch ? harmedRoutes().map((r) => r.relation.id) : [];
    alert.shown = alert.shown.filter((id) => harmed.includes(id));
    for (const id of alert.aside) if (!harmed.includes(id)) alert.aside.delete(id);
    if (!harmed.some((id) => !alert.shown.includes(id) && !alert.aside.has(id))) return;
    alertTimer = setTimeout(() => {
      // In the middle of drawing or moving; iD's next mode asks again.
      if (!/^(browse|select)$/.test(context.mode()?.id ?? '') || dragging) return;
      alert.shown = harmed.filter((id) => !alert.aside.has(id));
      render();
    }, 1200);
  }

  function renderAlert() {
    const t = text(), list = view.saving ? [] : alert.shown.filter((id) => id !== view.id).map((id) => context.graph().hasEntity(id)).filter(Boolean);
    if (!list.length) return null;
    const box = el('div', 'obr-box bad obr-alert', el('div', 'obr-line', el('b', 'obr-main', t.harmed(list.length)), iconButton('close', t.dismiss, () => { for (const id of alert.shown) alert.aside.add(id); alert.shown = []; render(); })),
      el('div', 'obr-line', ...list.slice(0, 8).map((r) => { const go = button(refOf(r), () => { frame.collapsed = false; openRoute(r.id); }, 'main', r.tags.name || ''); go.prepend(icon(classOf(r.tags.route))); return go; }), list.length > 8 && `+${list.length - 8}`));
    box.setAttribute('role', 'status');
    return box;
  }

  /** @type {ReturnType<typeof setTimeout> | undefined} */ let pending;
  /** Reads everything again and redraws, at most a few times per second. */
  function refresh() {
    clearTimeout(pending);
    pending = setTimeout(() => {
      if (dragging) { refresh(); return; }
      if (settings.enabled) { readOpen(); watch(); }
      if (!settings.enabled || !settings.convert) helper?.close();
      const now = context.selectedIDs().join();
      const changed = now !== selection;
      selection = now;
      if (changed) focusSelection();
      render();
      if (changed && open) revealSelection();
      helper?.refresh();
    }, 150);
  }

  /** @param {string | null} id */
  function openRoute(id) {
    view.id = id; view.picked.clear(); view.open.clear(); view.message = ''; view.tab = 'ways'; view.other = null; open = null; back = null;
    readOpen();
    render();
    if (scroller) scroller.scrollTop = 0;
    if (open) revealSelection();
  }

  /** Shows what belongs to the stop selected in iD. */
  function focusSelection() {
    const ids = context.selectedIDs(), e = ids.length === 1 && context.graph().hasEntity(ids[0]);
    if (e && (roleFor(e.tags) || facilityOf(e.tags))) { view.focus = e.id; view.chosen = false; }
    else if (!view.chosen || e) view.focus = '';
  }

  /** What is to be shown for the focus: the halts of the opened route it belongs to, else all waiting places. @returns {{ sites: Site[], halts: number[] }} */
  function focused() {
    if (!view.focus || !context.graph().hasEntity(view.focus)) return { sites: [], halts: [] };
    const sites = sitesAt(view.focus), own = open?.checks.sites ?? [];
    const halts = own.flatMap((s, i) => (s && (sites.includes(s) || s.side.platforms.some((p) => p.id === view.focus) || s.links.some((l) => l.thing.id === view.focus && l.certainty !== 'unclear')) ? [i] : []));
    // A stop position or shelter shared by both directions: the opened route decides.
    return halts.length ? { sites: halts.map((i) => /** @type {Site} */ (own[i])), halts } : { sites, halts };
  }

  /** Scrolls to the halt whose belongings are shown. */
  function revealFocus() {
    const [at] = focused().halts, row = /** @type {HTMLElement | null} */ (scroller?.querySelector(`.obr-halt[data-at="${at}"]`) ?? null);
    if (row && scroller) scroller.scrollTop = Math.max(0, row.offsetTop - 40);
  }

  /** Scrolls to the way that is selected in iD. */
  function revealSelection() {
    if (view.tab === 'halts' && !view.chosen && view.focus) {
      revealFocus();
    }
    const index = open?.route.items.findIndex((x) => context.selectedIDs().includes(x.member.id)) ?? -1;
    if (index >= 0 && view.tab === 'ways') reveal(index);
  }

  /** Opens the section of a way and scrolls to it. @param {number} index */
  function reveal(index) {
    const section = sectionsOf().find((s) => index >= s.from && index < s.to);
    if (section && !isOpen(section)) { view.open.set(section.id, true); render(); }
    const row = /** @type {HTMLElement | null} */ (scroller?.querySelector(`.obr-row[data-at="${index}"]`) ?? null);
    if (row && scroller) scroller.scrollTop = Math.max(0, row.offsetTop - scroller.clientHeight / 2);
  }

  // --- Changes ------------------------------------------------------------------

  /** Stores a new order of the ways and keeps the moved ones selected. @param {Item[]} order @param {string} note @param {Set<number>} [keep] */
  function applyOrder(order, note, keep) {
    if (!open || open.route.missing) return;
    const { route } = open;
    if (!edit(route.relation, { members: withWays(route.relation.members, order.map((x) => x.member), (m) => isRouteWay(m) && !route.roleless.has(m)) }, note)) return;
    readOpen();
    view.message = '';
    if (keep) order.forEach((x, i) => { if (keep.has(x.key)) view.picked.add(i); });
    const first = Math.min(...view.picked);
    render();
    if (Number.isFinite(first)) reveal(first);
  }

  /** @param {number} at */
  function movePicked(at) {
    if (!open || !view.picked.size) return;
    const { route } = open;
    const { order } = moveTo(route.items, view.picked, at, route.road);
    if (keysOf(order) === keysOf(route.items)) return;
    applyOrder(order, text().nMoved(refOf(route.relation), view.picked.size), new Set(view.picked));
  }

  function movePickedToBest() {
    if (!open) return;
    const { items, road, analysis } = open.route;
    let best = analysis.cost, place = -1;
    for (let at = 0; at <= items.length; at++) {
      const { after } = moveTo(items, view.picked, at, road);
      if (after.cost < best) { best = after.cost; place = at; }
    }
    if (place < 0) say(text().bestNone); else movePicked(place);
  }

  /** @param {Halt[]} halts */
  function applyHalts(halts) {
    if (!open || open.route.missing) return;
    const { route } = open;
    if (edit(route.relation, { members: withStops(route.relation.members, halts.flatMap((h) => h.members)) }, text().nHalts(refOf(route.relation)))) { readOpen(); say(''); }
  }

  function applyRoles() {
    if (!open || open.route.missing) return;
    const { route } = open, graph = context.graph();
    const spot = (/** @type {Member} */ m) => { const e = graph.hasEntity(m.id); return { name: e?.tags.name, points: e?.loc ? [e.loc] : e?.nodes ? lineOf(e) : [] }; };
    const members = withRoles(route.relation.members, (m) => (route.roleless.has(m) ? roleFor(graph.entity(m.id).tags) : null), (m, others) => {
      const own = spot(m);
      /** @type {Member | null} */ let best = null;
      let least = 120;
      for (const other of others) {
        const { name, points } = spot(other);
        if (name && own.name && name !== own.name) continue;
        // Behind the last member of the halt: with equal distance the later one wins.
        for (const p of points) for (const q of own.points) { const d = distance(p, q); if (d <= least) { least = d; best = other; } }
      }
      return best;
    });
    if (edit(route.relation, { members }, text().nRoles(refOf(route.relation)))) { readOpen(); say(''); }
  }

  /** @param {Relation} relation @param {Tags} change */
  function applyTags(relation, change) {
    if (edit(relation, { tags: { ...relation.tags, ...change } }, text().nTags(refOf(relation)))) { readOpen(); say(''); }
  }

  /** @param {NewHalt} halt */
  function applyNewHalt(halt) {
    if (!open || open.route.missing) return;
    const { relation } = open.route, { members } = relation;
    if (edit(relation, { members: [...members.slice(0, halt.index), ...halt.members, ...members.slice(halt.index)] }, text().nNewHalt(refOf(relation)))) { readOpen(); say(''); }
  }

  /** @param {Thing[]} platforms @param {Tags} change @param {string} name  Changes tags of the pole and the platform together, where they say something else. */
  function applyStopTags(platforms, change, name) {
    const graph = context.graph(), list = platforms.map((p) => graph.hasEntity(p.id)).filter((e) => e && Object.keys(change).some((k) => e.tags[k] && e.tags[k] !== change[k]));
    if (list.length && edit(list, { tags: change }, text().nStopTags(name))) { readOpen(); say(''); }
  }

  /** @param {AreaFinding} found */
  function applyArea(found) {
    const area = context.graph().hasEntity(found.area);
    if (area && edit(area, { members: [...area.members, ...found.members] }, text().nArea(found.name))) { readOpen(); say(''); }
  }

  /** Has iD fetch an object together with all relations it is part of. @param {string} id @returns {Promise<boolean>} */
  const loadParents = (id) => new Promise((resolve) => {
    // Two answers: the object itself, and its relations.
    let answers = 0;
    const timer = setTimeout(() => resolve(false), 15000);
    context.loadEntity(id, (/** @type {any} */ error) => { if (error || ++answers === 2) { clearTimeout(timer); resolve(!error); } });
  });

  /** Creates a stop_area, but first asks the server whether one of the members is in one already. @param {Site} site */
  async function createArea(site) {
    const t = text(), id = site.side.platforms[0].id;
    /** @param {AreaFinding | null | undefined} a */
    const listOf = (a) => (a?.kind === 'none' ? a.members.map((m) => `${m.role} ${m.id}`).join() : '');
    const wanted = listOf(site.area);
    if (view.seeking || !wanted || !site.area) return;
    view.seeking = true;
    say(t.aSearching);
    let good = true;
    // Objects drawn in this session (negative numbers) are not on the server yet.
    for (const m of site.area.members) if (good && !m.id.includes('-')) good = await loadParents(m.id);
    view.seeking = false;
    if (!settings.enabled) return;
    loads++;
    readOpen();
    if (!good) { say(t.aNoSearch); return; }
    const now = sitesAt(id).find((s) => s.side.platforms.some((p) => p.id === id))?.area;
    if (now?.kind !== 'none') { say(t.aExists); return; }
    if (listOf(now) !== wanted) { say(t.aChanged); return; }
    if (edit(null, { tags: { type: 'public_transport', public_transport: 'stop_area', name: now.name }, members: now.members }, t.nNewArea(now.name))) { readOpen(); say(''); }
  }

  /** @param {Relation} master @param {string} id */
  function applyVariant(master, id) {
    if (edit(master, { members: [...master.members, { id, type: 'relation', role: '' }] }, text().nMaster(refOf(master)))) { readOpen(); say(''); }
  }

  /** @param {Finding} f */
  function applyFinding(f) {
    if (!open || !f.fix) return;
    const { relation, items } = open.route, t = text();
    if ('tags' in f.fix) { applyTags(relation, f.fix.tags); return; }
    if ('order' in f.fix) { applyOrder(f.fix.order, t.nWays(refOf(relation)), new Set(f.fix.order.filter((x) => !items.includes(x)).map((x) => x.key))); return; }
    if (edit(relation, { members: f.fix.members }, (f.rule === 'W08' ? t.nWayRoles : t.nRoles)(refOf(relation)))) refresh();
  }

  /** @param {Suggestion} idea */
  function applyIdea(idea) {
    if (!open) return;
    const t = text(), ref = refOf(open.route.relation);
    const note = idea.kind === 'move' ? t.nMoved(ref, idea.moved.length) : idea.kind === 'remove' ? t.nRemoved(ref) : t.nWays(ref);
    applyOrder(idea.order, note, new Set([...idea.moved, ...idea.added].map((x) => x.key)));
  }

  // --- Assistant for version 2 (migrate.js) ------------------------------------------

  /** @type {null | { begin: (r: Relation) => void, refresh: () => void, close: () => void, isOpen: () => boolean }} */ let helper = null;

  /** Turn restrictions of a single junction, as a question: is this turn forbidden? @param {Relation} relation */
  function forbiddenTurns(relation) {
    const no = new Set(), /** @type {Map<string, Set<string>>} */ only = new Map(), graph = context.graph();
    if (!ROAD_ROUTES.has(relation.tags.route)) return () => false;
    for (const r of allRelations()) {
      const found = /^restriction/.test(r.tags.type || '') && restrictionFor(r, relation.tags.route);
      if (!found || found.sometimes || !found.node || found.ways.length) continue;
      const { node } = found;
      if (!found.value.startsWith('no_') && ![...found.to].every((id) => graph.hasEntity(id)?.nodes.includes(node))) continue;
      for (const from of found.from) {
        if (found.value.startsWith('no_')) for (const to of found.to) no.add(`${from} ${node} ${to}`);
        else only.set(`${from} ${node}`, found.to);
      }
    }
    return (/** @type {string} */ from, /** @type {string} */ node, /** @type {string} */ to) => no.has(`${from} ${node} ${to}`) || only.get(`${from} ${node}`)?.has(to) === false;
  }

  /** A draft as a route, for the same checks as any other. @param {Relation} r @returns {Route} */
  const draftRoute = (r) => readRoute(context.graph(), r);

  /** Halts beside the drive, on its side of the road, in driving order. @param {Relation} old @param {Member[]} ways */
  function stopsAlong(old, ways) {
    const route = draftRoute({ id: old.id, tags: { ...old.tags, 'public_transport:version': '2' }, members: ways }), { items, road, analysis } = route;
    const before = new Set(old.members.map((m) => m.id)), ref = old.tags.ref || '', graph = context.graph();
    // What the old relation lists is not judged by route_ref.
    const candidates = candidatesFor(route).map((c) => (before.has(c.id) ? { ...c, refs: [], used: c.used + 100 } : c));
    const found = missingHalts([], [], { items, passes: analysis.passes, lines: linesOf(route), road }, candidates, sideOfPlatforms(route) || -1, ref);
    return found.map(({ members, name, metres }) => {
      const listed = members.some((m) => before.has(m.id));
      const signed = !!ref && members.some((m) => (graph.entity(m.id).tags.route_ref || '').split(/[;,]/).some((/** @type {string} */ x) => x.trim() === ref));
      return { members, name, metres, on: listed || signed, source: listed ? 'old' : 'map' };
    });
  }

  /** Everything that is wrong with a relation of version 2, in words. @param {Relation} r @param {boolean} draft  Not in the data yet: its master and further stops are not judged */
  function verdictOf(r, draft) {
    const t = text(), route = draftRoute(r), { items, analysis } = route, lines = linesOf(route), halts = haltsIn(route, lines), checks = checksOf(route, halts);
    /** @type {Array<{ level: 'bad' | 'warn', text: string, points: Point[] }>} */ const findings = [];
    const add = (/** @type {'bad' | 'warn'} */ level, /** @type {string} */ words, /** @type {Point[]} */ points = []) => { findings.push({ level, text: words, points }); };
    if (route.missing) add('bad', t.missing(route.missing, r.members.length));
    for (const i of analysis.gaps) add('bad', t.fGap(nameOf(items[i - 1]), nameOf(items[i])), [lines[i - 1][lines[i - 1].length - 1], lines[i][0]].filter(Boolean));
    for (const i of analysis.wrong) add('bad', t.fWrong(nameOf(items[i])), lines[i]);
    for (const halt of halts) {
      const points = halt.members.flatMap((m) => placeOf(m.id));
      if (halt.misplaced && !analysis.gaps.length) add('bad', t.fOrder(halt.name || t.unnamed), points);
      if (halt.far) add('bad', t.fFar(halt.name || t.unnamed), points);
    }
    for (const ban of checks.bans) {
      const [, kind, turn] = /^(no|only)_(.+)$/.exec(ban.value) ?? [], words = t.turn[/** @type {keyof typeof t.turn} */ (turn)];
      add(ban.sometimes ? 'warn' : 'bad', `${(kind === 'no' ? t.banNo : t.banOnly)(nameOf(items[ban.at]), nameOf(items[ban.to]), words)} ${ban.sometimes ? t.banTimed : t.banWhy}`, pointsOf(items.slice(ban.at, ban.to + 1)));
    }
    for (const f of checks.tags) add('warn', f.kind === 'fromDiffers' || f.kind === 'toDiffers' || f.kind === 'swapped' ? t[f.kind](f.value, f.halt) : t[f.kind]);
    for (const f of checks.more) if (f.level !== 'info' && !(draft && f.rule.startsWith('M'))) add(f.level === 'error' ? 'bad' : 'warn', wordsFor(f).join(' '), [...pointsOf(f.at.map((i) => items[i])), ...f.ids.flatMap(placeOf)]);
    if (!draft) {
      for (const f of checks.master) {
        add('warn', f.kind === 'tag' ? t.mTag(f.key, f.own, f.value, f.route === r.id ? t.mThis : f.route) : f.kind === 'variant' ? (f.route === r.id ? t.mSelf(f.master) : t.mVariant(f.route)) : f.kind === 'noMaster' ? t.mNone(f.routes.length) : f.kind === 'noRef' ? t.mNoRef : t.mOneWay);
      }
    }
    return { analysis, findings, notes: checks.notes, misplaced: new Set(halts.filter((h) => h.misplaced).map((h) => h.members[0].id)), lines };
  }

  /**
   * Puts the drafts into the data, as one step: the old relation becomes the first of them and so keeps its history.
   * @param {Relation} old @param {Array<{ tags: Tags, members: Member[] }>} drives @param {Relation | Tags} master @param {string} note @returns {{ ids: string[], master: string } | null}
   */
  function applyMigration(old, drives, master, note) {
    const present = /** @type {Relation | null} */ (typeof master.id === 'string' && master.members ? master : null);
    if (!mayEdit(present ? [old, present] : [old])) return null;
    // Only tags and members: a draft carries the id of the old relation.
    const plain = drives.map(({ tags, members }) => ({ tags, members })), [first, ...rest] = plain, fresh = rest.map((d) => new iD.osmRelation(d)), ids = [old.id, ...fresh.map((r) => /** @type {string} */ (r.id))];
    const variants = ids.map((id) => ({ id, type: 'relation', role: '' }));
    const top = present ? null : new iD.osmRelation({ tags: master, members: variants });
    context.perform((/** @type {any} */ graph) => {
      let g = graph.replace(graph.entity(old.id).update(first));
      for (const r of fresh) g = g.replace(r);
      return g.replace(present ? graph.entity(present.id).update({ members: [...present.members, ...variants.filter((v) => !present.members.some((m) => m.id === v.id))] }) : top);
    }, note);
    // What is in the data now must be what the drafts said, each in a relation of its own.
    const graph = context.graph(), topId = present ? present.id : top.id, same = (/** @type {Member[]} */ a, /** @type {Member[]} */ b) => a.length === b.length && a.every((m, i) => m.id === b[i].id && m.role === b[i].role);
    if (new Set(ids).size !== drives.length || !ids.every((id, i) => same(graph.entity(id).members, plain[i].members) && ids.filter((x) => x === id).length === 1 && graph.entity(topId).members.some((/** @type {Member} */ m) => m.id === id))) {
      context.undo();
      say(text().notApplied);
      return null;
    }
    return { ids, master: topId };
  }

  /** What the assistant may know and do. */
  const helperApi = () => {
    /** @type {{ graph: any, loads: number, token: object }} */ let last = { graph: null, loads: -1, token: {} };
    return {
      language: () => settings.lang, graph: () => context.graph(), icon, el, button, clickable, nameOf, lineOf, lengthOf, placeOf,
      state: () => { const graph = context.graph(); if (last.graph !== graph || last.loads !== loads) last = { graph, loads, token: {} }; return last.token; },
      isWay: (/** @type {Member} */ m) => isRouteWay(m) && !roleFor(context.graph().hasEntity(m.id)?.tags ?? {}), isStop: (/** @type {Member} */ m) => m.type !== 'relation' && (isStopRole(m.role) || !!roleFor(context.graph().hasEntity(m.id)?.tags ?? {})), stopRole: roleFor,
      roads: (/** @type {Relation} */ r) => { const road = roadOf(r.tags); return { road, waysAt: networkOf(/** @type {Route} */ ({ relation: r, road })), forbidden: forbiddenTurns(r) }; },
      stopsAlong, check: verdictOf,
      along: (/** @type {Relation} */ r, /** @type {Point[]} */ points) => {
        let best = { distance: Infinity, along: 0 }, total = 0;
        for (const line of linesOf(draftRoute(r))) { for (const p of points) { const n = nearest(p, line); if (n.distance < best.distance) best = { distance: n.distance, along: total + n.along }; } total += lineLength(line); }
        return best.along;
      },
      placesCalled: (/** @type {string} */ name) => {
        /** @type {Point[]} */ const list = [], graph = context.graph();
        for (const id in graph.entities) {
          const e = id[0] === 'n' && graph.hasEntity(id);
          if (e?.loc && e.tags.name && (roleFor(e.tags) || e.tags.place || e.tags.railway) && sameStop(e.tags.name, name)) list.push(e.loc);
        }
        return list;
      },
      masterOf: (/** @type {Relation} */ r) => context.graph().parentRelations(context.graph().hasEntity(r.id) || r).find((/** @type {Relation} */ m) => m.tags.type === 'route_master') ?? null,
      near: (/** @type {Point} */ a, /** @type {Point} */ b) => context.history().intersects(iD.geoExtent([Math.min(a[0], b[0]), Math.min(a[1], b[1])], [Math.max(a[0], b[0]), Math.max(a[1], b[1])])).filter((/** @type {any} */ e) => e.type === 'way' && (DRIVABLE.test(e.tags.highway || '') || RAIL_ROUTES.has(e.tags.railway) || e.tags.railway === 'rail')),
      show: (/** @type {Point[]} */ points) => showOnMap(points), selected: () => (context.selectedIDs().length === 1 && context.graph().hasEntity(context.selectedIDs()[0])) || null,
      moveTo: (/** @type {Item[]} */ items, /** @type {Set<number>} */ keys, /** @type {number} */ at, /** @type {Road} */ road) => moveTo(items, keys, at, road).order,
      placeNew: (/** @type {Item[]} */ items, /** @type {Item} */ item, /** @type {Road} */ road) => placeNew(items, item, road).order,
      split: (/** @type {Array<{ node: string, ways: string[] }>} */ spots) => {
        view.message = '';
        if (!mayEdit([])) return false;
        // One action after the other: a way may have to be split twice, and its second half has a new id.
        const actions = spots.map(({ node, ways }) => (/** @type {any} */ graph) => {
          const through = graph.parentWays(graph.entity(node)).filter((/** @type {Way} */ w) => w.nodes[0] !== node && w.nodes[w.nodes.length - 1] !== node).map((/** @type {Way} */ w) => w.id);
          // Only the ways of the gap, or what an earlier step has made of them.
          const mine = through.filter((/** @type {string} */ id) => ways.includes(id) || !context.graph().hasEntity(id));
          const action = iD.actionSplit([node]).limitWays(mine);
          return mine.length && !action.disabled(graph) ? action(graph) : graph;
        });
        const before = context.graph();
        context.perform(...actions, text().nSplit);
        if (context.graph() === before) { context.pop(); return false; }
        return true;
      },
      tilesLeft: () => (open && !open.route.missing ? unloadedPlaces(open.route).length : 0), isLoading: () => !!surrounding, load: () => { if (view.id) { loadSurroundings(view.id); helper?.refresh(); } },
      apply: applyMigration, undo: () => { if (context.mode()?.id !== 'save') context.undo(); }, message: () => view.message,
      openRoute: (/** @type {string} */ id) => { frame.collapsed = false; openRoute(id); },
    };
  };

  // --- Map ----------------------------------------------------------------------

  /** Moves the map only if the place is outside of it. @param {Point[]} points @param {boolean} [whole]  Fit everything. */
  function showOnMap(points, whole) {
    if (!points.length) return;
    const lon = points.map((p) => p[0]), lat = points.map((p) => p[1]);
    const extent = iD.geoExtent([Math.min(...lon), Math.min(...lat)], [Math.max(...lon), Math.max(...lat)]);
    const map = context.map(), surface = context.surfaceRect(), box = panel?.getBoundingClientRect();
    const covered = (/** @type {Point} */ p) => {
      const [x, y] = context.projection(p);
      return !!box && x + surface.left > box.left && x + surface.left < box.right && y + surface.top > box.top && y + surface.top < box.bottom;
    };
    if (!whole && map.trimmedExtent().contains(extent) && !points.some(covered)) return;
    const fit = map.trimmedExtentZoom(extent);
    // Not below the zoom at which iD can edit, unless the whole route is wanted.
    const zoom = whole ? Math.min(fit, 19) - 0.5 : Math.max(16.1, Math.min(fit, 19, Math.max(17, map.zoom())));
    // Centre on the part of the map beside the panel.
    const center = extent.center();
    if (box && box.width < surface.width * 0.6) {
      const left = box.left + box.width / 2 < surface.left + surface.width / 2;
      center[0] += (left ? -1 : 1) * box.width / 2 * 360 / (256 * 2 ** zoom);
    }
    map.centerZoomEase(center, zoom);
  }

  /** @param {Item[]} items */
  const pointsOf = (items) => items.flatMap((x) => (x.way ? lineOf(x.way) : []));

  const SVG_NS = 'http://www.w3.org/2000/svg';
  /** @type {SVGGElement | null} */ let layer = null;
  /** @param {string} name @param {Record<string, string | number>} attrs @param {string} [content] */
  function svg(name, attrs, content) {
    const node = document.createElementNS(SVG_NS, name);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    if (content) node.textContent = content;
    return node;
  }

  /** @type {number} */ let hovered = -1;

  /** Draws the opened route on top of iD's map. */
  function draw() {
    const host = document.querySelector('.main-map svg.surface');
    if (!host) return;
    const { sites } = settings.links && view.line && settings.enabled ? focused() : { sites: [] }, route = settings.line && view.line && settings.enabled ? open : null;
    if (!route && !sites.length) { layer?.remove(); return; }
    layer ??= /** @type {SVGGElement} */ (svg('g', { class: 'obr-map', 'pointer-events': 'none' }));
    // iD removes its own layers when zoomed out; this one lives beside them, always on top.
    if (host.lastElementChild !== layer) host.append(layer);
    const at = (/** @type {Point} */ p) => /** @type {Point} */ (context.projection(p));
    const [width, height] = context.map().dimensions();
    /** @type {Node[]} */ const under = [], /** @type {Node[]} */ lines = [], /** @type {Node[]} */ marks = [];
    if (route) drawRoute(route);
    for (const site of sites) drawSite(site);
    layer.replaceChildren(...under, ...lines, ...marks);

    /** Dashed lines from the platform to everything that belongs to it. @param {Site} site */
    function drawSite(site) {
      const { side } = site, links = site.links.filter((l) => l.why !== 'whole');
      const middle = (/** @type {Thing} */ { points }) => { const all = points.map(at); return /** @type {Point} */ ([all.reduce((sum, p) => sum + p[0], 0) / all.length, all.reduce((sum, p) => sum + p[1], 0) / all.length]); };
      const pole = side.platforms.find((p) => p.points.length === 1) ?? side.platforms[0], [x, y] = middle(pole);
      if (x < -300 || y < -300 || x > width + 300 || y > height + 300) return;
      const named = context.map().zoom() >= 18, t = text();
      // Outline and pole are one waiting place.
      for (const p of side.platforms) if (p !== pole || p.points.length > 1) lines.push(svg('path', { class: 'place', d: `M${p.points.map((q) => at(q).map((v) => v.toFixed(1)).join(' ')).join('L')}` }));
      for (const p of side.shared) lines.push(svg('path', { class: 'place shared', d: `M${p.points.map((q) => at(q).map((v) => v.toFixed(1)).join(' ')).join('L')}` }));
      for (const link of links) {
        const [ex, ey] = link.kind === 'sidewalk' ? at(link.line[1]) : middle(link.thing);
        const name = `link ${link.certainty}`, d = `M${x.toFixed(1)} ${y.toFixed(1)}L${ex.toFixed(1)} ${ey.toFixed(1)}`;
        lines.push(svg('path', { class: 'link back', d }), svg('path', { class: name, d }));
        marks.push(svg('circle', { class: `target ${link.certainty}`, cx: ex, cy: ey, r: 5 }));
        if (named) marks.push(svg('text', { class: 'label', x: ex, y: ey - 13 }, `${link.kind === 'other' ? link.thing.tags.name || t.things.other : t.things[link.kind]}${link.certainty === 'sure' ? '' : ' ?'}`));
      }
      marks.push(svg('circle', { class: 'anchor', cx: x, cy: y, r: 6 }));
    }

    /** @param {NonNullable<typeof open>} shown */
    function drawRoute({ route: { items, analysis, old, road }, halts, stray, ideas, checks }) {
      /** @param {Way} way @param {string} name @param {Pass} [pass] */
      const addWay = (way, name, pass) => {
        const points = lineOf(way).map(at);
        if (points.length < 2 || points.every(([x]) => x < -200) || points.every(([x]) => x > width + 200) || points.every(([, y]) => y < -200) || points.every(([, y]) => y > height + 200)) return;
        const d = `M${points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}`;
        under.push(svg('path', { d, class: name.includes('fork') ? 'casing fork' : 'casing' }));
        lines.push(svg('path', { d, class: `way ${name}` }));
        if (!pass || pass.ring) return;
        // Small arrow in the middle, in driving direction.
        if (pass.enter !== way.nodes[0]) points.reverse();
        const lengths = points.map((p, i) => (i ? Math.hypot(p[0] - points[i - 1][0], p[1] - points[i - 1][1]) : 0));
        const total = lengths.reduce((a, b) => a + b, 0);
        if (total < 45) return;
        let i = 1, left = total / 2;
        while (i < points.length - 1 && left > lengths[i]) left -= lengths[i++];
        const [a, b] = [points[i - 1], points[i]], f = left / (lengths[i] || 1);
        const angle = Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI;
        marks.push(svg('path', { class: 'arrow', d: 'M-3 -4L3 0L-3 4', transform: `translate(${a[0] + (b[0] - a[0]) * f} ${a[1] + (b[1] - a[1]) * f}) rotate(${angle})` }));
      };
      const compared = view.tab === 'compare' ? readBack() : null;
      /** Ways on which the two directions differ for no visible reason. @param {'own' | 'other'} side */
      const forked = (side) => new Set((compared?.sections ?? []).flatMap((f) => { const run = f[side]; return run && f.kind === 'differs' ? Array.from({ length: run.to - run.from + 1 }, (_x, k) => run.from + k) : []; }));
      const [forkHere, forkThere] = [forked('own'), forked('other')];
      if (compared?.other) {
        const { items: theirs, analysis: { passes } } = compared.other, mine = new Set(items.map((x) => x.member.id));
        theirs.forEach((x, i) => { if (x.way && !mine.has(x.member.id)) addWay(x.way, forkThere.has(i) ? 'other fork' : 'other', passes[i]); });
      }
      /** In the older scheme a road is used both ways, unless it is a oneway. @param {Way} way */
      const arrow = (way) => { const allowed = directions(way.tags, road); return !old || allowed.forward !== allowed.backward; };
      items.forEach((x, i) => {
        if (x.way) addWay(x.way, [forkHere.has(i) && 'fork', stray.has(i) && 'stray', analysis.passes[i].wrong && 'wrong', view.picked.has(x.key) && 'picked', hovered === x.key && 'hover'].filter(Boolean).join(' '), arrow(x.way) ? analysis.passes[i] : undefined);
      });
      for (const x of ideas[0]?.added ?? []) if (x.way) addWay(x.way, 'idea');
      for (const i of analysis.gaps) {
        const [a, b] = gapEnds(i);
        if (!a || !b) continue;
        const [p, q] = [at(a), at(b)];
        marks.push(svg('line', { class: 'gap', x1: p[0], y1: p[1], x2: q[0], y2: q[1] }), ...[p, q].map(([cx, cy]) => svg('circle', { class: 'end', cx, cy, r: 5 })));
      }
      const spot = (/** @type {Point | undefined} */ loc, /** @type {string} */ name, /** @type {number} */ radius) => {
        if (!loc) return;
        const [cx, cy] = at(loc);
        if (cx > -20 && cy > -20 && cx < width + 20 && cy < height + 20) marks.push(svg('circle', { class: name, cx, cy, r: radius }));
      };
      for (const ban of checks.bans) spot(locOf(ban.node), 'ban', 8);
      if (view.tab === 'checks' && offersShown()) for (const halt of checks.halts) for (const m of halt.members) {
        const [place] = placeOf(m.id);
        spot(place, 'new', 7);
        const [cx, cy] = place ? at(place) : [-1, -1];
        if (cx > 0 && cy > 0 && cx < width && cy < height) marks.push(svg('path', { class: 'plus', d: `M${cx - 3.5} ${cy}h7M${cx} ${cy - 3.5}v7` }));
      }
      if (settings.halts) {
        halts.forEach((halt, i) => {
          const e = context.graph().hasEntity((halt.members.find((m) => kindOf(m.role) === 'stop') ?? halt.members[0]).id);
          const loc = e?.loc ?? (e?.nodes && locOf(e.nodes[0]));
          if (!loc) return;
          const [x, y] = at(loc);
          if (x < -20 || y < -20 || x > width + 20 || y > height + 20) return;
          const small = context.map().zoom() < 14;
          marks.push(svg('circle', { class: `halt${haltIsBad(halt) ? ' bad' : ''}`, cx: x, cy: y, r: small ? 4 : 10 }));
          if (!small) marks.push(svg('text', { x, y }, String(i + 1)));
        });
      }
    }
  }

  /** The order of the halts only means something once the ways are in order. @param {Halt} halt */
  const haltIsBad = (halt) => !!open && !open.route.missing && (halt.far || (halt.misplaced && !open.route.analysis.gaps.length));

  /** Both sides of a gap: the closest pair of possible ends. @param {number} index @returns {[Point | undefined, Point | undefined]} */
  function gapEnds(index) {
    if (!open) return [undefined, undefined];
    const { passes } = open.route.analysis, [a, b] = [passes[index - 1], passes[index]];
    const from = (a.ring ? [...a.ring] : [a.leave]).map(locOf), to = (b.ring ? [...b.ring] : [b.enter]).map(locOf);
    /** @type {[Point | undefined, Point | undefined]} */ let best = [from[0], to[0]];
    let least = Infinity;
    for (const p of from) for (const q of to) if (p && q && distance(p, q) < least) { least = distance(p, q); best = [p, q]; }
    return best;
  }

  // --- Panel --------------------------------------------------------------------

  /** Keeps the panel inside the window, at its stored place. */
  function placePanel() {
    if (!panel || !frame.pos) return;
    panel.style.left = `${Math.max(0, Math.min(frame.pos.x, window.innerWidth - panel.offsetWidth))}px`;
    panel.style.top = `${Math.max(0, Math.min(frame.pos.y, window.innerHeight - Math.min(panel.offsetHeight, 200)))}px`;
    panel.style.right = 'auto';
    panel.style.maxHeight = `${Math.max(200, window.innerHeight - parseFloat(panel.style.top) - 8)}px`;
  }

  /** @param {PointerEvent} down */
  function movePanel(down) {
    if (!panel || down.button) return;
    down.preventDefault();
    const box = panel.getBoundingClientRect(), dx = down.clientX - box.left, dy = down.clientY - box.top;
    const onMove = (/** @type {PointerEvent} */ e) => { frame.pos = { x: Math.round(e.clientX - dx), y: Math.round(e.clientY - dy) }; placePanel(); };
    const onUp = () => { window.removeEventListener('pointermove', onMove, true); window.removeEventListener('pointerup', onUp, true); saveFrame(); };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
  }

  function render() {
    if (!settings.enabled) { panel?.remove(); panel = null; draw(); return; }
    const t = text();
    if (!panel) {
      panel = /** @type {HTMLDivElement} */ (el('div', 'obr'));
      // iD listens for keys on the whole page; typing in the panel must not delete anything.
      panel.addEventListener('keydown', (e) => { if (e.key !== 'Escape') e.stopPropagation(); });
      document.body.append(panel);
    }
    const scrolled = scroller?.scrollTop ?? 0, kind = scroller?.dataset.kind;
    const before = panel.contains(document.activeElement) ? labelOf(document.activeElement) : '';
    const grip = el('span', 'obr-grip', open ? shortName(open.route.relation.tags) || `${t.route} ${refOf(open.route.relation)}` : t.title);
    grip.title = `${open ? open.route.relation.tags.name || grip.textContent : t.drag} · ${VERSION}`;
    if (!open) grip.append(el('span', 'obr-version', VERSION));
    grip.addEventListener('pointerdown', movePanel);
    const head = el('div', `obr-head${open ? ' sub' : ''}`, open && iconButton('back', t.back, () => openRoute(null)), open && badge(open.route.relation.tags), grip,
      iconButton(frame.collapsed ? 'right' : 'down', frame.collapsed ? t.expand : t.collapse, () => { frame.collapsed = !frame.collapsed; saveFrame(); render(); }));
    if (open) paint(panel, open.route.relation.tags);
    /** @type {Array<HTMLElement | null>} */ const parts = [head, renderAlert()];
    scroller = null;
    if (!frame.collapsed) {
      scroller = el('div', 'obr-scroll');
      scroller.dataset.kind = open ? `${view.id} ${view.tab}` : `list ${view.mode}`;
      if (open) { parts.push(renderTop(), renderTabs(), scroller, renderFoot()); ({ ways: renderWays, halts: renderHalts, checks: renderChecks, compare: renderCompare })[view.tab](scroller); }
      else parts.push(...renderList(scroller), scroller);
    }
    panel.replaceChildren(.../** @type {HTMLElement[]} */ (parts.filter(Boolean)));
    if (scroller && scroller.dataset.kind === kind) scroller.scrollTop = scrolled;
    if (before && !panel.contains(document.activeElement)) /** @type {HTMLElement | undefined} */ ([...panel.querySelectorAll('button, a, input, [tabindex]')].find((node) => labelOf(node) === before))?.focus({ preventScroll: true });
    placePanel();
    draw();
  }
  /** What a control is called, to find it again after drawing anew. @param {Element | null} node */
  const labelOf = (node) => (node ? node.getAttribute('aria-label') || node.textContent || '' : '');

  /** @type {WeakMap<Route, { halts: Halt[], stops: any[] }>} */ const knownHalts = new WeakMap();
  /** Halts of a route; worked out again only when a way or stop is another one. @param {Route} route @returns {Halt[]} */
  function haltsFor(route) {
    if (open?.route === route) return open.halts;
    const graph = context.graph(), stops = route.relation.members.filter((m) => isStopRole(m.role)).map((m) => graph.hasEntity(m.id)), before = knownHalts.get(route);
    if (before && before.stops.every((e, i) => e === stops[i])) return before.halts;
    const halts = haltsIn(route, linesOf(route));
    knownHalts.set(route, { halts, stops });
    return halts;
  }

  /** Relations that may be masters, and all routes; the same for every route of the list. */
  let family = { of: /** @type {Relation[] | null} */ (null), masters: /** @type {Relation[]} */ ([]), routes: /** @type {Relation[]} */ ([]) };

  /** Findings that count; mere information does not. @param {Finding[]} list */
  const heavy = (list) => list.filter((f) => f.level !== 'info').length;

  /** @param {Route} route @returns {Mark[]} */
  function marksOf(route) {
    const { relation, analysis, road } = route, missing = route.missing > 0, gaps = analysis.gaps.length, checks = open?.route === route ? open.checks : null;
    const halts = missing ? [] : haltsFor(route), all = allRelations();
    if (family.of !== all) family = { of: all, masters: all.filter((r) => r.tags.type === 'route_master'), routes: all.filter((r) => isRoute(r.tags)) };
    const master = (checks?.master ?? masterFindings(relation, family.masters, family.routes).findings).length, far = halts.filter((h) => h.far).length;
    const near = checks ? checks.sites.reduce((sum, one) => sum + hintsOf(one), 0) : 0, more = checks ? heavy(checks.more) : 0;
    if (route.old) return marksForNet({ net: analysis.net ?? null, missing, far, tags: tagFindings(relation.tags, relation.members, null, false).length, master, near, more });
    const inOrder = halts.length > 1 && !halts.some((h) => h.misplaced), whole = !missing && !gaps;
    const ends = whole && inOrder ? { first: halts[0].name, last: halts[halts.length - 1].name, names: endNames(halts) } : null;
    return marksFor({
      gaps, wrong: analysis.wrong.length, road: !!road, missing, stops: halts.length,
      misplaced: gaps ? 0 : halts.filter((h) => h.misplaced).length, far,
      tags: (checks?.tags ?? tagFindings(relation.tags, relation.members, ends, whole)).length,
      master,
      turns: checks && road ? { bans: checks.bans.length, blind: checks.blind } : null,
      near, more,
    });
  }

  /** Tab in which a mark is explained. @param {Mark['key']} key @returns {typeof view.tab} */
  const tabOf = (key) => (key === 'way' || key === 'direction' || key === 'net' || key === 'reach' ? 'ways' : key === 'stops' || key === 'far' ? 'halts' : 'checks');

  /** The state of a route in one sign and as few words as possible. @param {Route} route */
  function statusOf(route) {
    const t = text(), harm = damage(route), marks = marksOf(route);
    const bad = [harm?.start && t.lostStart, harm?.end && t.lostEnd, ...marks.filter((m) => m.state === 'bad').map((m) => t.markBad[m.key](m.count)), harm && harm.errors > 0 && t.fresh].filter(Boolean);
    const warn = [route.roleless.size > 0 && t.noRole(route.roleless.size), ...marks.filter((m) => m.state === 'warn').map((m) => t.markBad[m.key](m.count))].filter(Boolean);
    return { state: /** @type {'bad' | 'part' | 'warn' | 'good'} */ (bad.length ? 'bad' : route.missing ? 'part' : warn.length ? 'warn' : 'good'), bad: bad.join(', '), warn: warn.join(', ') };
  }

  /** Which scheme a route follows. @param {Route} route */
  function schemeTag({ relation: { tags, members } }) {
    const t = text(), scheme = schemeOf(tags, members);
    return Object.assign(el('span', `obr-tag${scheme === 'old' ? ' tagged-old' : ''}`, t.schemeShort[scheme]), { title: `${t.scheme[scheme]}. ${t.schemeTip[scheme]}` });
  }

  /** What is wrong with a route, each leading to its tab. @param {Route} route @param {boolean} [jump] @returns {HTMLElement[]} */
  function stateTags(route, jump = false) {
    // In an opened route the tabs count the hints; only errors are spelled out above them.
    const t = text(), harm = damage(route), marks = marksOf(route).filter((m) => m.count && (!jump || m.state === 'bad')), hints = jump && marksOf(route).some((m) => m.count);
    /** @type {HTMLElement[]} */ const list = [];
    /** @param {'bad' | 'warn' | 'good'} state @param {string} words @param {typeof view.tab} [tab] @param {string} [tip] */
    const add = (state, words, tab, tip = '') => {
      const node = jump && tab ? button('', () => { view.tab = tab; render(); }, `obr-tag ${state}`) : el('span', `obr-tag ${state}`);
      node.append(icon(state), words);
      node.title = tip;
      list.push(node);
    };
    if (harm?.start) add('bad', t.lostStart);
    if (harm?.end) add('bad', t.lostEnd);
    if (harm && harm.errors > 0) add('bad', t.fresh);
    for (const { key, state, count } of [...marks].sort((a, b) => Number(b.state === 'bad') - Number(a.state === 'bad'))) add(state === 'bad' ? 'bad' : 'warn', t.markBad[key](count), tabOf(key), t.markTip[key]);
    if (route.roleless.size) add('warn', t.noRole(route.roleless.size));
    if (!list.length && !hints && !route.missing) add('good', t.allFine);
    return list;
  }

  /** The list of routes, one kind of transport at a time. @param {HTMLElement} into @returns {HTMLElement[]}   What stands above it */
  function renderList(into) {
    const t = text(), groups = listRoutes(), { sites } = focused(), all = groups.flatMap((g) => g.routes);
    const kindOfRoute = (/** @type {Route} */ r) => classOf(r.relation.tags.route), present = CLASSES.filter((c) => all.some((r) => kindOfRoute(r) === c.key));
    // Selecting something in iD leads to the routes there, whatever tab was open.
    const chosen = context.selectedIDs().join(), here = groups.find((g) => g.key === 'here')?.routes ?? [];
    if (chosen !== view.seen) {
      view.seen = chosen;
      if (here.length && !here.some((r) => kindOfRoute(r) === view.mode)) view.mode = kindOfRoute(here[0]);
    }
    // A kind that is not loaded just now keeps its tab for later.
    const mode = present.some((c) => c.key === view.mode) ? view.mode : present[0]?.key;
    if (sites.length) into.append(...renderOther(sites));
    const many = all.filter((r) => kindOfRoute(r) === mode).length > SEARCHED;
    if (!many) view.filter = '';
    if (many) into.append(renderSearch(into));
    for (const { title, routes } of groups) {
      const mine = routes.filter((r) => kindOfRoute(r) === mode);
      if (!mine.length) continue;
      const partial = mine.filter((r) => r.missing && !loading.has(r.relation.id)).map((r) => r.relation.id);
      const more = partial.length > 1 && !batch && button(t.loadAll(partial.length), () => { loadRoutes(partial); }, '', t.loadAllTip(partial.length));
      if (more) more.prepend(icon('load'));
      into.append(el('div', 'obr-title', el('span', 'obr-main', title), more));
      // All directions and variants of a line stand together behind its number.
      /** @type {Map<string, Route[]>} */ const lines = new Map();
      for (const route of mine) { const { ref = '', network = '' } = route.relation.tags, key = ref ? `${ref} ${network}` : route.relation.id; lines.set(key, [...lines.get(key) ?? [], route]); }
      for (const list of lines.values()) into.append(el('div', 'obr-family', badge(list[0].relation.tags), el('div', 'obr-lines', ...list.map(renderCard))));
    }
    if (!all.length) into.append(el('div', 'obr-list', el('div', 'obr-box', t.none)));
    applyFilter(into);
    const top = el('div', 'obr-top'), worse = all.filter(isWorse).length;
    if (view.saving && worse) top.append(el('div', 'obr-box bad', saying('bad', t.beforeSave(worse))));
    top.append(...batchBox());
    const bar = present.length > 0 && tabBar(present.map(({ key }) => {
      const own = all.filter((r) => kindOfRoute(r) === key), broken = own.filter((r) => isWorse(r) || errorsOf(r.analysis)).length;
      return { key, label: t.kinds[/** @type {'bus'} */ (key)], icon: key, count: own.length, state: broken ? 'bad' : '', pin: String(broken), title: broken ? t.withErrors(broken) : '' };
    }), mode ?? '', (key) => { view.mode = frame.mode = key; view.filter = ''; saveFrame(); render(); });
    return [top.childElementCount > 0 && top, bar].filter((x) => !!x);
  }

  /** With more routes than this in a tab there is a field to search them. */
  const SEARCHED = 12;
  /** @param {HTMLElement} into */
  function renderSearch(into) {
    const t = text(), field = /** @type {HTMLInputElement} */ (el('input', 'obr-find-line'));
    field.type = 'search';
    field.value = view.filter;
    field.placeholder = t.search;
    field.setAttribute('aria-label', t.search);
    // Only hides what does not fit: drawing anew would take the cursor out of the field.
    field.addEventListener('input', () => { view.filter = field.value; applyFilter(into); });
    const box = el('label', 'obr-search', field);
    box.prepend(icon('search'));
    return box;
  }
  /** Hides the routes whose number, name or operator does not contain all words typed. @param {HTMLElement} into */
  function applyFilter(into) {
    const words = view.filter.toLowerCase().split(/\s+/).filter(Boolean);
    for (const card of /** @type {NodeListOf<HTMLElement>} */ (into.querySelectorAll('.obr-card'))) card.hidden = !words.every((w) => card.dataset.words?.includes(w));
    for (const line of /** @type {NodeListOf<HTMLElement>} */ (into.querySelectorAll('.obr-family'))) line.hidden = !line.querySelector('.obr-card:not([hidden])');
  }

  /** One direction or variant in the list. @param {Route} route */
  function renderCard(route) {
    const t = text(), { id, tags, members } = route.relation, { state, bad, warn } = statusOf(route), busy = loading.has(id);
    const card = el('div', 'obr-card', el('div', 'obr-main', shortName(tags) || id,
      bad && el('div', 'obr-why bad', bad), warn && el('div', 'obr-why warn', warn),
      route.missing > 0 && el('div', 'obr-muted', busy ? t.loading : t.loadedPart(members.length - route.missing, members.length))), schemeOf(tags, members) !== 'new' && schemeTag(route));
    card.title = tags.name || '';
    card.dataset.words = [tags.ref, tags.name, tags.from, tags.to, tags.via, tags.operator, tags.network].join(' ').toLowerCase();
    if (state !== 'part' || busy) { const sign = el('span', '', ''); sign.append(icon(state)); sign.title = state === 'good' ? t.allFine : ''; card.append(sign); } else card.append(iconButton('load', t.loadShort, () => loadRoute(id)));
    return clickable(card, () => openRoute(id));
  }

  /** Loading several routes: confirmation, progress, what is left. @returns {HTMLElement[]} */
  function batchBox() {
    const t = text();
    if (batch?.state === 'ask') {
      return [el('div', 'obr-box warn', el('b', '', t.batchAsk(batch.ids.length)), t.batchWhy, el('div', 'obr-line',
        button(t.batchGo, () => { runBatch(); }, 'main'), button(t.cancel, () => { batch = null; render(); })))];
    }
    if (batch) {
      const stop = button(t.batchStop, () => { if (batch) batch.state = 'stop'; render(); });
      stop.disabled = batch.state === 'stop';
      return [el('div', 'obr-box', t.batchRuns(batch.done, batch.ids.length), el('div', 'obr-line', stop))];
    }
    return batchNote ? [el('div', 'obr-box warn', batchNote)] : [];
  }

  /** Above the list: kind of route, state, loading, suggestions. */
  function renderTop() {
    const t = text(), top = el('div', 'obr-top');
    if (!open) return top;
    const { route, ideas, halts } = open, { id, members, tags: own } = route.relation;
    const misplaced = halts.filter((h) => h.misplaced).length;
    const mode = el('span', 'obr-main obr-muted', t.modes[/** @type {'bus'} */ (own.route)] ?? own.route, own.network && ` · ${own.network}`);
    mode.title = [own.operator, own.network].filter(Boolean).join(' · ');
    top.append(el('div', 'obr-line', icon(classOf(own.route)), mode, schemeTag(route),
      errorsOf(route.analysis) > 0 && iconButton('next', t.next, nextError), iconButton('whole', t.wholeTip, () => showOnMap(pointsOf(route.items), true)), iconButton('edit', t.selectTip, () => context.enter(iD.modeSelect(context, [id]))),
      iconButton(view.line ? 'eye' : 'hidden', t.map, () => { view.line = !view.line; render(); }, view.line ? 'on' : '')));
    const chips = stateTags(route, true);
    if (chips.length) top.append(el('div', 'obr-line', ...chips));
    top.append(...batchBox());
    const harm = damage(route);
    if (harm?.start || harm?.end) top.append(el('div', 'obr-box bad', saying('bad', t.lostWhy)));
    if (route.missing) {
      const go = button(loading.has(id) ? t.loading : t.load, () => { loadRoute(id); }, 'main'), bar = el('div', 'obr-bar', el('i', ''));
      go.prepend(icon('load'));
      go.disabled = loading.has(id);
      bar.style.setProperty('--part', `${Math.round(100 * (1 - route.missing / members.length))}%`);
      const box = el('div', 'obr-box', el('div', 'obr-line', el('div', 'obr-main', t.missing(route.missing, members.length)), go), bar, failed.has(id) && saying('bad', t.loadFailed));
      box.title = t.missingWhy;
      top.append(box);
    } else if (route.old) top.append(renderNet());
    else {
      const list = el('div', 'obr-ideas');
      // Each suggestion builds on the one before, so only the first can be applied on its own.
      if (ideas.length) list.append(renderIdea(ideas[0]));
      else if (errorsOf(route.analysis)) list.append(el('div', 'obr-box', saying('info', t.noIdea)));
      const safe = ideas.findIndex((x) => x.kind !== 'move' || !x.unique);
      const sure = safe < 0 ? ideas.length : safe;
      if (sure > 1) list.append(button(t.applyAll(sure), () => {
        const steps = ideas.slice(0, sure), moved = new Set(steps.flatMap((x) => x.moved.map((y) => y.key)));
        applyOrder(steps[steps.length - 1].order, t.nMoved(refOf(route.relation), moved.size), moved);
      }));
      if (route.roleless.size) {
        const names = [...new Set([...route.roleless].map((m) => context.graph().entity(m.id).tags.name || m.id))].join(', ');
        list.prepend(el('div', 'obr-box warn', saying('halts', t.roleless(route.roleless.size, names)), el('div', 'obr-line',
          iconButton('target', t.show, () => showOnMap([...route.roleless].flatMap((m) => { const e = context.graph().entity(m.id); return e.loc ? [e.loc] : lineOf(e); }))), button(t.apply, applyRoles, 'main'))));
      }
      const front = stopsFirst(members);
      if (front) list.append(el('div', 'obr-box warn', saying('move', t.stopsFirst), el('div', 'obr-line', button(t.apply, () => { if (edit(route.relation, { members: front }, t.nHalts(refOf(route.relation)))) refresh(); }, 'main'))));
      const order = orderOf(halts, sideFor(route).sure);
      if (order === 'backwards' && !route.analysis.gaps.length) list.append(el('div', 'obr-box bad', ...WORDS[settings.lang === 'de' ? 'de' : 'en'].backwards().map((x) => el('div', '', x)), el('div', 'obr-line',
        analyse([...route.items].reverse(), route.road).cost <= route.analysis.cost && button(t.turnWays, () => applyOrder([...route.items].reverse(), t.nWays(refOf(route.relation)), new Set()), 'main'), ruleLink('H04'))));
      else if (misplaced && !route.analysis.gaps.length) list.append(el('div', 'obr-box bad', saying('move', order === 'apart' ? t.joinHalts(misplaced) : t.sortHalts(misplaced)), el('div', 'obr-line',
        button(t.halts, () => { view.tab = 'halts'; render(); }), button(t.apply, () => applyHalts(sortedHalts(halts)), 'main'))));
      const chosen = context.selectedIDs().length === 1 && context.graph().hasEntity(context.selectedIDs()[0]);
      if (chosen?.type === 'way' && (route.road ? chosen.tags.highway : !unfit(chosen.tags, route.relation.tags.route)) && !members.some((m) => m.id === chosen.id)) {
        const item = { key: route.items.length, member: { id: chosen.id, type: 'way', role: '' }, way: chosen };
        list.append(button(t.insert(nameOf(item)), () => applyOrder(placeNew(route.items, item, route.road).order, t.nWays(refOf(route.relation)), new Set([item.key]))));
      }
      if (list.childElementCount) top.append(list);
    }
    return top;
  }

  /** The parts of an opened route, each with the state of what it is about. */
  function renderTabs() {
    const t = text();
    if (!open) return null;
    const { route, halts, checks } = open, marks = marksOf(route);
    const found = checks.bans.length + checks.tags.length + checks.master.length + checks.more.length + checks.sites.reduce((sum, s) => sum + hintsOf(s), 0);
    /** @param {typeof view.tab} tab */
    const stateFor = (tab) => {
      const own = marks.filter((m) => m.count && tabOf(m.key) === tab), bad = own.filter((m) => m.state === 'bad'), count = (bad.length ? bad : own).reduce((sum, m) => sum + m.count, 0);
      return { state: /** @type {'bad' | 'warn' | ''} */ (bad.length ? 'bad' : own.length ? 'warn' : ''), pin: String(count), title: own.map((m) => t.markBad[m.key](m.count)).join(', ') };
    };
    return tabBar([{ key: 'ways', label: t.ways, icon: 'ways', count: route.items.length, ...stateFor('ways') }, { key: 'halts', label: t.halts, icon: 'halts', count: halts.length, ...stateFor('halts') },
      { key: 'checks', label: t.checks, icon: 'checks', ...stateFor('checks'), count: stateFor('checks').state ? undefined : found }, { key: 'compare', label: t.compare, icon: 'compare' }], view.tab, (key) => { view.tab = /** @type {typeof view.tab} */ (key); render(); });
  }

  /** Older scheme: what is wrong with the network of ways. */
  function renderNet() {
    const t = text(), list = el('div', 'obr-ideas');
    if (!open) return list;
    const { route, ideas } = open, { items, analysis } = route;
    list.append(saying('info', t.netWhy), settings.convert
      ? el('div', 'obr-line', button(t.convert, () => { frame.collapsed = true; helper?.begin(route.relation); render(); }, 'main', t.convertTip), el('span', 'obr-tag warn', t.trial))
      : el('div', 'obr-muted', t.convertOff));
    for (const { kind, at } of analysis.net?.problems ?? []) {
      const ways = at.map((i) => items[i]);
      list.append(el('div', `obr-box ${kind === 'apart' ? 'bad' : 'warn'}`, el('div', '', t.problem[kind](ways.length, namesOf(ways))), kind !== 'apart' && el('div', 'obr-muted', t.problemWhy),
        el('div', 'obr-line', iconButton('target', t.show, () => { view.tab = 'ways'; view.picked = new Set(ways.map((x) => x.key)); showOnMap(pointsOf(ways)); render(); reveal(at[0]); }))));
    }
    if (ideas.length) list.append(renderIdea(ideas[0]));
    const chosen = context.selectedIDs().length === 1 && context.graph().hasEntity(context.selectedIDs()[0]);
    if (chosen?.type === 'way' && (route.road ? chosen.tags.highway : !unfit(chosen.tags, route.relation.tags.route)) && !items.some((x) => x.member.id === chosen.id)) {
      const item = { key: items.length, member: { id: chosen.id, type: 'way', role: '' }, way: chosen };
      list.append(button(t.insert(nameOf(item)), () => applyOrder([...items, item], t.nWays(refOf(route.relation)), new Set([item.key]))));
    }
    return list;
  }

  /** @param {Suggestion} idea */
  function renderIdea(idea) {
    const t = text(), items = [...idea.moved, ...idea.added];
    const first = Math.min(...items.map((x) => idea.order.indexOf(x)));
    const before = idea.order[first - 1];
    const section = before && sectionsOf().find((s) => { const i = open?.route.items.indexOf(before) ?? -1; return i >= s.from && i < s.to; });
    const where = before ? t.behind(nameOf(before)) + (section?.halt?.name ? t.near(section.halt.name) : '') : t.atStart;
    const words = idea.kind === 'move' ? t.sMove(items.length, namesOf(items), where) : idea.kind === 'add' ? t.sAdd(items.length, namesOf(items), where)
      : idea.kind === 'replace' ? t.sReplace(items.length, namesOf(items), idea.removed.length) : t.sRemove(idea.removed.length, namesOf(idea.removed));
    return el('div', `obr-box ${idea.unique && idea.kind === 'move' ? 'good' : 'warn'}`,
      saying(idea.kind, words),
      el('div', 'obr-line', el('div', 'obr-main obr-muted', `${t.then(stateText(idea.after))} · ${idea.unique && idea.kind === 'move' ? t.unique : t.check}`), iconButton('target', t.show, () => {
        view.picked = new Set([...idea.moved, ...idea.removed].map((x) => x.key));
        showOnMap(pointsOf([...items, ...idea.removed]));
        render();
        const at = open?.route.items.findIndex((x) => view.picked.has(x.key)) ?? -1;
        if (at >= 0) reveal(at);
      }), button(t.apply, () => applyIdea(idea), 'main')));
  }

  let lastError = -1;
  function nextError() {
    if (!open) return;
    const { analysis, items } = open.route;
    const all = [...new Set([...analysis.gaps, ...analysis.wrong, ...(analysis.net?.problems.map((p) => p.at[0]) ?? [])])].sort((a, b) => a - b);
    lastError = all.find((i) => i > lastError) ?? all[0];
    view.tab = 'ways';
    render();
    reveal(lastError);
    const problem = analysis.net?.problems.find((p) => p.at[0] === lastError);
    showOnMap(pointsOf(problem ? problem.at.map((i) => items[i]) : items.slice(Math.max(0, lastError - 1), lastError + 1)));
  }

  /**
   * The ways between two halts. A halt without ways behind it has from === to.
   * @typedef {{ id: string, halt: Halt | null, number: number, from: number, to: number }} Section
   * @returns {Section[]}
   */
  function sectionsOf() {
    if (!open) return [];
    const { cuts, route: { items } } = open;
    /** @type {Section[]} */ const list = [];
    if (!cuts.length || cuts[0].cut > 0) list.push({ id: 'start', halt: null, number: 0, from: 0, to: cuts[0]?.cut ?? items.length });
    cuts.forEach(({ halt, number, cut }, i) => list.push({ id: `${halt.members[0].id}#${number}`, halt, number, from: cut, to: cuts[i + 1]?.cut ?? items.length }));
    return list;
  }

  const hasError = (/** @type {Section} */ s) => !!open && [...open.route.analysis.gaps, ...open.route.analysis.wrong].some((i) => i >= s.from && i < s.to);
  const isOpen = (/** @type {Section} */ s) => view.open.get(s.id) ?? hasError(s);

  /** The ways, grouped by the halts they lie between. @param {HTMLElement} into */
  function renderWays(into) {
    if (!open) return;
    const t = text(), { route, stray } = open, { items, analysis } = route;
    const current = new Set(context.selectedIDs());
    for (const s of sectionsOf()) {
      const shown = isOpen(s), count = s.to - s.from;
      const errors = [...analysis.gaps, ...analysis.wrong].filter((i) => i >= s.from && i < s.to).length;
      const head = el('div', `obr-halt${s.to === items.length && !shown ? ' last' : ''}`, el('span', `obr-dot${s.halt && haltIsBad(s.halt) ? ' bad' : ''}`, s.halt ? String(s.number) : '•'),
        el('div', 'obr-main', el('b', '', s.halt ? s.halt.name || t.unnamed : route.old ? t.allWays : t.start), ' ', el('span', 'obr-muted', count ? t.waysCount(count) : ''),
          s.halt?.misplaced && !analysis.gaps.length && !route.missing && el('span', 'obr-tag bad', t.listed(s.number))),
        errors > 0 && icon('bad'), count > 0 && icon(shown ? 'down' : 'right'));
      Object.assign(head.dataset, { at: s.from, end: shown ? s.from : s.to, section: s.id });
      into.append(clickable(head, () => { if (count) { view.open.set(s.id, !shown); render(); } }));
      if (!shown) continue;
      for (let i = s.from; i < s.to; i++) {
        if (analysis.gaps.includes(i)) into.append(renderGap(i));
        into.append(renderWay(i));
      }
    }
    /** @param {number} i */
    function renderGap(i) {
      const [a, b] = gapEnds(i);
      const above = analysis.runs.find((r) => r.to === i - 1), below = analysis.runs.find((r) => r.from === i);
      const midway = items[i - 1].way && items[i].way && items[i - 1].way?.nodes.some((n) => items[i].way?.nodes.includes(n));
      const pick = (/** @type {Run | undefined} */ r, /** @type {(n: number) => string} */ label) => r && r.to - r.from < SHORT_RUN && !route.missing
        && button(label(r.to - r.from + 1), () => { view.picked = new Set(items.slice(r.from, r.to + 1).map((x) => x.key)); showOnMap(pointsOf(items.slice(r.from, r.to + 1))); render(); });
      const row = el('div', 'obr-gap', icon('bad'), el('b', '', t.gap), a && b ? t.apart(Math.round(distance(a, b))) : '', midway ? t.midway : '',
        view.picked.size > 0 ? button(t.here, () => movePicked(i), 'main') : null, !view.picked.size && pick(above, t.pickAbove), !view.picked.size && pick(below, t.pickBelow));
      Object.assign(row.dataset, { at: i, end: i });
      return row;
    }
    /** @param {number} i */
    function renderWay(i) {
      const x = items[i], pass = analysis.passes[i], allowed = x.way && directions(x.way.tags, route.road);
      const single = allowed && allowed.forward !== allowed.backward;
      const row = el('div', ['obr-row', stray.has(i) && 'stray', pass.wrong && 'wrong', !x.way && 'unknown', view.picked.has(x.key) && 'picked', current.has(x.member.id) && 'current'].filter(Boolean).join(' '),
        el('span', 'obr-num', String(i + 1)), el('div', 'obr-main', nameOf(x), pass.wrong && el('span', 'obr-tag bad', t.against), x.member.role && el('span', 'obr-tag', x.member.role)),
        single && !pass.wrong && Object.assign(el('span', 'obr-muted', '→'), { title: t.oneway }), el('span', 'obr-muted', x.way ? `${Math.round(lengthOf(x.way))} m` : ''));
      row.title = x.member.id;
      Object.assign(row.dataset, { at: i, end: i + 1 });
      clickable(row, (event) => pickWay(x.key, event));
      row.addEventListener('pointerenter', () => { if (!dragging) { hovered = x.key; draw(); } });
      row.addEventListener('pointerleave', () => { if (hovered === x.key) { hovered = -1; draw(); } });
      if (!route.missing) row.addEventListener('pointerdown', (event) => startDrag(event, x.key));
      return row;
    }
  }

  /** @param {number} key @param {MouseEvent | KeyboardEvent} event */
  function pickWay(key, event) {
    if (!open || open.route.missing) return;
    const { items } = open.route;
    if (event.shiftKey && view.anchor >= 0) for (let k = Math.min(view.anchor, key); k <= Math.max(view.anchor, key); k++) view.picked.add(k);
    else if (event.metaKey || event.ctrlKey) { if (!view.picked.delete(key)) view.picked.add(key); }
    else { const only = view.picked.size === 1 && view.picked.has(key); view.picked.clear(); if (!only) view.picked.add(key); }
    if (!event.shiftKey) view.anchor = key;
    if (view.picked.has(key)) showOnMap(pointsOf([items[key]]));
    view.message = '';
    render();
  }

  /** A stop that is selected in iD but not part of the opened route. @param {Site[]} sites */
  function renderOther(sites) {
    const t = text();
    return [el('div', 'obr-title', t.siteOther, sites.length > 1 && `. ${t.siteMany}`), ...sites.slice(0, 12).flatMap((s) => [el('div', 'obr-place', el('b', '', s.side.name || t.unnamed)), Object.assign(renderSite(s), { className: 'obr-site free' })])];
  }

  /** The halts in the order of the member list. @param {HTMLElement} into */
  function renderHalts(into) {
    if (!open) return;
    const t = text(), { halts, route, checks } = open, { sites, halts: active } = focused();
    if (sites.length && !active.length && !dragging) into.append(...renderOther(sites));
    if (route.analysis.gaps.length && !route.missing) into.append(el('div', 'obr-title', t.haltsAfter));
    halts.forEach((halt, i) => {
      const bad = haltIsBad(halt);
      const right = bad && halt.misplaced ? sortedHalts(halts).indexOf(halt) : -1;
      const shown = active.includes(i) && !dragging, kinds = el('span', 'obr-kinds');
      for (const m of halt.members) kinds.append(icon(kindOf(m.role) === 'stop' ? 'stop' : 'platform'));
      kinds.title = halt.members.map((m) => (kindOf(m.role) === 'stop' ? t.stop : t.platform)).join(' + ');
      const row = el('div', `obr-halt drag${shown ? ' open' : ''}${i === halts.length - 1 ? ' last' : ''}`, el('span', `obr-dot${bad ? ' bad' : ''}`, String(i + 1)),
        el('div', 'obr-main', el('b', '', halt.name || t.unnamed), ' ',
          bad && halt.far && el('span', 'obr-tag warn', t.far), right >= 0 && el('span', 'obr-tag bad', `→ ${right + 1}`)));
      Object.assign(row.dataset, { at: i, end: i + 1 });
      const site = checks.sites[i], hints = hintsOf(site);
      row.append(kinds);
      if (hints) row.append(icon('warn'));
      row.append(icon(shown ? 'down' : 'right'));
      row.setAttribute('aria-expanded', String(shown));
      clickable(row, () => {
        const id = (halt.members.find((m) => kindOf(m.role) === 'platform') ?? halt.members[0]).id, e = context.graph().hasEntity(id);
        view.focus = shown ? '' : site?.side.platforms[0].id ?? id;
        view.chosen = true;
        if (e && !shown) showOnMap(shapeOf(e));
        render();
      });
      if (!route.missing) row.addEventListener('pointerdown', (event) => startDrag(event, i));
      into.append(row);
      if (shown) { const box = site ? renderSite(site) : el('div', 'obr-site', t.uSites(1)); if (i === halts.length - 1) box.classList.add('last'); into.append(box); }
    });
  }

  const select = (/** @type {string} */ id) => context.enter(iD.modeSelect(context, [id]));

  /** Members of a stop_area in words: 2× stop position, platform … @param {Member[]} members */
  function membersText(members) {
    const t = text(), graph = context.graph();
    /** @type {Map<string, number>} */ const counts = new Map();
    for (const m of members) { const word = t.things[m.role === 'stop' ? 'stop' : facilityOf(graph.hasEntity(m.id)?.tags ?? {}) ?? 'other'], name = m.role === 'platform' ? t.platform : word; counts.set(name, (counts.get(name) ?? 0) + 1); }
    return [...counts].map(([name, n]) => (n > 1 ? `${n}× ${name}` : name)).join(', ');
  }

  /** Contradictions, stop_area and route_ref of one stop. @param {Site} site @param {boolean} full   Also what is only an offer @returns {HTMLElement[]} */
  function siteBoxes(site, full) {
    const t = text(), { side, area, refs } = site, /** @type {HTMLElement[]} */ list = [];
    /** @param {string} name @param {string} words @param {string} more @param {Array<HTMLElement | false | null>} buttons */
    const box = (name, words, more, ...buttons) => list.push(el('div', `obr-box ${name}`, el('div', '', words), el('div', 'obr-muted', more), el('div', 'obr-line', ...buttons)));
    const [first] = side.platforms, tagsOpen = button(t.openStop, () => select(first.id));
    for (const e of clashOf(site).filter((x) => x.clash === 'object')) {
      const what = t.things[/** @type {keyof typeof t.things} */ (e.key)], yes = { [e.key]: 'yes' };
      box('warn', t.clashObject(e.key, what), `${t.clashWhy} ${t.please}`, button(t.openThing, () => select(e.links[0].thing.id)), button(t.setTag(`${e.key}=yes`), () => applyStopTags(side.platforms, yes, side.name)));
    }
    const differ = clashOf(site).filter((x) => x.clash === 'tags');
    if (differ.length) box('', t.clashTags(differ.map((e) => `${e.key}=${e.value}`).join(', ')), t.please, ...side.platforms.map((p) => button(`${p.points.length === 1 ? t.pole : t.platform} (${p.id})`, () => select(p.id))));
    if (area?.kind === 'part' && (full || !area.minor)) box('', t.aPart(membersText(area.members), area.name), [area.minor && t.aMinor, t.please].filter(Boolean).join(' '), button(t.aAdd, () => applyArea(area)), button(t.aOpen, () => select(area.area)));
    if (area?.kind === 'split') box('', t.aSplit(area.others.length), t.please, ...area.others.slice(0, 3).map((id) => button(id, () => select(id), '', t.aOpen)));
    if (area?.kind === 'group') box('', t.aGroup(area.name), t.please, button(t.aOpen, () => select(area.area)));
    if (area?.kind === 'none' && full) {
      const go = button(view.seeking ? t.loading : t.aCreate, () => { createArea(site); });
      go.disabled = view.seeking;
      box('', t.aNone, `${t.aNew(membersText(area.members))} ${t.please}`, go);
    }
    // No offer yet, but say why: a stop_area could still turn up at the other direction's platform.
    if (full && !area && site.loaded && !site.wide && site.overview.missing.some((e) => e.key === 'stop_area')) list.push(el('div', 'obr-muted', t.aLater));
    if (refs?.untagged.length) box('', t.rUntagged(refs.untagged.join(', '), refs.value), t.please, tagsOpen);
    if (refs?.unknown.length) box('', t.rUnknown(refs.unknown.join(', ')), t.please, refs.untagged.length ? null : tagsOpen);
    return list;
  }

  /** What belongs to a stop, and how sure that is. @param {Site} site */
  function renderSite(site) {
    const t = text(), { overview, loaded, links } = site;
    /** @param {string} title @param {Entry[]} entries */
    const group = (title, entries) => entries.length > 0 && el('div', '', el('span', 'obr-muted', `${title}: `), ...entries.map((e) => {
      const name = `${t.things[/** @type {keyof typeof t.things} */ (e.key)]}${e.links.length > 1 ? ` ×${e.links.length}` : ''}${e.value ? ` (${e.value})` : ''}`;
      if (!e.how) return el('span', 'obr-tag', name);
      const kind = e.links.length ? e.links.find((l) => l.certainty === 'sure')?.certainty ?? e.links[0].certainty : 'tagged';
      const near = e.links.length && e.how !== 'whole' ? ` (${Math.round(Math.min(...e.links.map((l) => l.distance)))} m)` : '', tip = `${t.how[e.how]}${near}`;
      if (!e.links.length) { const tag = el('span', `obr-tag ${kind}`, name); tag.title = tip; return tag; }
      const chip = button(name, () => select(e.links[0].thing.id), `obr-tag obr-site-tag ${kind}`, `${name}: ${tip}. ${t.openThing}`);
      return chip;
    }));
    // Without the map around the stop nothing can be called missing; its own tags are known all the same.
    const used = /** @type {Certainty[]} */ (['sure', 'guess', 'unclear']).filter((c) => links.some((l) => l.certainty === c && l.why !== 'whole'));
    const { ref, shared } = site.side;
    return el('div', 'obr-site', (ref || shared.length > 0) && el('div', '', ref && el('b', '', `${t.bay} ${ref} `), shared.length > 0 && el('span', 'obr-muted', t.bayShared)), group(t.gFound, overview.found), group(t.gDenied, overview.denied), group(loaded ? t.gMissing : t.gUnchecked, overview.missing), group(t.gUntagged, overview.untagged),
      !loaded && el('div', 'obr-muted', t.blind),
      settings.links && used.length > 0 && el('div', 'obr-legend', ...used.map((c) => el('span', '', el('span', `obr-dash ${c}`), t.legend[c]))),
      ...siteBoxes(site, true));
  }

  /** Turn restrictions, tags, route master and missing stops. Nothing here is certain enough to be applied unseen. @param {HTMLElement} into */
  function renderChecks(into) {
    if (!open) return;
    const t = text(), graph = context.graph(), { route: { relation, items, missing }, checks } = open, list = el('div', 'obr-list'), after = el('div', '');
    const titleOf = (/** @type {string} */ id) => { const r = graph.hasEntity(id); return r?.tags.name || [r?.tags.ref, r?.tags.from, r?.tags.to].filter(Boolean).join(' ') || id; };
    /** @type {Array<{ rule: string, level: 'bad' | 'warn' | 'info' | 'part', words: string, more: Array<Node | string | null | undefined | false>, target: HTMLElement | null }>} */ const rows = [];
    /** The first button stays in sight; the others and the reason show when the finding is opened. @param {string} rule @param {string} name @param {string} words @param {string} more @param {Array<HTMLElement | false | null>} buttons */
    const box = (rule, name, words, more, ...buttons) => { rows.push({ rule, level: name === 'bad' ? 'bad' : name === 'info' ? 'info' : 'warn', words, more: [more && el('div', 'obr-muted', more), el('div', 'obr-line', ...buttons.slice(1), rule && ruleLink(rule))], target: buttons[0] || null }); };

    for (const ban of checks.bans) {
      const [, kind, turn] = /^(no|only)_(.+)$/.exec(ban.value) ?? [], words = t.turn[/** @type {keyof typeof t.turn} */ (turn)];
      const sentence = kind === 'no' ? t.banNo : t.banOnly;
      box('W05', ban.sometimes ? 'warn' : 'bad', sentence(nameOf(items[ban.at]), nameOf(items[ban.to]), words), [ban.sometimes && t.banTimed, t.banWhy].filter(Boolean).join(' '),
        iconButton('target', t.show, () => showOnMap(pointsOf(items.slice(ban.at, ban.to + 1)))), button(t.openBan, () => select(ban.id)));
    }
    for (const f of checks.tags) {
      const { change } = f, words = f.kind === 'fromDiffers' || f.kind === 'toDiffers' || f.kind === 'swapped' ? t[f.kind](f.value, f.halt) : t[f.kind];
      box(f.kind === 'noVersion' ? 'T05' : f.kind === 'noFrom' || f.kind === 'noTo' ? 'T01' : 'T02', '', words, t.please, null, !!change && button(t.setTag(Object.entries(change).map(([k, v]) => `${k}=${v}`).join(', ')), () => applyTags(relation, change)));
    }
    for (const f of checks.master) {
      const master = 'master' in f ? graph.hasEntity(f.master) : null, openIt = !!master && button(t.openMaster, () => select(master.id));
      if (f.kind === 'tag') {
        const variant = graph.entity(f.route);
        box('M01', '', t.mTag(f.key, f.own, f.value, f.route === relation.id ? t.mThis : `„${titleOf(f.route)}“`), t.please, null, button(t.mSet, () => applyTags(variant, { [f.key]: f.value })), openIt);
      } else if (f.kind === 'variant') {
        box('M03', '', f.route === relation.id ? t.mSelf(titleOf(f.master)) : t.mVariant(titleOf(f.route)), t.please, null, button(t.mAdd, () => applyVariant(master, f.route)), f.route !== relation.id && button(t.openLine, () => openRoute(f.route)), openIt);
      } else if (f.kind === 'noMaster') box('M03', '', t.mNone(f.routes.length), f.routes.map(titleOf).join(', '));
      else box('M03', '', f.kind === 'noRef' ? t.mNoRef : t.mOneWay, t.please, null, openIt);
    }
    for (const f of checks.more) {
      const [words, why] = wordsFor(f), points = [...pointsOf(f.at.map((i) => items[i])), ...f.ids.flatMap((id) => { const e = graph.hasEntity(id); return e ? shapeOf(e) : []; })], things = f.ids.filter((id) => graph.hasEntity(id));
      box(f.rule, f.level === 'error' ? 'bad' : f.level === 'info' ? 'info' : '', words, [why, f.fix && t.please].filter(Boolean).join(' '), points.length > 0 && iconButton('target', t.show, () => showOnMap(points)),
        ...things.slice(0, 4).map((id) => button(titleOf(id), () => select(id), '', t.openThing)), !!f.fix && button('tags' in f.fix ? t.setTag(Object.entries(f.fix.tags).map(([k, v]) => `${k}=${v}`).join(', ')) : t.apply, () => applyFinding(f)));
    }
    const goTo = (/** @type {Site} */ site) => { view.focus = site.side.platforms[0].id; view.chosen = true; view.tab = 'halts'; showOnMap(site.side.platforms.flatMap((p) => p.points)); render(); revealFocus(); };
    // A route may come by the same stop twice.
    const sites = /** @type {Site[]} */ ([...new Set(checks.sites)].filter(Boolean));
    for (const site of sites) if (hintsOf(site)) rows.push({ rule: '', level: 'warn', words: t.stopHints(site.side.name || t.unnamed, hintsOf(site)), more: siteBoxes(site, false), target: iconButton('halts', t.details, () => goTo(site)) });
    const bare = sites.filter((s) => s.area?.kind === 'none');
    const clean = !rows.length;
    if (bare.length) rows.push({ rule: 'S04', level: 'info', words: t.aNoneList(bare.length), more: [el('div', 'obr-line', ...bare.map((s) => button(s.side.name, () => goTo(s))))], target: null });
    if (checks.notes.length) {
      const { unloaded } = checks, busy = unloaded.some((id) => loading.has(id));
      const go = unloaded.length > 0 && button(busy ? t.loading : t.loadVariants, () => { loadRoutes(unloaded); });
      if (go) go.disabled = busy;
      const places = missing ? 0 : unloadedPlaces(open.route).length, here = surrounding === relation.id;
      const more = places > 0 && button(here ? t.loadingMap(places) : t.loadMap(places), () => { loadSurroundings(relation.id); });
      if (more) { more.prepend(icon('load')); more.title = t.loadMapTip; }
      if (more) more.disabled = !!surrounding;
      rows.push({ rule: '', level: 'part', words: t.unchecked(checks.notes.length), more: [el('ul', 'obr-muted', ...checks.notes.map((n) => el('li', '', n)))], target: null });
      if (go || more || failed.has(`${relation.id} map`)) after.append(...[el('div', 'obr-line', go, more), failed.has(`${relation.id} map`) && saying('bad', t.loadFailed)].filter((x) => !!x));
    }
    if (clean) list.append(el('div', `obr-box${missing || checks.notes.length ? '' : ' good'}`, saying(missing || checks.notes.length ? 'info' : 'good', t.noFindings)));
    const rank = { bad: 0, warn: 1, info: 2, part: 3 };
    for (const [n, row] of rows.sort((x, y) => rank[x.level] - rank[y.level]).entries()) {
      const key = `finding ${row.rule} ${row.words}`, shown = view.open.get(key) ?? (n === 0 && row.level !== 'part' && row.level !== 'info'), id = `obr-finding-${n}`;
      const head = clickable(el('div', 'obr-find-head', icon(row.level), el('div', 'obr-main', row.words), row.target, icon(shown ? 'down' : 'right')), () => { view.open.set(key, !shown); render(); });
      head.setAttribute('aria-expanded', String(shown));
      const body = shown && el('div', 'obr-find-more', ...row.more);
      if (body) { body.id = id; head.setAttribute('aria-controls', id); }
      list.append(el('div', 'obr-find', head, body));
    }
    if (after.childElementCount) list.append(after);
    into.append(list, ...renderOffers());
  }

  /** Is the list of stops that could be added unfolded? Only then they are on the map, too. */
  const offersShown = () => view.open.get('offers') === true;

  /** Stops found beside the ways that the route does not have. Offers, no findings: a part of their own, in other colours, and folded. @returns {HTMLElement[]} */
  function renderOffers() {
    if (!open?.checks.halts.length) return [];
    const t = text(), { halts } = open.checks, shown = offersShown();
    // All bays of one bus station are one entry.
    /** @type {Array<{ name: string, list: NewHalt[] }>} */ const groups = [];
    for (const halt of halts) {
      const bays = !halt.extends && halt.name && groups.find((g) => !g.list[0].extends && !!bayIn(halt.name) && samePlace(g.name, halt.name) && g.list.some((h) => distance(h.points[0], halt.points[0]) < STATION));
      if (bays) bays.list.push(halt); else groups.push({ name: halt.name, list: [halt] });
    }
    const head = clickable(el('div', 'obr-offer-head', icon('add'), el('div', 'obr-main', el('b', '', t.offers(groups.length)), el('div', 'obr-muted', t.offersWhy)), icon(shown ? 'down' : 'right')), () => { view.open.set('offers', !shown); render(); });
    head.setAttribute('aria-expanded', String(shown));
    /** @param {NewHalt} halt @param {string} name */
    const line = (halt, name) => {
      const what = halt.members.map((m) => (m.role === 'stop' ? t.stop : t.platform)).join(' + '), kinds = el('span', 'obr-kinds');
      for (const m of halt.members) kinds.append(icon(m.role === 'stop' ? 'stop' : 'platform'));
      kinds.title = what;
      return el('div', 'obr-offer', el('div', 'obr-main', name, el('div', 'obr-muted', [halt.extends ? t.offerPart(what) : halt.after ? t.offerAfter(halt.after) : t.offerFirst, halt.unsure && t.hSide].filter(Boolean).join(' · '))), kinds,
        iconButton('target', t.show, () => showOnMap(halt.points)), iconButton('add', t.offerAdd(name), () => applyNewHalt(halt)));
    };
    return [el('div', 'obr-offers', head, ...(shown ? groups.flatMap(({ name, list }) => {
      if (list.length < 2) return [line(list[0], name || t.unnamed)];
      const key = `offers ${list[0].members[0].id}`, all = view.open.get(key) === true;
      const top = clickable(el('div', 'obr-offer', el('div', 'obr-main', placeName(name), el('div', 'obr-muted', t.offerBays(list.length))), iconButton('target', t.show, () => showOnMap(list.flatMap((h) => h.points))), icon(all ? 'down' : 'right')), () => { view.open.set(key, !all); render(); });
      top.setAttribute('aria-expanded', String(all));
      return [top, ...(all ? list.map((h) => { const row = line(h, h.name); row.classList.add('bay'); return row; }) : [])];
    }) : []), shown && el('div', 'obr-line', ruleLink('H07')))];
  }

  /** The way back and where it leaves this one. @param {HTMLElement} into */
  function renderCompare(into) {
    const t = text();
    if (open?.route.old) { into.append(el('div', 'obr-list', el('div', 'obr-box', t.cOld))); return; }
    const found = readBack();
    if (!open || !found) return;
    const { route } = open, { other, list, sections, shared, onlyHere, onlyThere } = found, unloaded = open.checks.unloaded;
    const load = (/** @type {string[]} */ ids, /** @type {string} */ label) => {
      const busy = ids.some((id) => loading.has(id)), go = button(busy ? t.loading : label, () => { loadRoutes(ids); }, 'main');
      go.disabled = busy;
      return go;
    };
    const box = el('div', 'obr-list');
    into.append(box);
    if (!other) { box.append(el('div', 'obr-box', t.cNone, unloaded.length > 0 && el('div', 'obr-line', load(unloaded, t.loadVariants)))); return; }
    const { id, tags } = other.relation;
    box.append(el('div', 'obr-box', el('b', '', shortName(tags)), el('div', 'obr-line', ...stateTags(other)), el('div', 'obr-line', button(t.openLine, () => openRoute(id)),
      list.length > 1 && button(`${t.cOther} (${list.length})`, () => { view.other = list[(list.indexOf(other) + 1) % list.length].relation.id; render(); }))));
    const partial = [route, other].filter((r) => r.missing).map((r) => r.relation.id);
    if (partial.length) { box.append(el('div', 'obr-box warn', t.cPartial, el('div', 'obr-line', load(partial, t.load)))); return; }
    box.append(el('div', `obr-box${sections.some((f) => f.kind === 'differs') ? '' : ' good'}`, sections.length ? `${t.cShared(Math.round(shared * 100))}. ${sections.some((f) => f.kind === 'differs') ? '' : t.cClean}` : t.cSame));
    const part = (/** @type {Route} */ r, /** @type {Run | null} */ run) => (run ? r.items.slice(run.from, run.to + 1) : []);
    const usual = sections.filter((f) => f.kind !== 'differs');
    const toggle = usual.length > 0 && button(t.cNormal(usual.length), () => { view.usual = !view.usual; render(); });
    if (toggle) toggle.prepend(icon(view.usual ? 'down' : 'right'));
    for (const f of [...sections.filter((x) => x.kind === 'differs'), null, ...(view.usual ? usual : [])]) {
      if (!f) { box.append(...(toggle ? [toggle] : [])); continue; }
      const mine = part(route, f.own), theirs = part(other, f.other), odd = f.kind === 'differs';
      box.append(clickable(el('div', `obr-box obr-card${odd ? ' warn' : ''}`, el('div', 'obr-main', el('span', `obr-tag${odd ? ' warn' : ''}`, t.fork[f.kind]), odd && el('span', 'obr-muted', t.please),
        mine.length > 0 && el('div', '', `${t.cHere}: ${namesOf(mine)} (${Math.round(f.metres)} m)`), theirs.length > 0 && el('div', '', `${t.cThere}: ${namesOf(theirs)} (${Math.round(f.otherMetres)} m)`))), () => showOnMap(pointsOf([...mine, ...theirs]))));
    }
    if (onlyHere.length) box.append(el('div', 'obr-muted', `${t.cOnlyHere}: ${onlyHere.join(', ')}`));
    if (onlyThere.length) box.append(el('div', 'obr-muted', `${t.cOnlyThere}: ${onlyThere.join(', ')}`));
  }

  /** Below the list: what can be done with the selection, undo, reminder. */
  function renderFoot() {
    const t = text(), foot = el('div', 'obr-foot'), n = view.picked.size;
    if (n && view.tab === 'ways') {
      foot.append(el('b', '', t.picked(n)), el('div', 'obr-line', !open?.route.old && button(t.best, movePickedToBest, 'main'), button(t.remove, () => {
        if (open) applyOrder(open.route.items.filter((x) => !view.picked.has(x.key)), t.nRemoved(refOf(open.route.relation)));
      }), button(t.clear, () => { view.picked.clear(); render(); })));
    } else foot.append(el('div', 'obr-muted', { ways: t.hint, halts: t.siteHint, checks: t.hintChecks, compare: t.hintCompare }[view.tab]));
    if (view.message) foot.append(saying('info', el('b', '', view.message)));
    if (context.history().hasChanges()) {
      const revert = button(t.undo, () => { if (context.mode()?.id !== 'save') context.undo(); });
      revert.title = context.history().undoAnnotation() ?? '';
      revert.prepend(icon('undo'));
      foot.append(el('div', 'obr-line', revert, el('span', 'obr-muted obr-main', t.manual)));
    }
    return foot;
  }

  // --- Drag and drop --------------------------------------------------------------
  // With pointer events instead of the browser's drag and drop: works by touch, scrolls
  // while dragging, and iD's own drop handling (for files) stays out of it.

  let dragging = false;

  /** @param {PointerEvent} down @param {number} key  Key of the way, or index of the halt. */
  function startDrag(down, key) {
    if (down.button || !open || /** @type {Element} */ (down.target).closest('button')) return;
    const x0 = down.clientX, y0 = down.clientY, ways = view.tab === 'ways', { route, halts } = open;
    /** @type {HTMLElement | null} */ let ghost = null;
    /** @type {HTMLElement | null} */ let mark = null;
    let place = -1, x = x0, y = y0;
    /** @type {ReturnType<typeof setInterval> | undefined} */ let timer;
    let hoverSection = '', hoverSince = 0;
    /** @type {Map<number, Analysis>} */ const tried = new Map();

    const begin = () => {
      dragging = true;
      if (ways && !view.picked.has(key)) { view.picked.clear(); view.picked.add(key); view.anchor = key; }
      render();
      const t = text();
      ghost = el('div', 'obr-ghost', ways ? `${t.waysCount(view.picked.size)}: ${namesOf(route.items.filter((i) => view.picked.has(i.key)))}` : halts[key].name || t.unnamed);
      document.body.append(ghost);
      timer = setInterval(tick, 30);
    };
    /** Scrolls near the edges and opens sections the pointer rests on. */
    const tick = () => {
      if (!scroller) return;
      const box = scroller.getBoundingClientRect(), edge = 45;
      if (x > box.left - 40 && x < box.right + 40) {
        if (y < box.top + edge) scroller.scrollTop -= Math.min(18, (box.top + edge - y) / 3);
        else if (y > box.bottom - edge) scroller.scrollTop += Math.min(18, (y - box.bottom + edge) / 3);
      }
      const head = /** @type {HTMLElement | null} */ (document.elementFromPoint(x, y)?.closest('.obr-halt[data-section]') ?? null);
      const id = head?.dataset.section ?? '';
      if (id !== hoverSection) { hoverSection = id; hoverSince = Date.now(); }
      else if (id && Date.now() - hoverSince > 600) {
        const s = sectionsOf().find((one) => one.id === id);
        if (s && s.to > s.from && !isOpen(s)) { view.open.set(id, true); mark = null; render(); }
        hoverSince = Infinity;
      }
      aim();
    };
    /** Finds the place under the pointer and shows what dropping there would do. */
    const aim = () => {
      if (!scroller) return;
      const box = scroller.getBoundingClientRect();
      const row = x >= box.left && x <= box.right && y >= box.top && y <= box.bottom ? /** @type {HTMLElement | null} */ (document.elementFromPoint(x, y)?.closest('.obr [data-at]') ?? null) : null;
      if (!row) { place = -1; mark?.remove(); mark = null; return; }
      const r = row.getBoundingClientRect(), upper = y < r.top + r.height / 2;
      place = Number(upper ? row.dataset.at : row.dataset.end);
      if (!mark?.isConnected) { mark = el('div', 'obr-drop'); scroller.append(mark); }
      mark.style.top = `${(upper ? r.top : r.bottom) - box.top + scroller.scrollTop - 1}px`;
      if (!ways || route.old) { mark.className = 'obr-drop'; return; }
      let after = tried.get(place);
      if (!after) { after = moveTo(route.items, view.picked, place, route.road).after; tried.set(place, after); }
      const t = text(), better = after.cost < route.analysis.cost;
      mark.className = `obr-drop${better || !after.cost ? ' good' : ''}`;
      mark.replaceChildren(el('span', '', after.cost ? t.left(stateText(after)) : t.fits));
    };
    const onMove = (/** @type {PointerEvent} */ e) => {
      x = e.clientX; y = e.clientY;
      if (!dragging && Math.hypot(x - x0, y - y0) > 5) begin();
      if (!dragging || !ghost) return;
      e.preventDefault();
      ghost.style.left = `${x + 12}px`;
      ghost.style.top = `${y + 10}px`;
      aim();
    };
    const finish = (/** @type {boolean} */ drop) => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('keydown', onKey, true);
      clearInterval(timer);
      ghost?.remove(); mark?.remove();
      if (!dragging) return;
      dragging = false;
      // The click that follows belongs to the drag.
      const swallow = (/** @type {Event} */ e) => { e.stopPropagation(); e.preventDefault(); };
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      if (drop && place >= 0) {
        if (ways) movePicked(place);
        else if (place !== key && place !== key + 1) {
          const rest = halts.filter((_h, i) => i !== key);
          rest.splice(place > key ? place - 1 : place, 0, halts[key]);
          applyHalts(rest);
        }
      }
      refresh();
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKey = (/** @type {KeyboardEvent} */ e) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); finish(false); } };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('keydown', onKey, true);
  }

  // ===========================================================================
  // Start, once iD's map exists
  // ===========================================================================

  function start() {
    started = true;
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    context.history().on('change.obr', refresh).on('merge.obr', () => { loads++; refresh(); }).on('reset.obr', refresh).on('restore.obr', refresh);
    context.on('enter.obr', (/** @type {any} */ mode) => {
      view.saving = mode?.id === 'save';
      // Last chance before the upload: show routes that this session has broken.
      if (view.saving && settings.enabled && harmedRoutes().length) { frame.collapsed = false; openRoute(null); }
      refresh();
    });
    context.map().on('drawn.obr', draw);
    window.addEventListener('resize', placePanel);
    helper = migration?.assistant(helperApi(), { passesOf, distance, sameStop }) ?? null;
    window.postMessage({ __obr: 'ready' }, location.origin);
    refresh();
  }
})();
