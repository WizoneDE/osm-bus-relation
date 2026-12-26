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
 * @typedef {Record<string, string>} Tags
 * @typedef {[number, number]} Point                                 Longitude, latitude.
 * @typedef {{ id: string, nodes: string[], tags: Tags }} Way
 * @typedef {{ id: string, type: string, role: string }} Member
 * @typedef {{ key: number, member: Member, way: Way | null }} Item   A way of the route; way = null: not loaded.
 * @typedef {{ enter: string, leave: string, ring: Set<string> | null, unknown: boolean, wrong: boolean }} Pass
 * @typedef {{ from: number, to: number, wrong: boolean }} Run
 * @typedef {{ passes: Pass[], gaps: number[], wrong: number[], missing: number[], cost: number, runs: Run[] }} Analysis
 * @typedef {'move' | 'add' | 'replace' | 'remove'} Kind
 * @typedef {{ kind: Kind, order: Item[], moved: Item[], added: Item[], removed: Item[], after: Analysis, unique: boolean }} Suggestion
 * @typedef {(node: string) => Way[]} WaysAt
 * @typedef {{ members: Member[], indexes: number[], name: string, at: number, metres: number, far: boolean, misplaced: boolean }} Halt
 */

(() => {
  // ===========================================================================
  // 1. Route logic
  // ===========================================================================

  /** Routes on roads and on rails; only roads have oneway rules here. */
  const ROAD_ROUTES = new Set(['bus', 'trolleybus', 'coach', 'share_taxi', 'minibus']);
  const RAIL_ROUTES = new Set(['tram', 'light_rail', 'subway', 'train', 'monorail']);
  const GAP_COST = 100;
  const WRONG_COST = 30;
  /** Only runs up to this length are re-ordered way by way. */
  const SHORT_RUN = 12;
  /** With more pieces than this the order says too little to suggest anything. */
  const MAX_RUNS = 30;

  const isStopRole = (/** @type {string} */ role) => /^(stop|platform)/.test(role || '');
  const isRouteWay = (/** @type {Member} */ m) => m.type === 'way' && !isStopRole(m.role);

  /** @param {Tags} tags */
  const isRoute = (tags) => tags.type === 'route' && (ROAD_ROUTES.has(tags.route) || RAIL_ROUTES.has(tags.route));

  /** Older scheme: both directions in one relation, told apart by roles. Its order cannot be checked as one drive. @param {Tags} tags @param {Member[]} members */
  const isOldScheme = (tags, members) => tags['public_transport:version'] !== '2'
    && members.some((m) => m.type === 'way' && /^(forward|backward)/.test(m.role || ''));

  /** Allowed directions of a way for the route. @param {Tags} tags @param {boolean} road @returns {{ forward: boolean, backward: boolean }} */
  function directions(tags, road) {
    if (!road) return { forward: true, backward: true };
    const implied = tags.junction === 'roundabout' || tags.junction === 'circular' || tags.highway === 'motorway' ? 'yes' : 'no';
    const value = tags['oneway:bus'] ?? tags['oneway:psv'] ?? tags['oneway:motor_vehicle'] ?? tags['oneway:vehicle'] ?? tags.oneway ?? implied;
    const opposite = [tags.busway, tags['busway:left'], tags['busway:right'], tags['busway:both']].some((v) => /^opposite/.test(v || ''));
    if (opposite) return { forward: true, backward: true };
    if (/^(yes|true|1)$/.test(value)) return { forward: true, backward: false };
    if (/^(-1|reverse)$/.test(value)) return { forward: false, backward: true };
    return { forward: true, backward: true };
  }

  /** @type {Pass} */
  const UNKNOWN = { enter: '', leave: '', ring: null, unknown: true, wrong: false };

  /** The ways a route can drive along this member. @param {Item} item @param {boolean} road @returns {Pass[]} */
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
   * @param {Item[]} items @param {boolean} road @returns {Analysis}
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

  /** Nodes where the route can leave (or enter) the piece whose last (first) member this is. @param {Item} item @param {boolean} road @param {'enter' | 'leave'} side @param {Pass} pass @param {boolean} alone */
  function doors(item, road, side, pass, alone) {
    const list = alone ? passesOf(item, road).filter((p) => !p.wrong) : [pass];
    return new Set(list.flatMap((p) => (p.ring ? [...p.ring] : [p[side]])));
  }

  /**
   * All orders in which some of the pool's ways lead from one of the start nodes to one of the target nodes.
   * @param {Set<string>} starts @param {Set<string>} targets @param {Item[]} pool @param {boolean} road @returns {Item[][]}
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

  /** Re-orderings that make the route better, best first. @param {Item[]} items @param {boolean} road @param {Analysis} now */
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

  /** @param {Point} a @param {Point} b  Metres. */
  function distance(a, b) {
    const rad = Math.PI / 180;
    return Math.hypot((b[0] - a[0]) * Math.cos((a[1] + b[1]) / 2 * rad), b[1] - a[1]) * 111195;
  }

  /**
   * Shortest legal drive over loaded roads that are not in `avoid`.
   * @param {Set<string>} starts @param {Set<string>} targets @param {WaysAt} waysAt @param {(w: Way) => number} lengthOf
   * @param {Set<string>} avoid @param {boolean} road @returns {Way[] | null}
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
   * @param {Item[]} items @param {boolean} road @param {{ waysAt: WaysAt, lengthOf: (w: Way) => number }} [network]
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

  /** Closes a gap, or drives round a wrong oneway, over roads the route does not use there yet. @param {Item[]} items @param {boolean} road @param {Analysis} now @param {{ waysAt: WaysAt, lengthOf: (w: Way) => number }} network @param {() => number} newKey @returns {Suggestion | null} */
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

  /** A short piece the route is better off without. @param {Item[]} items @param {boolean} road @param {Analysis} now @returns {Suggestion | null} */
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
   * @param {Item[]} items @param {Set<number>} keys @param {number} at @param {boolean} road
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

  /** Best place for a way that is not in the route yet. @param {Item[]} items @param {Item} item @param {boolean} road */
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

  /** Role a stop or platform should have, judged by its tags; null = it is neither. @param {Tags} tags @returns {'stop' | 'platform' | null} */
  function roleFor(tags) {
    if (tags.public_transport === 'stop_position') return 'stop';
    if (tags.public_transport === 'platform' || tags.highway === 'platform' || tags.railway === 'platform' || tags.highway === 'bus_stop') return 'platform';
    return null;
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
      const at = partner ? rest.indexOf(partner) + (role === 'stop' && partner.role.startsWith('platform') ? 0 : 1) : 0;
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

  /** PTv2 wants stops and platforms first, then the ways. @param {Member[]} members @returns {Member[] | null}  null = already so. */
  function stopsFirst(members) {
    const firstWay = members.findIndex(isRouteWay);
    if (firstWay < 0 || !members.slice(firstWay).some((m) => isStopRole(m.role))) return null;
    return [...members.filter((m) => isStopRole(m.role)), ...members.filter((m) => !isStopRole(m.role))];
  }

  // --- Stops along the route --------------------------------------------------

  /** Distance of a point to a line and how far along it the nearest point lies. @param {Point} p @param {Point[]} line */
  function nearest(p, line) {
    const kx = Math.cos(p[1] * Math.PI / 180) * 111195, ky = 111195;
    let best = Infinity, along = 0, walked = 0;
    for (let i = 1; i < line.length; i++) {
      const ax = (line[i - 1][0] - p[0]) * kx, ay = (line[i - 1][1] - p[1]) * ky;
      const dx = (line[i][0] - p[0]) * kx - ax, dy = (line[i][1] - p[1]) * ky - ay;
      const len = Math.hypot(dx, dy);
      const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (len * len))) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best) { best = d; along = walked + t * len; }
      walked += len;
    }
    return { distance: best, along, length: walked };
  }

  /**
   * Groups stop and platform members into halts and finds where the route passes them.
   * A halt is misplaced if it is not part of the longest sequence in driving order.
   * @param {Member[]} members
   * @param {(m: Member) => { name: string, points: Point[] } | null} describe   null = not loaded
   * @param {Point[][]} lines   Geometry of the route's ways in driving direction; empty = unknown
   * @returns {Halt[]}
   */
  function haltsOf(members, describe, lines) {
    /** @type {Array<Halt & { points: Point[], kinds: string[], places: Array<{ at: number, metres: number, distance: number }> }>} */ const halts = [];
    members.forEach((m, index) => {
      if (!isStopRole(m.role)) return;
      const info = describe(m);
      const kind = m.role.startsWith('stop') ? 'stop' : 'platform';
      const points = info?.points ?? [];
      const last = halts[halts.length - 1];
      const near = last?.points.length && points.length ? Math.min(...points.map((p) => distance(p, last.points[0]))) < 120 : false;
      const sameName = !last?.name || !info?.name || last.name === info.name;
      if (last && near && sameName && !last.kinds.includes(kind) && last.indexes[last.indexes.length - 1] === index - 1) {
        last.members.push(m); last.indexes.push(index); last.kinds.push(kind);
        last.name ||= info?.name ?? '';
        // The stop position lies on the road, so it is the better measure.
        if (kind === 'stop') last.points = points;
      } else {
        halts.push({ members: [m], indexes: [index], kinds: [kind], points, name: info?.name ?? '', at: -1, metres: 0, far: false, misplaced: false, places: [] });
      }
    });

    /** @type {number[]} */ const offsets = [];
    let total = 0;
    for (const line of lines) {
      offsets.push(total);
      for (let i = 1; i < line.length; i++) total += distance(line[i - 1], line[i]);
    }
    for (const halt of halts) {
      if (!halt.points.length) continue;
      const all = lines.map((line, at) => {
        let best = { distance: Infinity, along: 0 };
        for (const p of halt.points) { const n = nearest(p, line); if (n.distance < best.distance) best = n; }
        return { at, metres: offsets[at] + best.along, distance: best.distance };
      }).filter((x) => x.distance < 80);
      const closest = Math.min(...all.map((x) => x.distance));
      // Of neighbouring ways only the closest counts; the route may come by again later.
      for (const x of all.filter((y) => y.distance < closest + 20)) {
        const last = halt.places[halt.places.length - 1];
        if (last && x.metres - last.metres < 150) { if (x.distance < last.distance - 0.1) halt.places[halt.places.length - 1] = x; }
        else halt.places.push(x);
      }
      halt.far = !halt.places.length && lines.some((l) => l.length > 0);
    }

    // Longest sequence of halts whose places do not go backwards.
    const TOLERANCE = 30;
    /** @type {Array<{ halt: number, place: number, size: number, from: number }>} */ const chain = [];
    halts.forEach((halt, h) => halt.places.forEach((place, p) => {
      let size = 1, from = -1;
      chain.forEach((c, i) => {
        if (c.halt < h && c.size + 1 > size && halts[c.halt].places[c.place].metres <= place.metres + TOLERANCE) { size = c.size + 1; from = i; }
      });
      chain.push({ halt: h, place: p, size, from });
    }));
    let end = chain.reduce((best, c, i) => (best < 0 || c.size > chain[best].size ? i : best), -1);
    for (const halt of halts) halt.misplaced = halt.places.length > 0;
    for (; end >= 0; end = chain[end].from) {
      const halt = halts[chain[end].halt], place = halt.places[chain[end].place];
      halt.misplaced = false; halt.at = place.at; halt.metres = place.metres;
    }
    for (const halt of halts) if (halt.misplaced) { const [p] = [...halt.places].sort((a, b) => a.distance - b.distance); halt.at = p.at; halt.metres = p.metres; }
    return halts.map(({ members: list, indexes, name, at, metres, far, misplaced }) => ({ members: list, indexes, name, at, metres, far, misplaced }));
  }

  /** Halts in driving order; those without a known place stay behind their predecessor. @param {Halt[]} halts */
  function sortedHalts(halts) {
    const result = halts.filter((h) => !h.misplaced);
    for (const halt of halts.filter((h) => h.misplaced)) {
      let at = result.findIndex((h) => h.at >= 0 && h.metres > halt.metres);
      if (at < 0) at = result.length;
      result.splice(at, 0, halt);
    }
    return result;
  }

  if (typeof module !== 'undefined') {
    module.exports = { analyse, suggest, moveTo, placeNew, withWays, withStops, withRoles, roleFor, stopsFirst, haltsOf, sortedHalts, directions, isRoute, isOldScheme, isRouteWay, distance };
    return;
  }

  // ===========================================================================
  // Texts
  // ===========================================================================

  const plural = (/** @type {number} */ n, /** @type {string} */ one, /** @type {string} */ many) => `${n} ${n === 1 ? one : many}`;
  const TEXT = {
    de: {
      title: 'Buslinien', drag: 'Ziehen verschiebt das Fenster', collapse: 'Einklappen', expand: 'Ausklappen', back: 'Zur Übersicht',
      map: 'Linie auf der Karte ein- oder ausblenden', whole: 'Ganze Linie', wholeTip: 'Karte so verschieben, dass die ganze Linie zu sehen ist', select: 'In iD öffnen', selectTip: 'Relation in iD auswählen',
      atSelection: 'Am gewählten Objekt', changed: 'Von deiner Bearbeitung betroffen', others: 'Weitere im geladenen Bereich', none: 'Keine Linien im geladenen Bereich. Karte näher heranholen oder eine Straße wählen.',
      ok: 'Reihenfolge stimmt', okSoFar: 'geladener Teil ohne Fehler', gaps: (/** @type {number} */ n) => plural(n, 'Lücke', 'Lücken'), wrong: (/** @type {number} */ n) => `${n}× gegen Einbahn`,
      fresh: 'neu durch deine Bearbeitung', old: 'altes Schema, keine Prüfung',
      missing: (/** @type {number} */ n, /** @type {number} */ all) => `Nicht vollständig geladen: ${n} von ${all} Mitgliedern fehlen`,
      missingWhy: 'iD lädt nur den Kartenausschnitt. Erst mit allen Mitgliedern lassen sich Lücken sicher erkennen und Wege verschieben.',
      load: 'Jetzt nachladen', loadShort: 'Nachladen', loadAll: (/** @type {number} */ n) => `Alle ${n} unvollständigen Linien nachladen`, loading: 'wird geladen …', loadFailed: 'Nachladen fehlgeschlagen. Bitte noch einmal versuchen.',
      ways: 'Fahrweg', halts: 'Haltestellen', waysCount: (/** @type {number} */ n) => plural(n, 'Weg', 'Wege'), start: 'Anfang bis zur ersten Haltestelle', unnamed: 'ohne Namen', notLoaded: 'nicht geladen',
      gap: 'Lücke', apart: (/** @type {number} */ m) => `${m} m Abstand`, midway: 'Die Wege berühren sich nur mittendrin: Weg dort teilen.', pickAbove: (/** @type {number} */ n) => `↑ Block wählen (${n})`, pickBelow: (/** @type {number} */ n) => `↓ Block wählen (${n})`, here: 'Auswahl hier einfügen',
      against: 'gegen die Einbahnrichtung', oneway: 'Einbahnstraße', next: 'Nächster Fehler ↓',
      picked: (/** @type {number} */ n) => `${plural(n, 'Weg', 'Wege')} gewählt: an die richtige Stelle ziehen`, best: 'An beste Stelle', bestNone: 'Keine bessere Stelle gefunden.', remove: 'Aus Linie nehmen', clear: 'Abwählen', show: 'Zeigen', apply: 'Übernehmen', applyAll: (/** @type {number} */ n) => `Alle ${n} übernehmen`,
      hint: 'Klick wählt (⇧ Bereich, ⌘/Strg einzeln), Ziehen verschiebt.', hintHalts: 'Ziehen ändert die Reihenfolge der Haltestellen.',
      suggestion: 'Vorschlag', sMove: (/** @type {number} */ n, /** @type {string} */ what, /** @type {string} */ where) => `${plural(n, 'Weg', 'Wege')} (${what}) umsetzen: ${where}`,
      sAdd: (/** @type {number} */ n, /** @type {string} */ what, /** @type {string} */ where) => `${plural(n, 'Weg fehlt', 'Wege fehlen')} (${what}): einfügen ${where}`,
      sReplace: (/** @type {number} */ n, /** @type {string} */ what, /** @type {number} */ out) => `Fahrweg ersetzen: ${plural(n, 'neuer Weg', 'neue Wege')} (${what}) statt ${out}`,
      sRemove: (/** @type {number} */ n, /** @type {string} */ what) => `${plural(n, 'Weg passt', 'Wege passen')} nirgends (${what}): aus der Linie nehmen`,
      behind: (/** @type {string} */ way) => `hinter „${way}“`, atStart: 'an den Anfang', near: (/** @type {string} */ halt) => `, nach Halt „${halt}“`,
      then: (/** @type {string} */ state) => `Danach: ${state}`, clean: 'alles in Ordnung', unique: 'eindeutig', check: 'bitte auf der Karte prüfen',
      noIdea: 'Kein automatischer Vorschlag. Weg in der Liste an die richtige Stelle ziehen, oder fehlendes Straßenstück in iD wählen und einfügen.',
      noRole: (/** @type {number} */ n) => `${n}× Haltestelle ohne Rolle`, nRoles: (/** @type {string} */ ref) => `Linie ${ref}: Rollen der Haltestellen ergänzt`,
      roleless: (/** @type {number} */ n, /** @type {string} */ names) => `${plural(n, 'Haltestelle hat', 'Haltestellen haben')} keine Rolle und ${n === 1 ? 'steht' : 'stehen'} zwischen den Wegen (${names}). Rolle setzen und bei der Haltestelle einsortieren.`,
      stopsFirst: 'Haltestellen stehen zwischen den Wegen. Üblich ist: erst alle Haltestellen, dann die Wege.', sortHalts: (/** @type {number} */ n) => `${plural(n, 'Haltestelle steht', 'Haltestellen stehen')} nicht in Fahrtreihenfolge.`, haltsAfter: 'Die Reihenfolge der Haltestellen wird geprüft, sobald der Fahrweg keine Lücken mehr hat.',
      listed: (/** @type {number} */ n) => `in der Liste an Stelle ${n}`, far: 'weit weg vom Fahrweg', stop: 'Halteposition', platform: 'Steig',
      insert: (/** @type {string} */ name) => `Gewählten Weg „${name}“ in die Linie einfügen`, fits: 'passt: keine Fehler', left: (/** @type {string} */ state) => `danach: ${state}`,
      undo: '↶ Rückgängig', manual: 'Noch nicht hochgeladen. Speichern wie immer über iD.', saving: 'iD speichert gerade: Änderungen erst nach Abbrechen des Speicherns möglich.', modal: 'Bitte zuerst die offene Frage von iD beantworten.', stale: 'Die Linie hat sich inzwischen geändert. Bitte noch einmal.',
      beforeSave: (/** @type {number} */ n) => `Vor dem Hochladen prüfen: ${plural(n, 'Linie hat', 'Linien haben')} durch deine Bearbeitung neue Fehler.`,
      nMoved: (/** @type {string} */ ref, /** @type {number} */ n) => `Linie ${ref}: ${plural(n, 'Weg', 'Wege')} verschoben`, nWays: (/** @type {string} */ ref) => `Linie ${ref}: Fahrweg ergänzt`, nRemoved: (/** @type {string} */ ref) => `Linie ${ref}: Weg entfernt`, nHalts: (/** @type {string} */ ref) => `Linie ${ref}: Haltestellen geordnet`,
    },
    en: {
      title: 'Bus routes', drag: 'Drag to move the window', collapse: 'Collapse', expand: 'Expand', back: 'Back to the list',
      map: 'Show or hide the route on the map', whole: 'Whole route', wholeTip: 'Move the map to show the whole route', select: 'Open in iD', selectTip: 'Select the relation in iD',
      atSelection: 'At the selected feature', changed: 'Affected by your edits', others: 'Others in the loaded area', none: 'No routes in the loaded area. Zoom in or select a road.',
      ok: 'order is correct', okSoFar: 'no errors in the loaded part', gaps: (/** @type {number} */ n) => plural(n, 'gap', 'gaps'), wrong: (/** @type {number} */ n) => `${n}× against oneway`,
      fresh: 'new, caused by your edits', old: 'old scheme, not checked',
      missing: (/** @type {number} */ n, /** @type {number} */ all) => `Not fully loaded: ${n} of ${all} members are missing`,
      missingWhy: 'iD only loads the visible area. Gaps can be found reliably, and ways moved, once all members are there.',
      load: 'Load now', loadShort: 'Load', loadAll: (/** @type {number} */ n) => `Load all ${n} incomplete routes`, loading: 'loading …', loadFailed: 'Loading failed. Please try again.',
      ways: 'Ways', halts: 'Stops', waysCount: (/** @type {number} */ n) => plural(n, 'way', 'ways'), start: 'Start to the first stop', unnamed: 'unnamed', notLoaded: 'not loaded',
      gap: 'Gap', apart: (/** @type {number} */ m) => `${m} m apart`, midway: 'The ways only touch midway: split the way there.', pickAbove: (/** @type {number} */ n) => `↑ Select block (${n})`, pickBelow: (/** @type {number} */ n) => `↓ Select block (${n})`, here: 'Insert selection here',
      against: 'against the oneway direction', oneway: 'oneway', next: 'Next error ↓',
      picked: (/** @type {number} */ n) => `${plural(n, 'way', 'ways')} selected: drag to the right place`, best: 'To the best place', bestNone: 'No better place found.', remove: 'Remove from route', clear: 'Deselect', show: 'Show', apply: 'Apply', applyAll: (/** @type {number} */ n) => `Apply all ${n}`,
      hint: 'Click selects (⇧ range, ⌘/Ctrl single), dragging moves.', hintHalts: 'Dragging changes the order of the stops.',
      suggestion: 'Suggestion', sMove: (/** @type {number} */ n, /** @type {string} */ what, /** @type {string} */ where) => `Move ${plural(n, 'way', 'ways')} (${what}) ${where}`,
      sAdd: (/** @type {number} */ n, /** @type {string} */ what, /** @type {string} */ where) => `${plural(n, 'way is', 'ways are')} missing (${what}): insert ${where}`,
      sReplace: (/** @type {number} */ n, /** @type {string} */ what, /** @type {number} */ out) => `Replace the path: ${plural(n, 'new way', 'new ways')} (${what}) instead of ${out}`,
      sRemove: (/** @type {number} */ n, /** @type {string} */ what) => `${plural(n, 'way fits', 'ways fit')} nowhere (${what}): remove from the route`,
      behind: (/** @type {string} */ way) => `behind “${way}”`, atStart: 'to the start', near: (/** @type {string} */ halt) => `, after stop “${halt}”`,
      then: (/** @type {string} */ state) => `Afterwards: ${state}`, clean: 'all in order', unique: 'unambiguous', check: 'please check on the map',
      noIdea: 'No automatic suggestion. Drag the way to its place in the list, or select the missing road in iD and insert it.',
      noRole: (/** @type {number} */ n) => `${n}× stop without role`, nRoles: (/** @type {string} */ ref) => `Route ${ref}: added roles of stops`,
      roleless: (/** @type {number} */ n, /** @type {string} */ names) => `${plural(n, 'stop has', 'stops have')} no role and ${n === 1 ? 'is' : 'are'} listed among the ways (${names}). Set the role and move to the stop it belongs to.`,
      stopsFirst: 'Stops are listed between the ways. Usual order: all stops first, then the ways.', sortHalts: (/** @type {number} */ n) => `${plural(n, 'stop is', 'stops are')} not in driving order.`, haltsAfter: 'The order of the stops is checked once the ways have no gaps.',
      listed: (/** @type {number} */ n) => `number ${n} in the list`, far: 'far away from the route', stop: 'stop position', platform: 'platform',
      insert: (/** @type {string} */ name) => `Insert the selected way “${name}” into the route`, fits: 'fits: no errors', left: (/** @type {string} */ state) => `then: ${state}`,
      undo: '↶ Undo', manual: 'Not uploaded yet. Save in iD as usual.', saving: 'iD is saving: cancel saving first to make changes.', modal: 'Please answer iD’s open question first.', stale: 'The route has changed in the meantime. Please try again.',
      beforeSave: (/** @type {number} */ n) => `Check before uploading: ${plural(n, 'route has', 'routes have')} new errors caused by your edits.`,
      nMoved: (/** @type {string} */ ref, /** @type {number} */ n) => `Route ${ref}: moved ${plural(n, 'way', 'ways')}`, nWays: (/** @type {string} */ ref) => `Route ${ref}: added ways`, nRemoved: (/** @type {string} */ ref) => `Route ${ref}: removed way`, nHalts: (/** @type {string} */ ref) => `Route ${ref}: sorted stops`,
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

  let settings = { enabled: true, line: true, halts: true, lang: /** @type {'de' | 'en'} */ ('de') };
  let started = false;
  const text = () => TEXT[settings.lang];

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.__obr !== 'settings') return;
    const s = msg.settings ?? {};
    settings = { enabled: s.enabled !== false, line: s.line !== false, halts: s.halts !== false, lang: s.lang === 'en' ? 'en' : 'de' };
    if (started) refresh();
  });

  // iD is ready once its map exists.
  const waitForMap = setInterval(() => {
    if (context?.graph && document.querySelector('.main-map .layer-osm')) { clearInterval(waitForMap); start(); }
  }, 500);

  /**
   * @typedef {{ id: string, tags: Tags, members: Member[] }} Relation
   * @typedef {{ relation: Relation, items: Item[], road: boolean, old: boolean, analysis: Analysis, missing: number, roleless: Set<Member> }} Route
   */

  /** @param {any} graph @param {Relation} relation @returns {Route} */
  function readRoute(graph, relation) {
    const road = ROAD_ROUTES.has(relation.tags.route);
    // Stops and platforms without a role would otherwise look like ways the bus drives on.
    const roleless = new Set(relation.members.filter((m) => { const e = m.role ? null : graph.hasEntity(m.id); return e && roleFor(e.tags); }));
    const items = relation.members.filter((m) => isRouteWay(m) && !roleless.has(m)).map((member, key) => ({ key, member, way: /** @type {Way | null} */ (graph.hasEntity(member.id) ?? null) }));
    const missing = relation.members.filter((m) => m.type !== 'relation' && !graph.hasEntity(m.id)).length;
    const known = cache.get(relation);
    if (known && known.missing === missing && known.roleless.size === roleless.size && known.items.length === items.length && known.items.every((x, i) => x.way === items[i].way)) return known;
    const route = { relation, items, road, old: isOldScheme(relation.tags, relation.members), analysis: analyse(items, road), missing, roleless };
    cache.set(relation, route);
    return route;
  }
  /** @type {WeakMap<Relation, Route>} */ const cache = new WeakMap();

  const errorsOf = (/** @type {Analysis} */ a) => a.gaps.length + a.wrong.length;

  /** Errors that were not there before this editing session. @param {Route} route */
  function isWorse(route) {
    const base = context.history().base();
    const before = base.hasEntity(route.relation.id);
    if (!before || route.old) return false;
    return errorsOf(route.analysis) > errorsOf(readRoute(base, before).analysis);
  }

  /** Relations to list: at the selection, touched by the edits, all others loaded. @returns {Array<{ title: string, routes: Route[] }>} */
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
    /** @param {Iterable<string>} ids */
    const around = (ids) => {
      const found = [];
      for (const id of ids) {
        const e = graph.hasEntity(id);
        if (!e) continue;
        found.push(e, ...graph.parentRelations(e));
        if (e.type === 'node') for (const way of graph.parentWays(e)) found.push(...graph.parentRelations(way));
      }
      return found.filter((e) => e.type === 'relation');
    };
    const groups = [{ title: t.atSelection, routes: collect(around(context.selectedIDs())) },
      { title: t.changed, routes: collect(around(Object.keys(context.history().difference().changes()).filter((id) => id[0] !== 'n'))) }];
    const all = [];
    // The graph's list of entities inherits from the one that was loaded.
    for (const id in graph.entities) if (id[0] === 'r') all.push(graph.hasEntity(id));
    groups.push({ title: t.others, routes: collect(all) });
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

  /** One after the other, to spare the server. @param {string[]} ids */
  async function loadRoutes(ids) { for (const id of ids) await loadRoute(id); }

  const refOf = (/** @type {Relation} */ r) => r.tags.ref || r.tags.name || r.id;

  /**
   * The only place that changes data: one undoable step in iD's history.
   * @param {Route} route @param {Member[]} members @param {string} note
   */
  function edit(route, members, note) {
    if (context.mode()?.id === 'save' || context.inIntro()) { say(text().saving); return false; }
    // E.g. the question whether to restore unsaved changes: answer that first.
    if (!context.container().select('.modal').empty()) { say(text().modal); return false; }
    if (context.graph().hasEntity(route.relation.id) !== route.relation) { say(text().stale); refresh(); return false; }
    context.perform((/** @type {any} */ graph) => graph.replace(graph.entity(route.relation.id).update({ members })), note);
    return true;
  }

  // --- Geometry -----------------------------------------------------------------

  const locOf = (/** @type {string} */ node) => /** @type {Point | undefined} */ (context.graph().hasEntity(node)?.loc);
  const lineOf = (/** @type {Way} */ way) => /** @type {Point[]} */ (way.nodes.map(locOf).filter(Boolean));
  const lengthOf = (/** @type {Way} */ way) => { const l = lineOf(way); return l.reduce((sum, p, i) => sum + (i ? distance(l[i - 1], p) : 0), 0); };

  const DRIVABLE = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road|busway|bus_guideway)(_link)?$/;
  /** Loaded ways at a node that this kind of route may use. @param {Route} route @returns {WaysAt} */
  const networkOf = (route) => (node) => {
    const graph = context.graph(), entity = graph.hasEntity(node);
    if (!entity) return [];
    return graph.parentWays(entity).filter((/** @type {Way} */ { tags }) => {
      if (!route.road) return tags.railway === route.relation.tags.route || (route.relation.tags.route === 'train' && tags.railway === 'rail');
      const bus = tags.bus ?? tags.psv;
      if (tags.highway === 'pedestrian') return /^(yes|designated)$/.test(bus || '');
      if (!DRIVABLE.test(tags.highway || '')) return false;
      const access = bus ?? tags.motor_vehicle ?? tags.vehicle ?? tags.access;
      return !/^(no|private)$/.test(access || '');
    });
  };

  // ===========================================================================
  // 3. Panel, map layer, drag and drop
  // ===========================================================================

  const STORE = 'obr-panel';
  /** Place and size of the panel, kept between visits. @type {{ pos: { x: number, y: number } | null, collapsed: boolean }} */
  const frame = { pos: null, collapsed: false };
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) || '{}');
    if (Number.isFinite(saved?.pos?.x) && Number.isFinite(saved?.pos?.y)) frame.pos = { x: saved.pos.x, y: saved.pos.y };
    frame.collapsed = saved?.collapsed === true;
  } catch { /* unreadable – keep the defaults */ }
  const saveFrame = () => { try { localStorage.setItem(STORE, JSON.stringify(frame)); } catch { /* storage blocked */ } };

  // openstreetmap.org's Content Security Policy forbids style attributes and <style>, but allows this.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    .obr { position:fixed; right:56px; top:76px; z-index:1000; width:380px; max-width:calc(100vw - 8px); max-height:calc(100vh - 130px); display:flex; flex-direction:column; box-sizing:border-box;
      border-radius:8px; background:rgba(24,26,30,.96); color:#f1f3f4; font:12px/1.4 system-ui,sans-serif; user-select:none; box-shadow:0 4px 18px rgba(0,0,0,.45); overflow:hidden; }
    .obr * { box-sizing:border-box; }
    .obr button { font:inherit; color:inherit; border:0; border-radius:4px; background:rgba(255,255,255,.14); padding:3px 8px; margin:0; height:auto; min-height:24px; width:auto; cursor:pointer; text-align:left; }
    .obr button:hover { background:rgba(255,255,255,.26); }
    .obr button:focus-visible, .obr [tabindex]:focus-visible { outline:2px solid #8ab4f8; outline-offset:1px; }
    .obr button.main { background:#1a73e8; font-weight:600; }
    .obr button.main:hover { background:#3b8af0; }
    .obr button.on { background:#f1f3f4; color:#202124; font-weight:600; }
    .obr button:disabled { opacity:.5; cursor:default; }
    .obr-head { display:flex; gap:6px; align-items:center; padding:6px 8px; font-weight:600; background:#111316; flex:none; }
    .obr-grip { flex:1; min-width:0; cursor:move; touch-action:none; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .obr-top, .obr-foot { padding:6px 8px; flex:none; display:flex; flex-direction:column; gap:6px; }
    .obr-foot { border-top:1px solid #3c4043; background:#111316; }
    .obr-line { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
    .obr-scroll { flex:1 1 auto; min-height:90px; overflow-y:auto; overflow-x:hidden; position:relative; overscroll-behavior:contain; border-top:1px solid #3c4043; }
    .obr-muted { color:#a8adb3; }
    .obr-box { border-radius:6px; padding:6px 8px; background:#2b2f36; display:flex; flex-direction:column; gap:5px; }
    .obr-box.warn { background:#4d3500; } .obr-box.bad { background:#571b17; } .obr-box.good { background:#123d25; }
    .obr-ideas { max-height:200px; overflow-y:auto; display:flex; flex-direction:column; gap:6px; }
    .obr-title { padding:7px 8px 3px; font-weight:600; color:#a8adb3; }
    .obr-card { display:flex; gap:8px; align-items:center; padding:5px 8px; cursor:pointer; }
    .obr-card:hover, .obr-row:hover { background:rgba(255,255,255,.09); }
    .obr-ref { flex:none; min-width:36px; padding:1px 6px; border-radius:4px; text-align:center; font-weight:700; background:#1a73e8; color:#fff; }
    .obr-main { flex:1; min-width:0; overflow-wrap:anywhere; }
    .obr-tag { display:inline-block; border-radius:4px; padding:0 5px; margin:1px 4px 1px 0; background:#3c4043; }
    .obr-tag.good { background:#1e6b3c; } .obr-tag.bad { background:#b3261e; } .obr-tag.warn { background:#8a5a00; }
    .obr-halt { display:flex; gap:8px; align-items:center; padding:5px 8px 5px 6px; background:#2b2f36; cursor:pointer; position:sticky; top:0; z-index:2; border-top:1px solid #3c4043; }
    .obr-halt.drag { cursor:grab; position:static; background:none; touch-action:none; }
    .obr-dot { flex:none; min-width:24px; height:20px; line-height:16px; border-radius:10px; border:2px solid #fff; background:#0b57d0; color:#fff; text-align:center; font-weight:700; font-size:11px; padding:0 3px; }
    .obr-dot.bad { background:#b3261e; }
    .obr-row { display:flex; gap:6px; align-items:center; margin-left:17px; padding:3px 8px 3px 12px; border-left:3px solid #1a73e8; cursor:grab; touch-action:none; }
    .obr-row.stray { border-left-color:#e8710a; background:rgba(232,113,10,.16); }
    .obr-row.wrong { border-left-color:#d93025; } .obr-row.unknown { border-left-color:#80868b; border-left-style:dashed; cursor:default; }
    .obr-row.picked { background:#7a5b00; } .obr-row.current { box-shadow:inset 0 0 0 1px #8ab4f8; }
    .obr-num { flex:none; width:26px; text-align:right; color:#a8adb3; font-variant-numeric:tabular-nums; }
    .obr-gap { margin:0 8px 0 17px; padding:4px 8px; border-left:3px dotted #d93025; background:rgba(217,48,37,.25); display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
    .obr-drop { position:absolute; left:0; right:0; height:0; border-top:3px solid #fbbc04; z-index:3; pointer-events:none; }
    .obr-drop.good { border-top-color:#34a853; }
    .obr-drop span { position:absolute; right:6px; top:2px; padding:1px 7px; border-radius:4px; background:#fbbc04; color:#202124; font-weight:600; }
    .obr-drop.good span { background:#34a853; color:#fff; }
    .obr-ghost { position:fixed; z-index:1001; pointer-events:none; padding:3px 9px; border-radius:5px; background:#fbbc04; color:#202124; font:600 12px/1.4 system-ui,sans-serif; box-shadow:0 2px 8px rgba(0,0,0,.4); }
    .obr-map path, .obr-map line { fill:none; stroke-linecap:round; stroke-linejoin:round; }
    .obr-map .casing { stroke:#fff; stroke-width:9px; stroke-opacity:.75; }
    .obr-map .way { stroke:#1a73e8; stroke-width:5px; stroke-opacity:.85; }
    .obr-map .way.stray { stroke:#e8710a; } .obr-map .way.wrong { stroke:#d93025; }
    .obr-map .way.idea { stroke:#34a853; stroke-dasharray:9 7; }
    .obr-map .way.picked { stroke:#fbbc04; stroke-width:7px; stroke-opacity:1; }
    .obr-map .way.hover { stroke:#fbbc04; stroke-width:11px; stroke-opacity:.8; }
    .obr-map .arrow { stroke:#fff; stroke-width:2px; }
    .obr-map .gap { stroke:#d93025; stroke-width:3px; stroke-dasharray:3 7; }
    .obr-map .end { fill:#d93025; stroke:#fff; stroke-width:2px; }
    .obr-map .halt { fill:#0b57d0; stroke:#fff; stroke-width:2px; } .obr-map .halt.bad { fill:#b3261e; }
    .obr-map text { fill:#fff; font:700 11px system-ui,sans-serif; text-anchor:middle; dominant-baseline:central; }
  `);

  /** @type {HTMLDivElement | null} */ let panel = null;
  /** @type {HTMLElement | null} */ let scroller = null;
  /** What the panel shows. @type {{ id: string | null, tab: 'ways' | 'halts', picked: Set<number>, anchor: number, open: Map<string, boolean>, line: boolean, message: string, saving: boolean }} */
  const view = { id: null, tab: 'ways', picked: new Set(), anchor: -1, open: new Map(), line: true, message: '', saving: false };
  /** The opened route with everything derived from it. @type {null | { route: Route, halts: Halt[], cuts: Array<{ halt: Halt, number: number, cut: number }>, ideas: Suggestion[], stray: Set<number>, worse: boolean }} */
  let open = null;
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

  /** @param {Analysis} a @param {string} [good] */
  function stateText(a, good = text().clean) {
    const t = text();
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
    /** @type {Point[][]} */ const lines = items.map((x, i) => {
      if (!x.way) return [];
      const line = lineOf(x.way);
      return analysis.passes[i].enter && analysis.passes[i].enter !== x.way.nodes[0] ? line.reverse() : line;
    });
    const halts = haltsOf(relation.members, (m) => {
      const e = graph.hasEntity(m.id);
      if (!e) return null;
      const points = e.type === 'node' ? [e.loc] : e.type === 'way' ? lineOf(e) : [];
      return { name: e.tags.name || '', points };
    }, lines);
    let walked = 0;
    const middle = lines.map((line) => { let len = 0; line.forEach((p, i) => { if (i) len += distance(line[i - 1], p); }); walked += len; return walked - len / 2; });
    const cuts = halts.map((halt, i) => ({ halt, number: i + 1, cut: halt.metres < middle[halt.at] ? halt.at : halt.at + 1 }))
      .filter((c) => c.halt.at >= 0).sort((a, b) => a.cut - b.cut || a.number - b.number);
    // Short pieces next to a gap are the ones that probably stand in the wrong place.
    const longest = Math.max(0, ...analysis.runs.map((r) => r.to - r.from));
    /** @type {Set<number>} */ const stray = new Set();
    if (analysis.runs.length > 1) for (const r of analysis.runs) if (r.to - r.from < SHORT_RUN && r.to - r.from < longest) for (let i = r.from; i <= r.to; i++) stray.add(i);
    const same = open?.route === route ? open : null;
    open = { route, halts, cuts, stray, worse: isWorse(route), ideas: route.old || route.missing ? [] : same?.ideas ?? suggest(items, route.road, { waysAt: networkOf(route), lengthOf }) };
    if (!same) view.picked.clear();
  }

  /** @type {ReturnType<typeof setTimeout> | undefined} */ let pending;
  /** Reads everything again and redraws, at most a few times per second. */
  function refresh() {
    clearTimeout(pending);
    pending = setTimeout(() => {
      if (dragging) { refresh(); return; }
      if (settings.enabled) readOpen();
      const now = context.selectedIDs().join();
      const changed = now !== selection;
      selection = now;
      render();
      if (changed && open) revealSelection();
    }, 150);
  }

  /** @param {string | null} id */
  function openRoute(id) {
    view.id = id; view.picked.clear(); view.open.clear(); view.message = ''; view.tab = 'ways'; open = null;
    readOpen();
    render();
    if (scroller) scroller.scrollTop = 0;
    if (open) revealSelection();
  }

  /** Scrolls to the way that is selected in iD. */
  function revealSelection() {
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
    if (!edit(route, withWays(route.relation.members, order.map((x) => x.member), (m) => isRouteWay(m) && !route.roleless.has(m)), note)) return;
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
    if (edit(route, withStops(route.relation.members, halts.flatMap((h) => h.members)), text().nHalts(refOf(route.relation)))) { readOpen(); say(''); }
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
    if (edit(route, members, text().nRoles(refOf(route.relation)))) { readOpen(); say(''); }
  }

  /** @param {Suggestion} idea */
  function applyIdea(idea) {
    if (!open) return;
    const t = text(), ref = refOf(open.route.relation);
    const note = idea.kind === 'move' ? t.nMoved(ref, idea.moved.length) : idea.kind === 'remove' ? t.nRemoved(ref) : t.nWays(ref);
    applyOrder(idea.order, note, new Set([...idea.moved, ...idea.added].map((x) => x.key)));
  }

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
    if (!settings.enabled || !settings.line || !view.line || !open) { layer?.remove(); return; }
    layer ??= /** @type {SVGGElement} */ (svg('g', { class: 'obr-map', 'pointer-events': 'none' }));
    // iD removes its own layers when zoomed out; this one lives beside them, always on top.
    if (host.lastElementChild !== layer) host.append(layer);
    const { route: { items, analysis }, halts, stray, ideas } = open;
    const at = (/** @type {Point} */ p) => /** @type {Point} */ (context.projection(p));
    const [width, height] = context.map().dimensions();
    /** @type {Node[]} */ const under = [], /** @type {Node[]} */ lines = [], /** @type {Node[]} */ marks = [];
    /** @param {Way} way @param {string} name @param {Pass} [pass] */
    const addWay = (way, name, pass) => {
      const points = lineOf(way).map(at);
      if (points.length < 2 || points.every(([x]) => x < -200) || points.every(([x]) => x > width + 200) || points.every(([, y]) => y < -200) || points.every(([, y]) => y > height + 200)) return;
      const d = `M${points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}`;
      under.push(svg('path', { d, class: 'casing' }));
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
    items.forEach((x, i) => {
      if (x.way) addWay(x.way, [stray.has(i) && 'stray', analysis.passes[i].wrong && 'wrong', view.picked.has(x.key) && 'picked', hovered === x.key && 'hover'].filter(Boolean).join(' '), analysis.passes[i]);
    });
    for (const x of ideas[0]?.added ?? []) if (x.way) addWay(x.way, 'idea');
    for (const i of analysis.gaps) {
      const [a, b] = gapEnds(i);
      if (!a || !b) continue;
      const [p, q] = [at(a), at(b)];
      marks.push(svg('line', { class: 'gap', x1: p[0], y1: p[1], x2: q[0], y2: q[1] }), ...[p, q].map(([cx, cy]) => svg('circle', { class: 'end', cx, cy, r: 5 })));
    }
    if (settings.halts) {
      halts.forEach((halt, i) => {
        const e = context.graph().hasEntity((halt.members.find((m) => m.role.startsWith('stop')) ?? halt.members[0]).id);
        const loc = e?.loc ?? (e?.nodes && locOf(e.nodes[0]));
        if (!loc) return;
        const [x, y] = at(loc);
        if (x < -20 || y < -20 || x > width + 20 || y > height + 20) return;
        const small = context.map().zoom() < 14;
        marks.push(svg('circle', { class: `halt${haltIsBad(halt) ? ' bad' : ''}`, cx: x, cy: y, r: small ? 4 : 10 }));
        if (!small) marks.push(svg('text', { x, y }, String(i + 1)));
      });
    }
    layer.replaceChildren(...under, ...lines, ...marks);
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
    const grip = el('span', 'obr-grip', open ? open.route.relation.tags.name || `${t.title} ${refOf(open.route.relation)}` : `⠿ ${t.title}`);
    grip.title = open ? grip.textContent ?? '' : t.drag;
    grip.addEventListener('pointerdown', movePanel);
    const head = el('div', 'obr-head', open && button('‹', () => openRoute(null), '', t.back), grip,
      open && button('👁', () => { view.line = !view.line; render(); }, view.line ? 'on' : '', t.map),
      button(frame.collapsed ? '▸' : '▾', () => { frame.collapsed = !frame.collapsed; saveFrame(); render(); }, '', frame.collapsed ? t.expand : t.collapse));
    /** @type {Array<HTMLElement | null>} */ const parts = [head];
    scroller = null;
    if (!frame.collapsed) {
      scroller = el('div', 'obr-scroll');
      scroller.dataset.kind = open ? `${view.id} ${view.tab}` : 'list';
      if (open) { parts.push(renderTop(), scroller, renderFoot()); if (view.tab === 'ways') renderWays(scroller); else renderHalts(scroller); }
      else { const notice = renderList(scroller); parts.push(notice, scroller); }
    }
    panel.replaceChildren(.../** @type {HTMLElement[]} */ (parts.filter(Boolean)));
    if (scroller && scroller.dataset.kind === kind) scroller.scrollTop = scrolled;
    placePanel();
    draw();
  }

  /** @param {Route} route */
  function stateTags(route) {
    const t = text(), { analysis, relation: { id, members } } = route;
    if (route.old) return [el('span', 'obr-tag', t.old)];
    const bad = errorsOf(analysis);
    return [
      route.roleless.size > 0 && el('span', 'obr-tag warn', t.noRole(route.roleless.size)),
      bad ? el('span', 'obr-tag bad', stateText(analysis)) : el('span', `obr-tag${route.missing ? '' : ' good'}`, route.missing ? t.okSoFar : t.ok),
      isWorse(route) && el('span', 'obr-tag bad', t.fresh),
      route.missing > 0 && el('span', 'obr-tag warn', loading.has(id) ? t.loading : t.missing(route.missing, members.length)),
    ];
  }

  /** The list of routes. @param {HTMLElement} into @returns {HTMLElement | null} */
  function renderList(into) {
    const t = text(), groups = listRoutes();
    for (const { title, routes } of groups) {
      into.append(el('div', 'obr-title', title));
      for (const route of routes) {
        const { id, tags } = route.relation;
        const card = el('div', 'obr-card', el('span', 'obr-ref', tags.ref || '–'), el('div', 'obr-main', el('div', '', tags.name || `${tags.from || ''} → ${tags.to || ''}`), ...stateTags(route)));
        if (route.missing && !loading.has(id)) card.append(button(t.loadShort, () => loadRoute(id)));
        into.append(clickable(card, () => openRoute(id)));
      }
    }
    if (!groups.length) into.append(el('div', 'obr-title', t.none));
    const top = el('div', 'obr-top');
    const near = groups.filter((g) => g.title !== t.others).flatMap((g) => g.routes);
    const worse = near.filter(isWorse).length;
    if (view.saving && worse) top.append(el('div', 'obr-box bad', t.beforeSave(worse)));
    const partial = near.filter((r) => r.missing && !loading.has(r.relation.id)).map((r) => r.relation.id);
    if (partial.length > 1) top.append(button(t.loadAll(partial.length), () => { loadRoutes(partial); }));
    return top.childElementCount ? top : null;
  }

  /** Above the list: state, loading, suggestions, tabs. */
  function renderTop() {
    const t = text(), top = el('div', 'obr-top');
    if (!open) return top;
    const { route, ideas, halts } = open, { id, members } = route.relation;
    const misplaced = halts.filter((h) => h.misplaced).length;
    top.append(el('div', '', ...stateTags(route)));
    top.append(el('div', 'obr-line',
      button(t.whole, () => showOnMap(pointsOf(route.items), true), '', t.wholeTip),
      button(t.select, () => context.enter(iD.modeSelect(context, [id])), '', t.selectTip),
      errorsOf(route.analysis) > 0 && button(t.next, nextError)));
    if (route.missing) {
      const go = button(loading.has(id) ? t.loading : t.load, () => { loadRoute(id); }, 'main');
      go.disabled = loading.has(id);
      top.append(el('div', 'obr-box warn', el('b', '', t.missing(route.missing, members.length)), t.missingWhy, failed.has(id) && el('b', '', t.loadFailed), el('div', 'obr-line', go)));
    } else if (!route.old) {
      const list = el('div', 'obr-ideas');
      // Each suggestion builds on the one before, so only the first can be applied on its own.
      if (ideas.length) list.append(renderIdea(ideas[0]));
      else if (errorsOf(route.analysis)) list.append(el('div', 'obr-box', t.noIdea));
      const safe = ideas.findIndex((x) => x.kind !== 'move' || !x.unique);
      const sure = safe < 0 ? ideas.length : safe;
      if (sure > 1) list.append(button(t.applyAll(sure), () => {
        const steps = ideas.slice(0, sure), moved = new Set(steps.flatMap((x) => x.moved.map((y) => y.key)));
        applyOrder(steps[steps.length - 1].order, t.nMoved(refOf(route.relation), moved.size), moved);
      }));
      if (route.roleless.size) {
        const names = [...new Set([...route.roleless].map((m) => context.graph().entity(m.id).tags.name || m.id))].join(', ');
        list.prepend(el('div', 'obr-box good', t.roleless(route.roleless.size, names), el('div', 'obr-line',
          button(t.show, () => showOnMap([...route.roleless].flatMap((m) => { const e = context.graph().entity(m.id); return e.loc ? [e.loc] : lineOf(e); }))), button(t.apply, applyRoles, 'main'))));
      }
      const front = stopsFirst(members);
      if (front) list.append(el('div', 'obr-box', t.stopsFirst, el('div', 'obr-line', button(t.apply, () => { if (edit(route, front, t.nHalts(refOf(route.relation)))) refresh(); }, 'main'))));
      if (misplaced && !route.analysis.gaps.length) list.append(el('div', 'obr-box', t.sortHalts(misplaced), el('div', 'obr-line',
        button(t.show, () => { view.tab = 'halts'; render(); }), button(t.apply, () => applyHalts(sortedHalts(halts)), 'main'))));
      const chosen = context.selectedIDs().length === 1 && context.graph().hasEntity(context.selectedIDs()[0]);
      if (chosen?.type === 'way' && (route.road ? chosen.tags.highway : chosen.tags.railway) && !members.some((m) => m.id === chosen.id)) {
        const item = { key: route.items.length, member: { id: chosen.id, type: 'way', role: '' }, way: chosen };
        list.append(button(t.insert(nameOf(item)), () => applyOrder(placeNew(route.items, item, route.road).order, t.nWays(refOf(route.relation)), new Set([item.key]))));
      }
      if (list.childElementCount) top.append(list);
    }
    const tab = (/** @type {'ways' | 'halts'} */ name, /** @type {string} */ label) => button(label, () => { view.tab = name; render(); }, view.tab === name ? 'on' : '');
    top.append(el('div', 'obr-line', tab('ways', `${t.ways} (${route.items.length})`), tab('halts', `${t.halts} (${halts.length})`)));
    return top;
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
    return el('div', `obr-box${idea.unique && idea.kind === 'move' ? ' good' : ''}`,
      el('div', '', el('b', '', `${t.suggestion}: `), words),
      el('div', 'obr-muted', `${t.then(stateText(idea.after))} · ${idea.unique && idea.kind === 'move' ? t.unique : t.check}`),
      el('div', 'obr-line', button(t.show, () => {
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
    const all = [...new Set([...analysis.gaps, ...analysis.wrong])].sort((a, b) => a - b);
    lastError = all.find((i) => i > lastError) ?? all[0];
    view.tab = 'ways';
    render();
    reveal(lastError);
    showOnMap(pointsOf(items.slice(Math.max(0, lastError - 1), lastError + 1)));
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
      const head = el('div', 'obr-halt', el('span', `obr-dot${s.halt && haltIsBad(s.halt) ? ' bad' : ''}`, s.halt ? String(s.number) : '•'),
        el('div', 'obr-main', el('b', '', s.halt ? s.halt.name || t.unnamed : t.start), ' ', el('span', 'obr-muted', count ? t.waysCount(count) : ''),
          s.halt?.misplaced && !analysis.gaps.length && !route.missing && el('span', 'obr-tag bad', t.listed(s.number))),
        errors > 0 && el('span', 'obr-tag bad', '!'), count > 0 && el('span', 'obr-muted', shown ? '▾' : '▸'));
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
      const row = el('div', 'obr-gap', el('b', '', `✕ ${t.gap}`), a && b ? t.apart(Math.round(distance(a, b))) : '', midway ? t.midway : '',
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
        single && !pass.wrong && Object.assign(el('span', 'obr-muted', '➔'), { title: t.oneway }), el('span', 'obr-muted', x.way ? `${Math.round(lengthOf(x.way))} m` : ''));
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

  /** The halts in the order of the member list. @param {HTMLElement} into */
  function renderHalts(into) {
    if (!open) return;
    const t = text(), { halts, route } = open;
    if (route.analysis.gaps.length && !route.missing) into.append(el('div', 'obr-title', t.haltsAfter));
    halts.forEach((halt, i) => {
      const bad = haltIsBad(halt);
      const right = bad && halt.misplaced ? sortedHalts(halts).indexOf(halt) : -1;
      const row = el('div', 'obr-halt drag', el('span', `obr-dot${bad ? ' bad' : ''}`, String(i + 1)),
        el('div', 'obr-main', el('b', '', halt.name || t.unnamed), ' ', el('span', 'obr-muted', halt.members.map((m) => (m.role.startsWith('stop') ? t.stop : t.platform)).join(' + ')),
          bad && halt.far && el('span', 'obr-tag warn', t.far), right >= 0 && el('span', 'obr-tag bad', `→ ${right + 1}`)));
      Object.assign(row.dataset, { at: i, end: i + 1 });
      clickable(row, () => {
        const e = context.graph().hasEntity(halt.members[0].id);
        if (e) showOnMap(e.type === 'node' ? [e.loc] : e.nodes ? lineOf(e) : []);
      });
      if (!route.missing) row.addEventListener('pointerdown', (event) => startDrag(event, i));
      into.append(row);
    });
  }

  /** Below the list: what can be done with the selection, undo, reminder. */
  function renderFoot() {
    const t = text(), foot = el('div', 'obr-foot'), n = view.picked.size;
    if (n && view.tab === 'ways') {
      foot.append(el('b', '', t.picked(n)), el('div', 'obr-line', button(t.best, movePickedToBest, 'main'), button(t.remove, () => {
        if (open) applyOrder(open.route.items.filter((x) => !view.picked.has(x.key)), t.nRemoved(refOf(open.route.relation)));
      }), button(t.clear, () => { view.picked.clear(); render(); })));
    } else foot.append(el('div', 'obr-muted', view.tab === 'ways' ? t.hint : t.hintHalts));
    if (view.message) foot.append(el('b', '', view.message));
    if (context.history().hasChanges()) {
      foot.append(el('div', 'obr-line', button(t.undo, () => { if (context.mode()?.id !== 'save') context.undo(); }, '', context.history().undoAnnotation() ?? ''), el('span', 'obr-muted obr-main', t.manual)));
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
      if (!ways) { mark.className = 'obr-drop'; return; }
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
    context.history().on('change.obr', refresh).on('merge.obr', refresh).on('reset.obr', refresh).on('restore.obr', refresh);
    context.on('enter.obr', (/** @type {any} */ mode) => {
      view.saving = mode?.id === 'save';
      // Last chance before the upload: show routes that this session has broken.
      if (view.saving && settings.enabled) {
        const hit = listRoutes().filter((g) => g.title === text().changed || g.title === text().atSelection).some((g) => g.routes.some(isWorse));
        if (hit) { frame.collapsed = false; openRoute(null); }
      }
      refresh();
    });
    context.map().on('drawn.obr', draw);
    window.addEventListener('resize', placePanel);
    window.postMessage({ __obr: 'ready' }, location.origin);
    refresh();
  }
})();
