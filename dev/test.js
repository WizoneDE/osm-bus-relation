// Tests for the rules in ../rules.js, the route logic in ../content.js and the settings: node dev/test.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const api = require('../content.js');
const shared = vm.runInNewContext(`${fs.readFileSync(path.join(__dirname, '..', 'settings.js'), 'utf8')}
;({ OBR_DEFAULTS, obrCleanSettings })`, {});
let fail = 0, count = 0;
const eq = (name, got, want) => { count++; const a = JSON.stringify(got), b = JSON.stringify(want); if (a !== b) { fail++; console.log('FAIL', name, '\n   got ', a, '\n   want', b); } };

const source = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
eq('Version im Fenster wie im Manifest', /const VERSION = '([^']+)'/.exec(source('content.js'))?.[1], JSON.parse(source('manifest.json')).version);
eq('Umwandeln ist ab Werk aus und nur ausdrücklich an', [{}, { convert: 'ja' }, { convert: true }].map((x) => shared.obrCleanSettings(x).convert), [false, false, true]);
eq('Einstellungen', shared.obrCleanSettings({ enabled: 'x', lang: 'fr' }), shared.OBR_DEFAULTS);

// "A:1-2" = way A from node 1 to 2, ">" = oneway, "o" in front of the nodes = as written.
const items = (text) => text.split(' ').map((part, key) => {
  const [id, rest] = part.split(':');
  if (!rest) return { key, member: { id, type: 'way', role: '' }, way: null };
  const oneway = rest.includes('>');
  return { key, member: { id, type: 'way', role: '' }, way: { id, nodes: rest.split(/[->]/), tags: { highway: 'residential', ...(oneway ? { oneway: 'yes' } : {}) } } };
});
const ids = (list) => list.map((x) => x.member.id).join('');
const found = (text) => { const a = api.analyse(items(text), true); return [a.gaps, a.wrong, a.missing]; };
const fixed = (text, network) => { const s = api.suggest(items(text), true, network); return s.length ? [s.map((x) => x.kind).join('+'), ids(s[s.length - 1].order), s[s.length - 1].after.cost] : null; };

eq('durchgehend', found('A:1-2 B:3-2 C:3-4'), [[], [], []]);
eq('Lücke', found('A:1-2 B:2-3 D:4-5'), [[2], [], []]);
eq('falsche Einbahn', found('A:1-2 B:3>2 C:3-4'), [[], [1], []]);
eq('nicht geladen ist keine Lücke', found('A:1-2 B C:3-4'), [[], [], [1]]);
eq('Kreisverkehr', found('A:1-2 R:2-7-8-2 C:8-4'), [[], [], []]);
eq('Stich hin und zurück', found('A:1-2 S:2-9 S:2-9 C:2-4'), [[], [], []]);
eq('doppelt ohne Wenden', found('A:1-2 B:2-3 B:2-3 C:3-4')[0].length, 1);

eq('nichts zu tun', fixed('A:1-2 B:2-3'), null);
eq('Weg am Ende gehört in die Lücke', fixed('A:1-2 C:3-4 D:4-5 B:2-3'), ['move', 'ABCD', 0]);
eq('Block am Ende verkehrt herum', fixed('A:1-2 E:5-6 F:6-7 D:4>5 C:3>4 B:2>3'), ['move', 'ABCDEF', 0]);
eq('erster Weg steht hinten', fixed('B:2-3 C:3-4 D:4-5 A:1>2'), ['move', 'ABCD', 0]);
eq('durcheinander in der Mitte', fixed('A:1>2 X:9-1 D:4-5 C:3-4 B:2-3 E:5-6 F:6-7 G:7-8').slice(1), ['XABCDEFG', 0]);
eq('unvollständig: kein Vorschlag', fixed('A:1-2 C:3-4 X'), null);
{
  const s = api.suggest(items('A:1-2 D:4-5 E:5-6 P:2-4 Q:2-4'), true);
  eq('zwei gleich gute Wege sind nicht eindeutig', s[0].unique, false);
  eq('zwei unabhängige Lücken sind eindeutig', api.suggest(items('A:1-2 C:3-4 D:4-5 F:6-7 G:7-8 B:2>3 E:5>6'), true).map((x) => [x.unique, ids(x.order)]), [[true, 'ABCDEFG']]);
}
{
  const extra = Object.fromEntries(items('N:2>8 M:8>3 L:2-3').map((x) => [x.member.id, x.way]));
  const net = (...names) => ({ lengthOf: () => 50, waysAt: (n) => names.map((k) => extra[k]).filter((w) => w.nodes.includes(n)) });
  eq('fehlender Weg wird ergänzt', fixed('A:1-2 C:3-4', net('L')), ['add', 'ALC', 0]);
  eq('falsche Fahrbahn wird ersetzt', fixed('A:1-2 B:3>2 C:3-4', net('N', 'M')), ['replace', 'ANMC', 0]);
  eq('überflüssiger Weg', fixed('A:1-2 Z:8-9 C:2-4', net()), ['remove', 'AC', 0]);
}

const order = (text, keys, at) => { const r = api.moveTo(items(text), new Set(keys), at, true); return [ids(r.order), r.after.gaps.length]; };
eq('ziehen', order('A:1-2 C:3-4 B:2-3', [2], 1), ['ABC', 0]);
eq('ziehen ordnet den Block', order('A:1-2 E:5-6 C:3>4 D:4>5 B:2>3', [2, 3, 4], 1), ['ABCDE', 0]);
eq('ziehen nach hinten', order('B:2-3 A:1-2 C:3-4', [0], 2), ['ABC', 0]);
eq('ziehen an falsche Stelle bleibt möglich', order('A:1-2 B:2-3 C:3-4', [0], 3), ['BCA', 1]);
eq('neuer Weg findet seinen Platz', ids(api.placeNew(items('A:1-2 C:3-4'), { ...items('B:2-3')[0], key: 9 }, true).order), 'ABC');

// Everything else in the member list keeps its place.
const M = (text) => text.split(' ').map((x) => ({ id: x, type: x[0] === 's' ? 'node' : 'way', role: x[0] === 's' ? 'stop' : x[0] === 'p' ? 'platform' : '' }));
const show = (list) => list && list.map((m) => m.id).join(' ');
eq('withWays', [show(api.withWays(M('s1 a b c'), M('c a b'))), show(api.withWays(M('s1 a s2 b'), M('b x a'))), show(api.withWays(M('a s1 b'), M('b')))], ['s1 c a b', 's1 b s2 x a', 'b s1']);
{
  const list = [...M('s1 p1 s2 s3 a b'), { id: 'x2', type: 'way', role: '' }];
  const done = api.withRoles(list, (m) => (m.id === 'x2' ? 'platform' : null), (_m, others) => others.find((o) => o.id === 's2'));
  eq('fehlende Rolle ergänzt', [show(done), done[3].role, list[6].role], ['s1 p1 s2 x2 s3 a b', 'platform', '']);
  eq('Rolle aus Tags', [{ public_transport: 'platform' }, { public_transport: 'stop_position' }, { highway: 'bus_stop' }, { highway: 'primary' }].map(api.roleFor), ['platform', 'stop', 'platform', null]);
}
eq('stopsFirst', [show(api.stopsFirst(M('a s1 b p1'))), show(api.stopsFirst(M('s1 p1 a b')))], ['s1 p1 a b', null]);

// Halts along a straight road of three ways, 500 m each.
const at = (x, y = 0) => [7 + x / (111195 * Math.cos(51 * Math.PI / 180)), 51 + y / 111195];
const lines = [[at(0), at(500)], [at(500), at(1000)], [at(1000), at(1500)]];
const spot = { s1: at(50), p1: at(55, 8), s2: at(600), p2: at(605, 8), s3: at(1200), p3: at(1210, 8), s9: at(700, 900) };
const halts = (text, geometry = lines) => api.haltsOf(M(text), (m) => ({ name: m.id.slice(1), points: [spot[m.id]] }), geometry);
eq('Halte gruppiert', halts('s1 p1 s2 p2 s3 p3').map((h) => [h.members.length, h.at, h.misplaced]), [[2, 0, false], [2, 1, false], [2, 2, false]]);
eq('Halt falsch einsortiert', halts('s2 p2 s3 p3 s1 p1').map((h) => h.misplaced), [false, false, true]);
eq('Halte sortiert', api.sortedHalts(halts('s2 p2 s3 p3 s1 p1')).map((h) => h.name), ['1', '2', '3']);
eq('Halt weit weg', halts('s1 s9').map((h) => h.far), [false, true]);
eq('gleiche Straße hin und zurück', halts('s1 s2 s3 p2 p1', [...lines, ...[...lines].reverse().map((l) => [...l].reverse())]).map((h) => [h.at, h.misplaced]), [[0, false], [1, false], [2, false], [4, false], [5, false]]);

eq('Einbahn für Busse frei', [api.directions({ oneway: 'yes', 'oneway:bus': 'no' }, true), api.directions({ oneway: 'yes', busway: 'opposite_lane' }, true), api.directions({ oneway: '-1' }, true)].map((d) => [d.forward, d.backward]), [[true, true], [true, true], [false, true]]);
eq('altes Schema', [api.isOldScheme({}, [{ type: 'way', role: 'forward', id: 'a' }]), api.isOldScheme({ 'public_transport:version': '2' }, [{ type: 'way', role: 'forward', id: 'a' }])], [true, false]);
eq('Schema', [[{ 'public_transport:version': '2' }, ''], [{ 'public_transport:version': '1' }, ''], [{}, 'backward_stop'], [{}, 'alternate_backward'], [{}, 'stop']].map(([tags, role]) => api.schemeOf(tags, [{ type: 'node', role, id: 'a' }])), ['new', 'old', 'old', 'old', 'unknown']);
eq('Rollen des alten Schemas', ['forward_stop', 'alternate_backward_stop', 'backward:stop:3', 'platform_exit_only', 'forward', '', 'bus_stop'].map(api.kindOf), ['stop', 'stop', 'stop', 'platform', null, null, null]);

// Older scheme: a network in no particular order.
const net = (text) => { const { net: n } = api.analyseNet(items(text), true); return n && [n.directed, n.problems.map((p) => [p.kind, p.at.join()])]; };
eq('Netz: Reihenfolge egal', net('C:3-4 A:1-2 D:3-9 B:2-3'), [true, []]);
eq('Netz: getrennte Fahrbahnen', net('A:1-2 B:2>5>3 E:3>6>2 C:3-4 F:4-7'), [true, []]);
eq('Netz: Stück ohne Verbindung', net('A:1-2 X:8-9 B:2-3 C:3-4 Y:9-10'), [true, [['apart', '1,4']]]);
eq('Netz: Gegenfahrbahn fehlt', net('A:1-2 F:2-3 G:3-4 B:5>2 L:6>5 M:5>6'), [true, [['noWayIn', '3,4,5']]]);
eq('Netz: kein Weg zurück', net('A:1-2 F:2-3 G:3-4 B:2>5 C:5>6'), [true, [['noWayOut', '3,4']]]);
eq('Netz: zwei Stellen am selben Knoten', net('A:1-2 F:2-3 G:3-4 H:4-7 B:5>2 C:6>2')[1].length, 2);
eq('Netz: nur eine Richtung', net('A:1-2 C:3-4 B:2>3 D:4>5 E:5>6 F:6>7')[0], false);
eq('Netz: eine Fahrt am Stück ist in Ordnung', net('A:1-2 B:2>3 C:3-4'), [true, []]);
eq('Netz: nicht geladen', net('A:1-2 B C:3-4'), null);
{
  const mend = (text, extra) => {
    const list = items(text), more = items(extra).map((x) => x.way);
    const [s] = api.suggestNet(list, true, api.analyseNet(list, true), { lengthOf: () => 50, waysAt: (n) => [...list.map((x) => x.way), ...more].filter((w) => w.nodes.includes(n)) });
    return s ? [s.unique, ids(s.added), s.after.net.problems.length] : null;
  };
  eq('Netz: Gegenfahrbahn wird ergänzt', mend('A:1-2 F:2-3 G:3-4 B:5>2 L:6>5 M:5>6', 'N:2>7 O:7>5'), [false, 'NO', 0]);
  eq('Netz: Verbindung zu einem losen Stück', mend('A:1-2 B:2-3 X:8-9', 'N:3-8'), [false, 'N', 0]);
  eq('Netz: Hin- und Rückweg zu einem losen Stück', mend('A:1-2 B:2-3 C:2-4 X:8-9', 'N:3>8 O:8>3'), [false, 'NO', 0]);
  eq('Netz: kein Umweg für einen überzähligen Rest', mend('A:1-2 F:2-3 G:3-4 H:4-10 B:5>2 L:6>5 M:5>6 Z:9>6', 'N:2>5 P:2>7 Q:7>8 R:8>9'), [false, 'N', 1]);
  eq('Netz: kein Vorschlag ohne Straße', mend('A:1-2 B:2-3 X:8-9', 'N:20-21'), null);
}
{
  const marks = (net2) => api.marksForNet({ net: net2, missing: false, far: 0, tags: 0, master: 0, near: 0 }).map((m) => `${m.key} ${m.state} ${m.count}`);
  eq('Marken im alten Schema', marks({ directed: true, problems: [{ kind: 'apart', at: [1] }, { kind: 'noWayIn', at: [2] }] }), ['net bad 1', 'reach warn 1', 'tags good 0']);
  eq('Marken: Richtung offen', marks({ directed: false, problems: [] }), ['net good 0', 'reach open 0', 'tags good 0']);
}


// Assistant for turning the older scheme into version 2.
{
  const migrate = require('../migrate.js'), m = migrate.logic(api);
  const roads = (text, extra = '', more = {}) => {
    const own = items(text).map((x) => x.way), all = [...own, ...(extra ? items(extra).map((x) => x.way) : [])];
    return { waysAt: (n) => all.filter((w) => w.nodes.includes(n)), wayOf: (id) => all.find((w) => w.id === id) ?? null, lengthOf: () => 100, own: new Set(own.map((w) => w.id)), road: true, others: true, ...more };
  };
  const way = (via, ...rest) => m.plan(via, roads(...rest))?.ways.map((w) => w.id).join('') ?? null;
  const dual = 'D:4-5 A:1-2 B:2>3 C:3-4 E:3>2';
  eq('Hinweg aus dem Netz', way(['A', 'D'], dual), 'ABCD');
  eq('Rückweg über die andere Fahrbahn', way(['D', 'A'], dual), 'DCEA');
  eq('Umweg über einen Zwischenpunkt', way(['A', 'X', 'C'], 'A:1-2 B:2-3 C:3-4 X:2-7 Y:7-3'), 'AXYC');
  eq('Stich: hin, wenden, zurück', way(['A', 'S', 'C'], 'A:1-2 C:2-3 S:2-9'), 'ASSC');
  eq('Kreisverkehr im Netz', way(['A', 'C'], 'A:1-2 R:2-7-8-2 C:8-4'), 'ARC');
  eq('Loch mit fremder Straße geschlossen', [way(['A', 'C'], 'A:1-2 C:3-4', 'N:2-3'), way(['A', 'C'], 'A:1-2 C:3-4', 'N:2-3', { others: false })], ['ANC', null]);
  eq('eigene Wege gehen vor', way(['A', 'C'], 'A:1-2 B:2-5 E:5-3 C:3-4', 'N:2-3'), 'ABEC');
  eq('Anschluss mitten im Weg geht nur zur Not', way(['A', 'C'], 'A:1-2 B:2-3-9 C:3-4'), 'ABC');
  eq('Abbiegeverbot wird umfahren', way(['A', 'C'], 'A:1-2 C:2-3 X:2-7 Y:7-3', '', { forbidden: (a, n, b) => a === 'A' && b === 'C' }), 'AXYC');
  eq('Zwischenpunkt an der günstigsten Stelle', m.through(['A', 'B', 'D'], 'C', roads('A:1-2 B:2-3 C:3-4 D:4-5')).via.join(''), 'ABCD');
  {
    const net3 = roads('A:1-2 B:2-3 C:3-4 X:2-7 Y:7-8 Z:8-3 W:7-9'), pick = (names) => [...names].map((id) => net3.wayOf(id));
    eq('Variante nimmt die ganze Gruppe mit, aber keinen Stich', m.along(['A', 'C'], pick('XYZW'), { ...net3, lengthOf: (w) => (w.id === 'W' ? 10 : 100) }).plan.ways.map((w) => w.id).join(''), 'AXYZC');
  }
  eq('kein Weg', way(['A', 'C'], 'A:1-2 C:3-4'), null);
  const own = (text) => items(text).map((x) => x.way);
  eq('Enden des Netzes', m.farthest(own('B:2-3 A:1-2 Q:0-1 C:3-4 S:2-9 D:4-5 X:20-21'), () => 100).map((w) => w.id).sort().join(''), 'DQ');
  eq('übrige Wege in Gruppen', m.leftOver(own('A:1-2 X:2-7 B:2-3 Y:7-8 Z:3-9'), new Set(['A', 'B']), () => 100).map((g) => g.ways.map((w) => w.id).join('')), ['XY', 'Z']);
  eq('Stelle zum Teilen', [m.touch(...items('A:1-2-3 B:2-9')), m.touch(...items('A:1-2 B:2-9')), m.touch(...items('A:1-2 B:8-9'))], [{ node: '2', ways: ['A'] }, null, null]);
  eq('Richtung nach Ortsnamen', [m.orientation([at(0), at(9000)], [at(200)], []), m.orientation([at(0), at(9000)], [], [at(100)]), m.orientation([at(0), at(9000)], [], [])], [1, -1, 0]);
  const old = { type: 'route', route: 'bus', ref: '420', name: 'Bus 420: Montabaur <=> Hachenburg', from: 'Montabaur', to: 'Hachenburg', operator: 'X', 'public_transport:version': '1', fixme: 'y', lit: 'no' };
  eq('Tags einer Richtung', migrate.driveTags(old, migrate.commonTags(old), { name: migrate.driveName(old, { from: 'H', to: 'M', via: '' }), from: 'H', to: 'M', via: '' }),
    { type: 'route', route: 'bus', 'public_transport:version': '2', ref: '420', operator: 'X', lit: 'no', name: 'Bus 420: H => M', from: 'H', to: 'M' });
  eq('Tags des Masters', migrate.masterTags(old), { type: 'route_master', route_master: 'bus', name: 'Bus 420', ref: '420', operator: 'X' });
  eq('Tags lesen', [migrate.parseTags('a=b\n\nc = d=e'), migrate.parseTags('a')], [{ a: 'b', c: 'd=e' }, null]);
}
// The real case: changeset 193796063 on openstreetmap.org, Willi-Suth-Allee in Cologne.
const real = JSON.parse(fs.readFileSync(path.join(__dirname, 'changeset-193796063.json'), 'utf8'));
for (const rel of real.relations) {
  const list = rel.ways.map((id, key) => ({ key, member: { id, type: 'way', role: '' }, way: real.ways[id] }));
  const before = api.analyse(list, true);
  const start = Date.now();
  const s = api.suggest(list, true);
  const last = s[s.length - 1];
  const text = last ? last.order.map((x) => x.member.id).join() : '';
  eq(`${rel.name}: Reihenfolge`, text.includes('w1597552892,w1597552894,w1597552906,w1597552893,w1597552895,w1597552891'), true);
  eq(`${rel.name}: nichts verloren`, last && [...last.order.map((x) => x.member.id)].sort(), [...rel.ways].sort());
  eq(`${rel.name}: schnell genug`, Date.now() - start < 2000, true);
  if (process.argv.includes('-v')) console.log(rel.name, 'Lücken', before.gaps, 'falsch', before.wrong, '→', s.map((x) => [x.kind, x.moved.length, x.unique, x.after.gaps, x.after.wrong]), `${Date.now() - start} ms`);
}

// --- 0.2.0: turn restrictions ---------------------------------------------------
{
  const rel = (tags, members) => ({ id: 'r1', tags: { type: 'restriction', ...tags }, members: members.split(' ').map((x) => { const [role, id] = x.split('='); return { id, type: /^\d/.test(id) ? 'node' : 'way', role }; }) });
  const value = (tags, mode = 'bus', members = 'from=A via=2 to=B') => { const r = api.restrictionFor(rel(tags, members), mode); return r && [r.value, r.sometimes]; };
  eq('Verbot: Werte', [value({ restriction: 'no_left_turn' }), value({ restriction: 'only_u_turn' }), value({ restriction: 'no_right_turn_on_red' }), value({ restriction: 'only_entry' }), value({})], [['no_left_turn', false], ['only_u_turn', false], null, null, null]);
  eq('Verbot: Ausnahmen', ['bus', 'psv', 'bicycle;psv', 'bicycle; bus', 'motor_vehicle', 'bicycle', 'hgv'].map((except) => !!value({ restriction: 'no_left_turn', except })), [false, false, false, false, false, true, true]);
  eq('Verbot nur für Busse', [value({ 'restriction:bus': 'no_left_turn' }), value({ 'restriction:psv': 'no_left_turn' }), value({ 'restriction:hgv': 'no_left_turn' }), value({ type: 'restriction:bus', restriction: 'no_u_turn' }), value({ type: 'restriction:hgv', restriction: 'no_u_turn' })], [['no_left_turn', false], ['no_left_turn', false], null, ['no_u_turn', false], null]);
  eq('Busregel geht vor', [value({ restriction: 'no_left_turn', 'restriction:bus': 'none' }), value({ restriction: 'only_left_turn', except: 'psv', 'restriction:bus': 'no_u_turn' }), value({ 'restriction:psv': 'no_u_turn', 'restriction:bus': 'no_left_turn' })], [null, ['no_u_turn', false], ['no_left_turn', false]]);
  eq('Verbot mit Zeiten', [value({ 'restriction:conditional': 'no_left_turn @ (Mo-Fr 07:00-09:00)' }), value({ restriction: 'no_left_turn', 'restriction:bus:conditional': 'none @ (22:00-06:00)' }), value({ restriction: 'no_left_turn', day_on: 'Monday' })], [['no_left_turn', true], ['no_left_turn', true], ['no_left_turn', true]]);
  eq('kaputtes Verbot', [value({ restriction: 'no_left_turn' }, 'bus', 'from=A to=B'), value({ restriction: 'no_left_turn' }, 'bus', 'from=A from=C via=2 to=B'), value({ restriction: 'no_entry' }, 'bus', 'from=A from=C via=2 to=B')], [null, null, ['no_entry', false]]);

  const bans = (route, tags, members) => {
    const list = items(route), ways = new Map([...list, ...items('X:2-9 Y:3-8')].map((x) => [x.member.id, x.way]));
    const r = api.restrictionFor(rel(tags, members), 'bus');
    return api.bansOf(list, api.analyse(list, true).passes, (id) => (r?.from.has(id) ? [r] : []), (id) => ways.get(id) ?? null).map((b) => [b.at, b.to, b.node]);
  };
  eq('verboten abgebogen', bans('A:1-2 B:2-3', { restriction: 'no_left_turn' }, 'from=A via=2 to=B'), [[0, 1, '2']]);
  eq('andere Richtung ist erlaubt', bans('B:2-3 A:1-2', { restriction: 'no_left_turn' }, 'from=A via=2 to=B'), []);
  eq('anderer Knoten', bans('A:1-2 B:2-3', { restriction: 'no_left_turn' }, 'from=A via=1 to=B'), []);
  eq('Ausnahme für Busse', bans('A:1-2 B:2-3', { restriction: 'no_left_turn', except: 'psv' }, 'from=A via=2 to=B'), []);
  eq('Gebot verletzt', bans('A:1-2 B:2-3', { restriction: 'only_straight_on' }, 'from=A via=2 to=X'), [[0, 1, '2']]);
  eq('Gebot befolgt', bans('A:1-2 X:2-9', { restriction: 'only_straight_on' }, 'from=A via=2 to=X'), []);
  eq('Gebot mit nicht geladenem oder falschem Ziel', [bans('A:1-2 B:2-3', { restriction: 'only_straight_on' }, 'from=A via=2 to=Q'), bans('A:1-2 B:2-3', { restriction: 'only_straight_on' }, 'from=A via=2 to=Y')], [[], []]);
  eq('Gebot am Linienende', bans('A:1-2', { restriction: 'only_straight_on' }, 'from=A via=2 to=X'), []);
  eq('Verbot über einen Weg', [bans('A:1-2 V:2-3 B:3-4', { restriction: 'no_u_turn' }, 'from=A via=V to=B'), bans('A:1-2 V:2-3 C:3-5', { restriction: 'no_u_turn' }, 'from=A via=V to=B')], [[[0, 2, '3']], []]);
  eq('Verbot über zwei Wege', bans('A:1-2 V:2-3 W:3-4 B:4-5', { restriction: 'no_u_turn' }, 'from=A via=W via=V to=B'), [[0, 3, '4']]);
  eq('Gebot über einen Weg', [bans('A:1-2 V:2-3 B:3-4', { restriction: 'only_right_turn' }, 'from=A via=V to=Y'), bans('A:1-2 V:2-3 Y:3-8', { restriction: 'only_right_turn' }, 'from=A via=V to=Y'), bans('A:1-2 X:2-9', { restriction: 'only_right_turn' }, 'from=A via=V to=Y')], [[[0, 2, '3']], [], []]);
  eq('Wenden verboten', bans('Z:0-1 A:1-2 A:1-2', { restriction: 'no_u_turn' }, 'from=A via=2 to=A'), [[1, 2, '2']]);
  eq('Lücke und nicht geladen: keine Aussage', [bans('A:1-2 B:3-4', { restriction: 'no_left_turn' }, 'from=A via=2 to=B'), bans('A B:2-3', { restriction: 'no_left_turn' }, 'from=A via=2 to=B')], [[], []]);
  eq('aus dem Kreisverkehr', bans('R:7-2-8-7 B:2-3', { restriction: 'no_right_turn' }, 'from=R via=2 to=B'), [[0, 1, '2']]);
}

// --- Names and tags ---------------------------------------------------------------
eq('gleicher Name', [['Köln Hbf', 'Hauptbahnhof'], ['Further Str.', 'Further Straße'], ['Köln, Chorweiler', 'Chorweiler'], ['St. Vinzenz', 'Sankt Vinzenz'], ['Hauptstr.', 'Hauptstraße'], ['Bhf Deutz', 'Deutz Bf'], ['Žižkov', 'Zizkov']].map(([a, b]) => api.sameStop(a, b)), [true, true, true, true, true, true, true]);
eq('anderer Name', [['Blumenberg', 'Chorweiler'], ['Nordstraße', 'Südstraße'], ['', 'Chorweiler']].map(([a, b]) => api.sameStop(a, b)), [false, false, false]);
eq('ähnlich genug', [['Blumenberg S-Bahn', 'Blumenberg Bahnhof'], ['Chorweiler Zentrum', 'Chorweiler'], ['Meschenich', 'Meschennich Kirche'], ['Merkenich', 'Alte Straße'], ['Merkenich Bahnhof', 'Deutz Bahnhof']].map(([a, b]) => api.similarName(a, b)), [true, true, true, false, false]);
{
  const v2 = M('s1 p1 s2 p2 a b'), ends = { first: 'Further Straße', last: 'Blumenberg S-Bahn' };
  const tags = (t, e = ends, members = v2, inOrder = true) => api.tagFindings({ 'public_transport:version': '2', from: 'Köln Further Str.', to: 'Blumenberg', ...t }, members, e, inOrder).map((f) => [f.kind, f.change]);
  eq('Tags in Ordnung', tags({}), []);
  eq('from/to fehlen', [tags({ from: undefined, to: '' }), tags({ from: undefined }, null)], [[['noFrom', { from: 'Further Straße' }], ['noTo', { to: 'Blumenberg S-Bahn' }]], [['noFrom', null]]]);
  eq('from passt nicht', tags({ from: 'Merkenich' }), [['fromDiffers', { from: 'Further Straße' }]]);
  eq('from und to vertauscht', tags({ from: 'Blumenberg', to: 'Further Straße' }), [['swapped', { from: 'Further Straße', to: 'Blumenberg' }]]);
  eq('Halt ohne Namen: keine Aussage', tags({ from: 'Merkenich' }, { first: '', last: 'Blumenberg' }), []);
  eq('gemeinsamer Ort zählt nicht', tags({ from: 'Köln Merkenich', to: 'Köln Deutz' }, { first: 'Köln Porz', last: 'Köln Deutz' }), [['fromDiffers', { from: 'Köln Porz' }]]);
  const none = { 'public_transport:version': undefined };
  eq('Version fehlt', tags(none), [['noVersion', { 'public_transport:version': '2' }]]);
  eq('Version: andere Fassung, alter Aufbau, unvollständig', [tags({ 'public_transport:version': '1' }), tags(none, ends, M('a s1 s2 b')), tags(none, ends, v2, false), tags(none, ends, [...v2, { id: 'c', type: 'way', role: 'forward' }]), tags(none, ends, M('a b'))], [[], [], [], [], []]);
}

// --- Route master -------------------------------------------------------------------
{
  const line = (id, tags) => ({ id, tags: { type: 'route', route: 'bus', ref: '120', network: 'VRS', operator: 'KVB', from: 'A', to: 'B', ...tags } });
  const master = (id, members, tags) => ({ id, tags: { type: 'route_master', route_master: 'bus', ref: '120', network: 'VRS', operator: 'KVB', ...tags }, members: members.split(' ').map((m) => ({ id: m, type: 'relation', role: '' })) });
  const there = line('r1'), back = line('r2', { from: 'B', to: 'A' });
  const got = (masters, routes) => { const r = api.masterFindings(there, masters, routes); return [r.findings.map((f) => [f.kind, f.route ?? f.routes?.join() ?? '', f.key ?? ''].filter(Boolean).join(' ')), r.unloaded]; };
  eq('Master in Ordnung', got([master('m', 'r1 r2')], [there, back]), [[], []]);
  eq('Master: Reihenfolge und fehlende Tags sind kein Widerspruch', got([master('m', 'r1 r2', { operator: 'RVK;KVB', network: undefined })], [line('r1', {}), line('r2', { operator: 'KVB; RVK' })].map((r, i) => (i ? r : { ...r, tags: { ...r.tags, operator: 'KVB;RVK' } }))), [[], []]);
  eq('Master: Tag weicht ab', got([master('m', 'r1 r2', { operator: 'Stadtwerke' })], [there, back]), [['tag r1 operator', 'tag r2 operator'], []]);
  eq('Master ohne ref', got([master('m', 'r1 r2', { ref: undefined })], [there, back]), [['noRef'], []]);
  eq('Master: Variante fehlt', got([master('m', 'r1')], [there, back]), [['variant r2'], []]);
  eq('Master: diese Linie fehlt', got([master('m', 'r2')], [there, back]), [['variant r1'], []]);
  eq('Master: Variante nicht geladen', got([master('m', 'r1 r7')], [there]), [[], ['r7']]);
  eq('Master: nur eine Richtung', [got([master('m', 'r1')], [there])[0], api.masterFindings(line('r1', { roundtrip: 'yes' }), [master('m', 'r1')], [line('r1', { roundtrip: 'yes' })]).findings], [['oneWay'], []]);
  eq('andere Linie mit gleicher Nummer', got([master('m', 'r1 r2')], [there, back, line('r3', { network: 'AVV' }), line('r4', { network: undefined, operator: undefined }), line('r5', { route: 'tram' }), line('r6', { ref: '121' })]), [[], []]);
  eq('Variante gehört zu einem anderen Master', got([master('m', 'r1 r2'), master('n', 'r3')], [there, back, line('r3')]), [[], []]);
  eq('kein Master', [got([], [there, back])[0], got([], [there])[0]], [['noMaster r2'], []]);
}

// --- Other direction, stops along the way, damage -------------------------------------
{
  // Ways with real positions: "A:0,0/500,0" (metres), ">" at the end = oneway. Equal positions are the same node.
  const driveOf = (text) => {
    const list = text.split(' ').map((part, key) => {
      const [id, rest] = part.split(':'), pts = rest.replace('>', '').split('/');
      return { key, member: { id, type: 'way', role: '' }, way: { id, nodes: pts, tags: { highway: 'residential', ...(rest.endsWith('>') ? { oneway: 'yes' } : {}) } } };
    });
    const { passes } = api.analyse(list, true);
    const geometry = list.map((x, i) => { const l = x.way.nodes.map((n) => at(...n.split(',').map(Number))); return passes[i].enter && passes[i].enter !== x.way.nodes[0] ? l.reverse() : l; });
    return { items: list, passes, lines: geometry, road: true };
  };
  const forks = (a, b) => { const r = api.compareDrives(driveOf(a), driveOf(b)); return [r.sections.map((s) => [s.kind, s.own && [s.own.from, s.own.to], s.other && [s.other.from, s.other.to]]), Math.round(r.shared * 100)]; };
  const A = 'A:0,0/1000,0', B = 'B:1000,0/2000,0', Z = 'Z:2000,0/5000,0';
  eq('gleicher Weg zurück', forks(`${A} ${B} ${Z}`, `${Z} ${B} ${A}`), [[], 100]);
  eq('getrennte Fahrbahnen', forks(`${A} B:1000,0/1500,10/2000,0> ${Z}`, `${Z} C:2000,0/1500,-10/1000,0> ${A}`), [[['parallel', [1, 1], [1, 1]]], 80]);
  eq('Einbahnpaar', forks(`${A} B:1000,0/1500,200/2000,0> ${Z}`, `${Z} C:2000,0/1500,-200/1000,0> ${A}`)[0], [['oneway', [1, 1], [1, 1]]]);
  eq('Einbahn nur auf einer Seite', forks(`${A} ${B} ${Z}`, `${Z} C:2000,0/1500,-200/1000,0 ${A}`)[0], [['differs', [1, 1], [1, 1]]]);
  eq('Wendeschleife', forks(`${A} ${Z.replace('2000,0', '1000,0')} L:5000,0/5100,100/5200,0`, `${Z.replace('2000,0', '1000,0')} ${A}`)[0], [['end', [2, 2], null]]);
  eq('Umweg nur auf dem Rückweg', forks(`${A} ${Z.replace('2000,0', '1000,0')}`, `${Z.replace('2000,0', '1000,0')} D:1000,0/1000,900 D:1000,0/1000,900 ${A}`)[0], [['differs', null, [1, 2]]]);
  const share = api.overlap(driveOf(`${A} ${B}`), driveOf(`${B} ${A}`));
  eq('Gegenrichtung erkannt', [Math.round(share.opposite), share.same], [2000, 0]);
  const T1 = { route: 'bus', ref: '120', network: 'VRS', from: 'Nord', to: 'Süd' }, T2 = { ...T1, from: 'Süd', to: 'Nord' }, none = { opposite: 0, same: 0 };
  eq('Gegenrichtung nach Tags', [api.counterScore(T1, T2, none, false) > 0, api.counterScore(T1, T1, none, false), api.counterScore(T1, { ...T2, ref: '121' }, share, false), api.counterScore(T1, { ...T2, ref: '121' }, share, true), api.counterScore(T1, { ...T2, network: 'AVV' }, share, false), api.counterScore(T1, T2, { opposite: 0, same: 500 }, true)], [true, 0, 0, 0, 0, 0]);

  // Right-hand traffic: driving east, platforms stand to the south (negative y).
  const road = `${A} ${B}`, where = { s1: at(50), p1: at(50, -8), s2: at(1900), p2: at(1900, -8) };
  const cand = (id, x, y, more = {}) => ({ id, type: 'node', kind: id[0] === 's' ? 'stop' : 'platform', name: id.slice(1), points: [at(x, y)], direction: '', refs: [], elsewhere: Infinity, used: 0, partners: [], ...more });
  const stops = (list, driven = road, member = 's1 p1 s2 p2') => {
    const d = driveOf(driven), all = api.haltsOf(M(member), (m) => ({ name: m.id.slice(1), points: [where[m.id]] }), d.lines);
    return api.missingHalts(all, all.map((h) => ({ points: h.members.map((m) => where[m.id]) })), d, list, -1, '120').map((h) => [h.members.map((m) => `${m.role} ${m.id}`).join(), h.index, h.after, h.extends, h.unsure]);
  };
  eq('Halt fehlt', stops([cand('s7', 800, 0), cand('p7', 805, -8)]), [['stop s7,platform p7', 2, '1', false, false]]);
  eq('Halteposition am Steig, nicht die der Gegenrichtung', stops([cand('s7', 760, 0, { id: 's7b', used: 3 }), cand('s7', 800, 0), cand('p7', 805, -8), cand('p7', 765, 8, { id: 'p7b' })]), [['stop s7,platform p7', 2, '1', false, false]]);
  eq('Halteposition, die andere Linien mit dem Steig gegenüber führen', stops([cand('s7', 800, 0, { id: 's7b', used: 1, partners: ['p7b'] }), cand('s7', 801, 0), cand('p7', 800, -8), cand('p7', 800, 8, { id: 'p7b' })]), [['stop s7,platform p7', 2, '1', false, false]]);
  eq('Steig in der Form, die die Linie sonst nutzt', stops([cand('p7', 805, -6, { used: 2 }), cand('p7', 800, -8, { id: 'p7b', type: 'way' })]), [['platform p7b', 2, '1', false, false]]);
  eq('Steig, den andere Linien nutzen', stops([cand('p7', 805, -6), cand('p7', 800, -8, { id: 'p7b', used: 2 })]), [['platform p7b', 2, '1', false, false]]);
  {
    const bays = { s1: at(50), p1: at(50, -8), s2: at(1900), p2: at(1900, -8) };
    const near = (own, name, x) => { const all = api.haltsOf(M('s1 p1 s2 p2'), (m) => ({ name: m.id[1] === '2' ? own : 'Markt', points: [bays[m.id]] }), driveOf(road).lines); return api.missingHalts(all, all.map((h) => ({ points: h.members.map((m) => bays[m.id]) })), driveOf(road), [cand('p7', x, -8, { name })], -1, '120').length; };
    eq('H07 andere Steige eines Bahnhofs der Linie', [near('Bahnhof (6)', 'Bahnhof (1)', 1700), near('Montabaur, Bahnhof', 'Bahnhof (1)', 1700), near('Bahnhof, Steig B', 'Bahnhof, Steig A', 1700), near('Bahnhof (6)', '', 1800)], [0, 0, 0, 0]);
    eq('H07 bleibt ein Vorschlag', [near('Bahnhof (6)', 'Rathaus (1)', 1700), near('Bahnhof (6)', 'Bahnhof (1)', 1500), near('Bahnhof', 'Kirche', 1700), near('Bahnhof', '', 1700)], [1, 1, 1, 1]);
  }
  eq('andere Straßenseite', stops([cand('p7', 805, 8), cand('s7', 800, 0)]), []);
  eq('Gegenrichtung fährt auf der anderen Seite', stops([cand('p7', 805, 8)], 'B:1000,0/2000,0 A:0,0/1000,0', 'p2 p1').length, 1);
  eq('nur Halteposition: unsicher', stops([cand('s7', 800, 0)]), [['stop s7', 2, '1', false, true]]);
  eq('Halteposition der anderen Richtung', stops([cand('s7', 800, 0, { direction: 'backward' })]), []);
  eq('andere Linie laut route_ref', [stops([cand('p7', 800, -8, { refs: ['121'] })]), stops([cand('p7', 800, -8, { refs: ['120', '121'] })]).length], [[], 1]);
  eq('zu weit weg oder an anderer Straße', stops([cand('p7', 800, -40), cand('p8', 700, -15, { elsewhere: 4 })]), []);
  eq('Steig fehlt am Halt', stops([cand('p1', 55, -8)], road, 's1 s2 p2 s3'.replace(' s3', '')), []);
  eq('zweiter Steig am selben Halt', stops([cand('p1', 70, -8, { id: 'p1b' })]), []);
  where.s3 = at(1000); where.p3 = at(1000, -8);
  eq('fehlender Teil eines Halts', stops([cand('p1', 50, -8)], road, 's1 s3 p3 s2 p2'), [['platform p1', 1, '', true, false]]);
  eq('Linie nur mit Steigen', stops([cand('s7', 800, 0), cand('p7', 805, -8), cand('s1', 50, 0)], road, 'p1 p2'), [['platform p7', 1, '1', false, false]]);
  eq('vor dem ersten Halt', stops([cand('p0', 5, -8)], road, 'p3 p2'), [['platform p0', 0, '', false, false]]);
  eq('Straßenseite', [api.platformSide([{ points: [where.p1] }, { points: [where.p2] }], driveOf(road).lines), api.platformSide([{ points: [at(50, 300)] }], driveOf(road).lines)], [{ sum: -2, count: 2 }, { sum: 0, count: 0 }]);
  eq('passt zur Linienart', [{ highway: 'bus_stop' }, { public_transport: 'platform', tram: 'yes' }, { public_transport: 'platform', tram: 'yes', bus: 'yes' }, { public_transport: 'stop_position' }, { railway: 'platform' }, { highway: 'bus_stop', disused: 'yes' }, { highway: 'bus_stop', bus: 'no' }, { highway: 'primary' }].map((t) => api.servesMode(t, 'bus')), [true, false, true, true, false, false, false, false]);

  const state = (text) => { const list = items(text); return { items: list, analysis: api.analyse(list, true) }; };
  const harm = (before, now, gone = '') => { const d = api.damageOf(state(before), state(now), (id) => !gone.includes(id)); return [d.errors, d.start, d.end]; };
  eq('Schaden: neue Lücke', harm('A:1-2 B:2-3 C:3-4', 'A:1-2 C:3-4', 'B'), [1, false, false]);
  eq('Schaden: letzter Weg gelöscht', harm('A:1-2 B:2-3', 'A:1-2', 'B'), [0, false, true]);
  eq('Schaden: erster Weg gelöscht', harm('A:1-2 B:2-3', 'B:2-3', 'A'), [0, true, false]);
  eq('kein Schaden: vereinigt', harm('A:1-2 B:2-3', 'A:1-2-3', 'B'), [0, false, false]);
  eq('kein Schaden: geteilt', harm('A:1-9-2 B:2-3', 'A:1-9 N:9-2 B:2-3'), [0, false, false]);
  eq('kein Schaden: aus der Linie genommen', harm('A:1-2 B:2-3', 'A:1-2'), [0, false, false]);
  eq('kein Schaden: war schon kaputt', harm('A:1-2 C:3-4', 'A:1-2 C:3-4'), [0, false, false]);
}

// Marks: one for each kind of check.
{
  const marks = (more) => api.marksFor({ gaps: 0, wrong: 0, road: true, missing: false, stops: 5, misplaced: 0, far: 0, tags: 0, master: 0, turns: null, near: 0, ...more }).map((m) => `${m.key} ${m.state}${m.count || ''}`).join(', ');
  eq('Marken: alles gut', marks({}), 'way good, direction good, stops good, tags good');
  eq('Marken: Haltestelle falsch, Fahrweg gut', marks({ misplaced: 1, road: false }), 'way good, direction open, stops bad1, tags good');
  eq('Marken: mit Lücke bleibt der Rest offen', marks({ gaps: 2, tags: 1 }), 'way bad2, direction good, stops open, tags warn1');
  eq('Marken: ohne Haltestellen', marks({ stops: 0 }), 'way good, direction good, stops open, tags good');
  eq('Marken: unvollständig nur sichere Fehler', [marks({ missing: true, stops: 0 }), marks({ missing: true, wrong: 1 })], ['', 'direction bad1']);
  eq('Marken: geöffnete Linie', [marks({ turns: { bans: 0, blind: 3 }, near: 0 }), marks({ turns: { bans: 1, blind: 3 }, near: 4 })],
    ['way good, direction good, stops good, tags good, turns open', 'way good, direction good, stops good, tags good, turns bad1, near warn4']);
  eq('Marken: falsche Reihenfolge, Abstand und Master getrennt', marks({ misplaced: 1, far: 2, master: 1 }), 'way good, direction good, stops bad1, far bad2, tags good, master warn1');
}

// Stops and what belongs to them: a road along y = 0, platforms to the south (own side) and north, in metres.
{
  const metres = (x, y = 0) => [6.9 + x / (Math.cos(51 * Math.PI / 180) * 111195), 51 + y / 111195];
  const thing = (id, tags, ...points) => ({ id, type: points.length > 1 ? 'way' : 'node', tags, points: points.map((p) => metres(...p)) });
  const platform = (id, name, ...points) => thing(id, { public_transport: 'platform', ...(name && { name }) }, ...points);
  const stop = (id, name, x, y = 0) => thing(id, { public_transport: 'stop_position', ...(name && { name }) }, [x, y]);
  const shelter = (id, x, y, tags = {}) => thing(id, { amenity: 'shelter', ...tags }, [x, y]);
  const area = (id, members, name = 'Markt') => ({ id, tags: { type: 'public_transport', public_transport: 'stop_area', name }, members: members.split(' ').map((m) => ({ id: m, type: 'node', role: '' })) });
  const road = { tags: { highway: 'residential' }, points: [metres(-200), metres(200)] };
  const place = (more) => ({ platforms: [], stops: [], facilities: [], footways: [], roads: [road], areas: [], groups: [], pairs: [], ...more });
  const links = (world, id = 'p') => { const sides = api.sidesOf(world); return api.linksOf(sides.find((s) => s.platforms.some((p) => p.id === id)), sides, world); };
  const short = (list) => list.map((l) => `${l.thing.id} ${l.certainty} ${l.why}`);
  const P = platform('p', 'Markt', [0, -5]), Q = platform('q', 'Markt', [0, 5]);

  eq('Ausstattung', [{ amenity: 'shelter' }, { amenity: 'shelter', shelter_type: 'picnic_shelter' }, { amenity: 'bench' }, { amenity: 'waste_basket' }, { amenity: 'vending_machine', vending: 'cigarettes' }, { amenity: 'vending_machine', vending: 'public_transport_tickets' }, { shop: 'yes' }].map(api.facilityOf), ['shelter', null, 'bench', 'bin', null, 'tickets', null]);
  eq('kürzester Abstand', [Math.round(api.shortest([metres(0, -5)], road.points).distance), api.shortest([], road.points)], [5, null]);
  eq('quert die Straße', [[metres(0, -5), metres(0, 5)], [metres(0, -5), metres(9, -2)], [metres(0, -5), metres(0, 0)]].map((l) => api.crossesRoad(l, [road])), [true, false, false]);

  const names = (sides) => sides.map((s) => s.platforms.map((p) => p.id).join('+'));
  eq('Mast und Steigfläche', names(api.sidesOf(place({ platforms: [platform('w', 'Markt', [-5, -6], [5, -6]), P, Q] }))), ['w+p', 'q']);
  eq('Mast mit anderem Namen', names(api.sidesOf(place({ platforms: [platform('w', 'Kirche', [-5, -6], [5, -6]), P] }))), ['w', 'p']);
  eq('zwei Steigflächen bleiben getrennt', names(api.sidesOf(place({ platforms: [platform('v', 'Markt', [-9, -6], [-1, -6]), platform('w', 'Markt', [1, -6], [9, -6])] }))), ['v', 'w']);

  eq('Häuschen am Steig ist vermutet', short(links(place({ platforms: [P, Q], facilities: [shelter('h', 3, -7)] }))), ['h guess near']);
  eq('Häuschen gegenüber', short(links(place({ platforms: [P, Q], facilities: [shelter('h', 3, 7)] }))), []);
  eq('Häuschen zu weit weg', short(links(place({ platforms: [P], facilities: [shelter('h', 30, -7)] }))), []);
  eq('Häuschen in derselben stop_area', short(links(place({ platforms: [P, Q], facilities: [shelter('h', 3, -7)], areas: [area('a', 'p q h')] }))), ['h sure area']);
  eq('… gehört trotzdem nur zum nahen Steig', short(links(place({ platforms: [P, Q], facilities: [shelter('h', 3, -7)], areas: [area('a', 'p q h')] }), 'q')), []);
  eq('Häuschen einer anderen stop_area', short(links(place({ platforms: [P], facilities: [shelter('h', 3, -7)], areas: [area('b', 'x h', 'Kirche')] }))), []);
  const bays = { platforms: [P, platform('r', 'Markt', [10, -5])], facilities: [shelter('h', 5, -7)] };
  eq('Häuschen zwischen zwei Steigen bleibt offen', [short(links(place(bays))), short(links(place(bays), 'r'))], [['h unclear near'], ['h unclear near']]);
  eq('… auch in derselben stop_area', short(links(place({ ...bays, areas: [area('a', 'p r h')] }))), ['h unclear area']);
  eq('Häuschen klar am Nachbarsteig', short(links(place({ ...bays, facilities: [shelter('h', 10, -6)] }))), []);
  eq('Häuschen mit fremdem Namen', short(links(place({ platforms: [P], facilities: [shelter('h', 3, -7, { name: 'Grillhütte' })] }))), []);

  eq('Halteposition der stop_area', short(links(place({ platforms: [P, Q], stops: [stop('s', 'Markt', 1), stop('t', 'Markt', 30)], areas: [area('a', 'p q s t')] }))), ['s sure area']);
  eq('Halteposition nach Name', short(links(place({ platforms: [P], stops: [stop('s', 'Markt', 20)] }))), ['s guess name']);
  eq('Halteposition mit anderem Namen', short(links(place({ platforms: [P], stops: [stop('s', 'Kirche', 5)] }))), []);
  eq('Halteposition nach der Linie', short(links(place({ platforms: [P, Q], stops: [stop('s', 'Markt', 1), stop('t', 'Markt', 30)], pairs: [['p', 't'], ['q', 's']] }))), ['t guess route']);
  eq('Halteposition, die Linien nur gegenüber führen', short(links(place({ platforms: [P, Q], stops: [stop('t', 'Markt', 30)], pairs: [['q', 't']] }))), []);
  eq('zwei gleich nahe Haltepositionen', short(links(place({ platforms: [P], stops: [stop('s', 'Markt', 9), stop('t', 'Markt', -9)] }))), ['s unclear name', 't unclear name']);

  // Bus station: several bays along one platform, all in one stop_area.
  const bay = (id, ref, x, more = {}) => thing(id, { public_transport: 'platform', name: 'Markt', ...(ref && { local_ref: ref }), ...more }, [x, -5]);
  const halt = (id, ref, x) => thing(id, { public_transport: 'stop_position', name: 'Markt', ...(ref && { local_ref: ref }) }, [x, 0]);
  const box = (id, tags, x1, x2) => thing(id, tags, [x1, -9], [x2, -9], [x2, -4], [x1, -4], [x1, -9]);
  const long = box('w', { public_transport: 'platform', name: 'Markt', bench: 'yes' }, -40, 40);
  const station = place({ platforms: [long, bay('k', 'K', -30), bay('l', 'L', 0), bay('m', 'M', 30)], stops: [halt('sk', 'K', -10), halt('sl', 'L', -28), halt('sm', 'M', 31)],
    facilities: [box('h1', { amenity: 'shelter' }, -35, -25), box('h2', { amenity: 'shelter' }, -5, 35), box('z', { amenity: 'bus_station' }, -60, 60)], areas: [area('a', 'w k l m sk sl sm h1 h2 z')] });
  eq('Punkt in der Fläche', [api.shortest([metres(0, -6)], long.points).distance, Math.round(api.shortest([metres(0, 0)], long.points).distance)], [0, 4]);
  eq('mehrere Masten an einer Fläche', api.sidesOf(station).map((s) => [s.ref, names([s])[0], s.shared.map((p) => p.id).join()]), [['K', 'k', 'w'], ['L', 'l', 'w'], ['M', 'm', 'w']]);
  eq('… jeder mit seinem Häuschen und seiner Halteposition', ['k', 'l', 'm'].map((id) => short(links(station, id)).sort()), [
    ['h1 sure area', 'sk sure area', 'z sure whole'], ['h2 sure area', 'sl sure area', 'z sure whole'], ['h2 sure area', 'sm sure area', 'z sure whole']]);
  eq('gleiche Kennung: ein Steig', names(api.sidesOf(place({ platforms: [long, bay('k', 'K', -30), bay('l', 'K', 30)] }))), ['w+k+l']);
  eq('Masten ohne Kennung', [names(api.sidesOf(place({ platforms: [long, bay('k', '', 0), bay('l', '', 30)] }))), names(api.sidesOf(place({ platforms: [long, bay('k', '', 0), bay('l', '', 6)] }))),
    names(api.sidesOf(place({ platforms: [long, bay('k', '', 0), bay('l', '', 6)], pairs: [['k', 's'], ['l', 't']] })))], [['k', 'l'], ['w+k+l'], ['k', 'l']]);
  eq('Kennung ohne stop_area', short(links(place({ platforms: [bay('p', 'A', 0)], stops: [halt('s', 'B', 1), halt('t', 'A', 12)] }))), ['t guess ref']);

  const walk = thing('g', { highway: 'footway', footway: 'sidewalk' }, [-50, -6], [50, -6]);
  eq('Gehsteig am Mast, nicht an der Steigfläche', [short(links(place({ platforms: [P], footways: [walk] }))), short(links(place({ platforms: [platform('p', 'Markt', [-5, -6], [5, -6])], footways: [walk] })))], [['g guess near'], []]);
  eq('sidewalk an der Straße', [[{ sidewalk: 'both' }, 1], [{ sidewalk: 'left' }, -1], [{ 'sidewalk:right': 'yes' }, -1], [{ sidewalk: 'no' }, 1], [{}, 1], [{ sidewalk: 'both' }, 0]].map(([t, s]) => api.sidewalkAt(t, s)), [true, false, true, false, null, null]);
  eq('sidewalk auf der Seite des Steigs', [P, Q].map((p) => api.sidewalkOfRoad({ platforms: [p], name: '' }, [{ ...road, tags: { sidewalk: 'right' } }])), [true, false]);

  const site = (world, id = 'p') => { const sides = api.sidesOf(world), side = sides.find((s) => s.platforms.some((p) => p.id === id)), list = api.linksOf(side, sides, world); return { side, sides, list, equipment: api.equipmentOf(side, list) }; };
  const clash = (tags, facilities, more = {}) => site(place({ platforms: [{ ...P, tags: { ...P.tags, ...tags } }, ...(more.platforms ?? [])], facilities, areas: more.areas ?? [] })).equipment.filter((e) => e.clash).map((e) => `${e.key} ${e.clash}`);
  eq('shelter=no neben Häuschen', clash({ shelter: 'no' }, [shelter('h', 1, -7)]), ['shelter object']);
  eq('kein Widerspruch', [clash({ shelter: 'yes' }, [shelter('h', 1, -7)]), clash({}, [shelter('h', 1, -7)]), clash({ shelter: 'yes' }, []), clash({ shelter: 'no' }, [])], [[], [], [], []]);
  eq('kein Widerspruch bei zweifelhafter Zuordnung', [clash({ shelter: 'no' }, [shelter('h', 5, -7)], { platforms: bays.platforms.slice(1) }), clash({ shelter: 'no' }, [shelter('h', 12, -7)])], [[], []]);
  eq('Widerspruch durch gemeinsame stop_area', clash({ shelter: 'no' }, [shelter('h', 12, -7)], { areas: [area('a', 'p h')] }), ['shelter object']);
  eq('Mast und Steig widersprechen sich', clash({ bench: 'yes' }, [], { platforms: [{ ...platform('w', 'Markt', [-5, -6], [5, -6]), tags: { public_transport: 'platform', name: 'Markt', bench: 'no' } }] }), ['bench tags']);

  const overview = (world, inArea = false, sidewalk = null) => { const s = site(world), o = api.overviewOf(s.side, s.list, s.equipment, inArea, sidewalk); return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.map((e) => e.key + (e.how ? `:${e.how}` : '')).join(' ')])); };
  eq('Übersicht: bloßer Mast', overview(place({ platforms: [P] })), { found: '', denied: '', missing: 'stop waiting shelter bench bin stop_area', untagged: 'lit tactile_paving wheelchair board' });
  eq('Übersicht: ausgestattet', overview(place({ platforms: [{ ...P, tags: { ...P.tags, bin: 'yes', bench: 'no', lit: 'yes', wheelchair: 'limited' } }], stops: [stop('s', 'Markt', 0)], facilities: [shelter('h', 1, -7, { bench: 'yes' })] }), true, true),
    { found: 'stop:name waiting:road shelter:near bench:shelter bin:tag lit:tag wheelchair:tag stop_area:relation', denied: '', missing: '', untagged: 'tactile_paving board' });
  eq('Übersicht: laut Steig nicht da', overview(place({ platforms: [{ ...P, tags: { ...P.tags, shelter: 'no', bench: 'separate' } }] }), false, false).denied, 'waiting shelter');

  const areas = (world, id = 'p') => { const s = site(world, id), f = api.areaFinding(s.side, s.sides, world); return f && [f.kind, f.area, f.members.map((m) => `${m.role} ${m.id}`).join(), f.minor]; };
  const S = stop('s', 'Markt', 1);
  eq('stop_area vollständig', areas(place({ platforms: [P, Q], stops: [S], areas: [area('a', 'p q s')] })), null);
  eq('Halteposition fehlt in der stop_area', areas(place({ platforms: [P], stops: [S], areas: [area('a', 'p')] })), ['part', 'a', 'stop s', false]);
  eq('Steig fehlt in der stop_area', areas(place({ platforms: [P], stops: [S], areas: [area('a', 's')] })), ['part', 'a', 'platform p', false]);
  eq('nur der Mast fehlt', areas(place({ platforms: [platform('w', 'Markt', [-5, -6], [5, -6]), P], stops: [S], areas: [area('a', 'w s')] })), ['part', 'a', 'platform p', true]);
  eq('stop_area der Gegenrichtung', areas(place({ platforms: [P, Q], areas: [area('a', 'q')] })), ['part', 'a', 'platform p', false]);
  eq('keine stop_area: beide Richtungen, mit Ausstattung', areas(place({ platforms: [P, Q], stops: [S], facilities: [shelter('h', 1, -7)] })), ['none', '', 'stop s,platform p,platform q, h', false]);
  eq('keine stop_area: fremder Steig bleibt draußen', areas(place({ platforms: [P, platform('k', 'Kirche', [30, -5])] })), ['none', '', 'platform p', false]);
  eq('ohne Namen kein Angebot', areas(place({ platforms: [platform('p', '', [0, -5])] })), null);
  eq('zwei stop_areas', [areas(place({ platforms: [P], stops: [S], areas: [area('a', 'p'), area('b', 's')] }))[0], areas(place({ platforms: [P], stops: [S], areas: [area('a', 'p s'), area('b', 'p')] }))], ['split', null]);
  eq('stop_area_group statt stop_area', [areas(place({ platforms: [P, Q], groups: [area('g', 'q')] })), areas(place({ platforms: [P], groups: [area('g', 'p')], areas: [area('a', 'p')] }))], [['group', 'g', '', false], null]);
  eq('zweifelhafte Halteposition wird nicht ergänzt', areas(place({ platforms: [P], stops: [stop('s', 'Markt', 9), stop('t', 'Markt', -9)], areas: [area('a', 'p')] })), null);

  const refs = (value, numbers, maybe) => { const f = api.refFinding({ platforms: [{ ...P, tags: value ? { route_ref: value } : {} }], name: 'Markt' }, numbers, maybe); return f && [f.untagged.join(), f.unknown.join()]; };
  eq('route_ref', [refs('120;121', ['121', '120']), refs('120', ['120', '125']), refs('120;126', ['120']), refs('', ['120']), refs('n 1, 120', ['120', 'N1'])], [null, ['125', ''], ['', '126'], null, null]);
  eq('route_ref: Schreibweisen', [refs('5/15;160(A);Flixbus 030', ['5', '15', '160', '030']), refs('5/15', ['5']), refs('1', ['11'])], [null, ['', '15'], ['11', '1']]);
  eq('route_ref: Linie nur mit Halteposition', refs('120;126', ['120'], ['126', '127']), null);
}

// --- Rules (rules.js), named by their number in the wiki ---------------------------------------
{
  const short = (list) => list.map((f) => [f.rule, f.kind, ...f.args].join(' '));
  const way = (id, nodes, tags) => ({ id, nodes: nodes.split('-'), tags });
  const road = (list) => list.map((w, key) => ({ key, member: { id: w.id, type: 'way', role: w.role ?? '' }, way: w }));
  const dir = (tags, mode = 'bus') => { const d = api.directions(tags, mode); return d.forward && d.backward ? 0 : d.forward ? 1 : -1; };

  eq('G4 Einbahn', [{}, { oneway: 'yes' }, { oneway: '-1' }, { oneway: 'yes', 'oneway:bus': 'no' }, { oneway: 'yes', 'oneway:psv': 'no' }, { 'oneway:bus': 'yes' }, { oneway: 'yes', 'oneway:psv': 'no', 'oneway:bus': 'yes' }].map((t) => dir(t)), [0, 1, -1, 0, 0, 1, 1]);
  eq('G4 Busspuren', [{ oneway: 'yes', busway: 'lane' }, { oneway: 'yes', 'busway:right': 'lane' }, { oneway: 'yes', busway: 'opposite_lane' }, { oneway: 'yes', 'busway:left': 'opposite_lane' }, { oneway: 'yes', 'oneway:bus': 'yes', busway: 'opposite_lane' }].map((t) => dir(t)), [1, 1, 0, 0, 1]);
  eq('G4 Kreisverkehr und Autobahn', [{ junction: 'roundabout' }, { junction: 'circular' }, { junction: 'circular', oneway: 'yes' }, { highway: 'motorway' }, { highway: 'motorway', oneway: 'no' }].map((t) => dir(t)), [1, 0, 1, 1, 0]);
  eq('G4 je Fahrzeug', [dir({ oneway: 'yes', 'oneway:trolleybus': 'no' }, 'trolleybus'), dir({ oneway: 'yes', 'oneway:trolleybus': 'no' }), dir({ oneway: 'yes', 'oneway:tourist_bus': 'no' }, 'coach'), dir({ oneway: 'yes', 'oneway:bus': 'no' }, 'share_taxi'), dir({ oneway: 'yes', 'oneway:taxi': 'no' }, 'share_taxi')], [0, 1, 0, 1, 0]);
  eq('G1 Verkehrsmittel', ['bus', 'tram', 'train', 'funicular', 'ferry', 'railway', 'tracks', 'hiking'].map((r) => api.isRoute({ type: 'route', route: r })), [true, true, true, true, true, false, false, false]);

  const why = (tags, mode = 'bus') => { const f = api.unfit(tags, mode); return f && `${f.why} ${f.value}`; };
  eq('W03 befahrbar', [{ highway: 'residential' }, { highway: 'service', access: 'no', bus: 'yes' }, { highway: 'pedestrian', psv: 'yes' }, { highway: 'service', access: 'no', motor_vehicle: 'yes' }, { highway: 'service', access: 'no', 'bus:forward': 'designated' }, { highway: 'secondary', access: 'no @ (2026 Aug 31)' }].map((t) => why(t)), [null, null, null, null, null, null]);
  eq('W03 nicht befahrbar', [{ highway: 'service', access: 'no' }, { highway: 'residential', bus: 'no' }, { highway: 'residential', motor_vehicle: 'no' }, { highway: 'footway' }, { highway: 'footway', cycleway: 'shared_lane' }, { 'demolished:highway': 'motorway' }, {}].map((t) => why(t)), ['access access=no', 'access bus=no', 'access motor_vehicle=no', 'kind highway=footway', 'kind highway=footway', 'kind demolished:highway=motorway', 'kind ']);
  eq('W04 Baustelle', [why({ highway: 'construction', bus: 'yes' }), why({ highway: 'primary', construction: 'minor' }), why({ railway: 'construction' }, 'tram')], ['building highway=construction', null, 'building railway=construction']);
  eq('B01 Gleise', [['light_rail', 'tram'], ['rail', 'tram'], ['tram', 'subway'], ['rail', 'train'], ['tram', 'train'], ['disused', 'train'], ['rail', 'monorail'], ['funicular', 'funicular']].map(([r, m]) => !why({ railway: r }, m)), [true, true, true, true, false, false, false, true]);
  eq('B01 Fähre', [why({ route: 'ferry' }, 'ferry'), why({ waterway: 'river' }, 'ferry')], [null, 'kind waterway=river']);
  eq('W03 je Grund ein Befund', api.unfitWays(road([way('a', '1-2', { highway: 'footway' }), way('b', '2-3', { highway: 'residential' }), way('c', '3-4', { highway: 'footway' })]), 'bus').map((f) => [f.rule, f.args, f.at]), [['W03', ['2', 'highway=footway'], [0, 2]]]);
  eq('B05 Rangiergleis', [short(api.unfitWays(road([way('a', '1-2', { railway: 'rail', service: 'yard' })]), 'train')), api.unfitWays(road([way('a', '1-2', { railway: 'rail', service: 'siding' })]), 'train')], [['B05 yard 1'], []]);

  {
    const members = [{ id: 's', type: 'node', role: 'stop' }, { id: 'a', type: 'way', role: 'forward' }, { id: 'b', type: 'way', role: 'hail_and_ride' }, { id: 'c', type: 'way', role: '' }];
    const list = members.slice(1).map((member, key) => ({ key, member, way: null })), [f] = api.wayRoles(list, members);
    eq('W08 Rolle am Weg', [short([f]), f.fix.members.map((m) => m.role)], [['W08 wayRole 1 forward'], ['stop', '', 'hail_and_ride', '']]);
    eq('W08 alles leer', api.wayRoles(list.slice(1), members), []);
  }
  {
    const tags = { p: { public_transport: 'platform' }, b: { highway: 'bus_stop' }, s: { public_transport: 'stop_position' }, t: { railway: 'tram_stop' }, x: null };
    const roles = (text, onRoad = '') => { const members = text.split(' ').map((v) => { const [id, role] = v.split(':'); return { id, type: 'node', role }; }), [f] = api.wrongRoles(members, (id) => tags[id], (m) => onRoad.includes(m.id)); return f ? f.fix.members.map((m) => m.role).join() : null; };
    eq('H02 falsche Rolle', [roles('p:stop s:platform'), roles('b:stop_exit_only'), roles('s:stop p:platform b:platform')], ['platform,stop', 'platform_exit_only', null]);
    eq('H02 im Zweifel nichts', [roles('b:stop', 'b'), roles('t:platform'), roles('x:stop')], [null, null, null]);
  }

  // A straight road to the east; 0.0001° are about 11 m, platforms on the right (south) in right-hand traffic.
  const metre = (m, n = 0) => [m / 111195, n / 111195];
  const place = {};
  const straight = (n) => Array.from({ length: n }, (_v, i) => [metre(i * 200), metre(i * 200 + 200)]);
  const stops = (text) => text.split(' ').map((v) => { const [id, metres, north] = v.split('/'); place[id] = [metre(+metres, +(north ?? 0))]; return { id, type: 'node', role: /^p/.test(id) ? 'platform' : 'stop' }; });
  const describe = (m) => ({ name: m.id.replace(/^[ps]/, '').replace(/\d$/, ''), points: place[m.id] });
  const stopping = (text, drawn, more) => api.haltsOf(stops(text), describe, drawn, more);
  const state = (text, drawn, more) => { const h = stopping(text, drawn, more); return [api.orderOf(h), h.filter((y) => y.misplaced).map((y) => y.name).join()]; };
  eq('H04 richtig', state('sA/50 pA/50/-5 sB/250 pB/250/-5 sC/450 pC/450/-5', straight(3), { side: -1 }), ['ok', '']);
  eq('H04 falsch einsortiert', state('pA/50/-5 pC/450/-5 pB/250/-5 pD/590/-5', straight(3), { side: -1 }), ['order', 'B']);
  eq('H04 Steig steht getrennt', state('sA/50 sB/250 sC/450 pA/50/-5', straight(3), { side: -1 }), ['apart', 'A']);
  eq('H04 Fahrweg andersherum', state('pA/450/5 pB/250/5 pC/50/5', straight(3), { side: -1 })[0], 'backwards');
  eq('H04 andersherum, Straßenseite nur aus der Linie selbst', api.orderOf(stopping('pA/450/-5 pB/250/-5 pC/50/-5', straight(3), { side: -1 }), false), 'backwards');
  eq('H04 andersherum ohne Straßenseite', state('sA/550 sB/400 sC/250 sD/50', straight(3))[0], 'backwards');
  {
    const h = stopping('sA/50 sB/250 sC/450 pB/250/-5', straight(3), { side: -1 });
    eq('H04 Steig kommt zu seiner Haltestelle', api.sortedHalts(h).map((y) => y.members[0].id).join(), 'sA,sB,pB,sC');
  }
  {
    // There and back on one road, the far end in between: the side tells which time the stop is served.
    const there = [metre(0), metre(200)], line = [there, [metre(200), metre(400)], [metre(400), metre(200)], [...there].reverse()], ways = ['a', 'b', 'b', 'a'];
    eq('H04 Straße hin und zurück', [stopping('pA/100/-5 pB/390/-5 pC/100/5', line, { side: -1, ways }).map((h) => [h.at, h.misplaced]), state('pC/100/5 pB/390/-5 pA/100/-5', line, { side: -1, ways })[0] !== 'ok'], [[[0, false], [1, false], [3, false]], true]);
  }
  eq('H05 abseits ab 60 m', stopping('pA/50/-59 pB/250/-61', straight(3)).map((h) => h.far), [false, true]);

  const chain = (n) => road(Array.from({ length: n }, (_v, i) => way(`w${i}`, `${i}-${i + 1}`, { highway: 'residential' })));
  const ends = (text, drawn, list = chain(drawn.length)) => short(api.looseEnds(list, drawn, stopping(text, drawn), (id) => place[id]));
  eq('W06 beginnt und endet richtig', ends('pA/10/-5 pB/250/-5 pC/590/-5', straight(3)), []);
  eq('W06 überzählige Wege', ends('pA/210/-5 pB/350/-5', straight(3)), ['W06 before 1 200 A', 'W06 behind 1 200 B']);
  eq('W06 zu kurz', ends('sA/0 sB/250 sC/630', straight(3)), ['W06 shortEnd 30 C']);
  eq('W06 Vorschlag kürzt nur die Enden', api.looseEnds(chain(3), straight(3), stopping('pA/10/-5 pB/250/-5', straight(3)), (id) => place[id])[0].fix.order.map((y) => y.member.id), ['w0', 'w1']);

  {
    // Road 0-1-2 with a loop at the end; the last platform stands north, on the left side.
    const loc = { 0: metre(0), 1: metre(200), 2: metre(260), 3: metre(290, 20), 4: metre(290, -20), 9: metre(900) };
    const all = [way('a', '0-1', { highway: 'residential' }), way('b', '1-2', { highway: 'residential' }), way('l1', '2-3', { highway: 'service' }), way('l2', '3-4-2', { highway: 'service' })];
    const lineOf = (w) => w.nodes.map((n) => loc[n]), length = (w) => api.lineLength(lineOf(w));
    const back = (list, text, side = -1) => {
      const items2 = road(list), a = api.analyse(items2, 'bus'), drawn = list.map(lineOf), h = stopping(text, drawn, { side });
      return api.turnBack(items2, a.passes, h[h.length - 1], side, 'bus', (id) => place[id], { waysAt: (n) => all.filter((w) => w.nodes[0] === n || w.nodes[w.nodes.length - 1] === n), lengthOf: length, lineOf }).map((w) => w.id).join();
    };
    eq('W07 wenden und zurück', back(all.slice(0, 1), 'pA/10/-5 pB/150/5'), 'b,l2,l1,b,a');
    eq('W07 Steig auf der richtigen Seite', back(all.slice(0, 1), 'pA/10/-5 pB/150/-5'), '');
    eq('W07 Einbahn: nichts melden', back([{ ...all[0], tags: { highway: 'residential', oneway: 'yes' } }], 'pA/10/-5 pB/150/5'), '');
    eq('W07 Busbahnhof: beide Seiten möglich', back([{ ...all[0], tags: { highway: 'service' } }], 'pA/10/-5 pB/150/5'), '');
    eq('W07 Straßenseite unbekannt', back(all.slice(0, 1), 'pA/10/-5 pB/150/5', 0), '');
  }

  {
    const both = (names, tags = {}, list = chain(3)) => short(api.bothDirections({ route: 'bus', ...tags }, list, straight(3), names.flatMap((name, i) => [{ id: `${name}1`, name, points: [metre(100 + i * 150, -5)] }, { id: `${name}2`, name, points: [metre(110 + i * 150, 5)] }])));
    eq('H06 beide Richtungen', [both(['A', 'B', 'C']), both(['A', 'B']), both(['A', 'B', 'C'], { roundtrip: 'yes' }), both(['A', 'B', 'C'], { from: 'X', to: 'X' }), both(['A', 'B', 'C'], { route: 'tram' })], [['H06 both 3'], [], [], [], []]);
    eq('H06 Wege hin und zurück', both(['A', 'B', 'C'], {}, [...chain(3), ...chain(3)]), []);
  }

  {
    const rail = (tags) => road(tags.map((t, i) => way(`w${i}`, `${i}-${i + 1}`, { railway: 'tram', ...t })));
    const tracks = (list, drawn, mode = 'tram', where = []) => short(api.trackFindings(list, api.analyse(list, false).passes, drawn, mode, where));
    eq('B02 gegen die Gleisrichtung', [tracks(rail([{ oneway: 'yes' }, { oneway: '-1' }, {}]), straight(3)), tracks(rail([{ oneway: '-1', 'oneway:tram': 'no' }, {}]), straight(2)), tracks(rail([{ oneway: '-1' }, {}]), straight(2), 'train')], [['B02 trackWay 1'], [], []]);
    eq('B04 Spurweite', [tracks(rail([{ gauge: '1000' }, { gauge: '1000;1435' }, { gauge: '1435' }]), straight(3)), tracks(rail([{ gauge: '1000' }, { gauge: '1435' }, {}]), straight(3))], [[], ['B04 gauge 1000 1435']]);
    const sharp = [[metre(0), metre(200)], [metre(200), metre(20, 10)]];
    eq('B03 Spitzkehre nur am Halt', [tracks(rail([{}, {}]), sharp), tracks(rail([{}, {}]), sharp, 'tram', [metre(250)]), tracks(rail([{}, {}]), straight(2))], [['B03 reversal'], [], []]);
    eq('B03 nicht auf Straßen', tracks(rail([{}, {}]), sharp, 'bus'), []);
  }

  const more = (tags, names, far = 500) => short(api.moreTags(tags, names && names.map((n, i) => ({ names: [n], points: [metre(i * far)] }))));
  eq('T03 Name', [more({ name: 'Bus 5: Markt => Bahnhof', from: 'Markt', to: 'Hafen' }), more({ name: 'Bus 5: Markt => Hafen', from: 'Markt', to: 'Hafen' }), more({ name: 'Bus 5: Markt <=> Dorf', from: 'Markt', to: 'Hafen' }), more({ name: 'Ringbus', from: 'A', to: 'B' })], [['T03 name to Hafen Bahnhof'], [], [], []]);
  eq('T04 via', [more({ via: 'Kirche;Mühle' }, ['Markt', 'Kirche', 'Hafen']), more({ via: 'Mühle' }, ['Markt', '', 'Hafen']).length, more({ via: 'Mühle' }, null)], [['T04 via Mühle'], 1, []]);
  eq('T06 Ringlinie', [more({}, ['Markt', 'Kirche', 'Markt'], 50), more({ roundtrip: 'yes' }, ['Markt', 'Kirche', 'Hafen']), more({ roundtrip: 'yes' }, ['Markt', 'Kirche', 'Markt'], 50), more({}, ['Markt', 'Kirche', 'Hafen'])], [['T06 round Markt'], ['T06 noRound Markt Hafen'], [], []]);
  eq('T07 Schreibweise', [more({ duration: '00:31', interval: '10', colour: '#FF0000' }), more({ duration: '31 min', interval: '00:75' }), more({ colour: 'light_red' }), more({ color: 'red' })], [[], ['T07 time duration 31 min', 'T07 time interval 00:75'], ['T07 colour light_red'], ['T07 color red']]);
  eq('T02 anderer Name der Haltestelle', [{ first: 'Köln Hbf', last: 'Hafen' }, { first: 'Köln Hbf', last: 'Hafen', names: [['Köln Hbf', 'Dom'], ['Hafen']] }].map((e) => api.tagFindings({ from: 'Dom', to: 'Hafen', 'public_transport:version': '2' }, [], e, true).length), [1, 0]);

  const master = (id, tags, members = 'r') => ({ id, tags: { type: 'route_master', route_master: 'bus', ...tags }, members: members.split(' ').map((m) => ({ id: m, type: /^r/.test(m) ? 'relation' : 'way', role: '' })) });
  const differs = (own, top) => { const r = { id: 'r', tags: { type: 'route', route: 'bus', ...own } }; return api.masterFindings(r, [master('m', top)], [r]).findings.filter((f) => f.kind === 'tag').map((f) => f.key).join(); };
  eq('M01 ref', [differs({ ref: '5' }, { ref: '5/15' }), differs({ ref: '43b' }, { ref: '43' }), differs({ ref: '43' }, { ref: '4' }), differs({ ref: '4a' }, { ref: '43' }), differs({ ref: 'N 1' }, { ref: 'N1' })], ['', '', 'ref', 'ref', '']);
  eq('M01 ref des Betreibers', [differs({ ref: '5', 'ref:VRM': '420' }, { ref: '7', 'ref:VRM': '420' }), differs({ ref: '5', 'ref:VRM': '421' }, { ref: '5', 'ref:VRM': '420' })], ['', 'ref:VRM']);
  eq('M01 gemeinsamer Wert genügt', [differs({ network: 'VRS;VRR' }, { network: 'VRR' }), differs({ operator: 'A' }, { operator: 'B' })], ['', 'operator']);
  const masters = (tags, ...list) => short(api.moreMasters(tags, list, (id) => ({ r: { type: 'route' }, rx: { type: 'site' } })[id] ?? null));
  eq('M01 M02 M04', [masters({ route: 'bus' }, master('m')), masters({ route: 'trolleybus' }, master('m')), masters({ route: 'tram' }, master('m')), masters({ route: 'bus' }, master('m'), master('n')), masters({ route: 'bus' }, master('m', {}, 'r rx w1 runknown'))], [[], [], ['M01 mode tram bus'], ['M02 masters 2'], ['M04 strange 2']]);

  {
    const tags = { s: { public_transport: 'stop_position' }, p: { public_transport: 'platform' } }, member = (id) => ({ id, type: 'node', role: '' });
    const objects = (id, roads) => short(api.stopObjects([member(id)], (y) => tags[y], () => roads));
    eq('S01 Halteposition ohne Straße', [objects('s', []), objects('s', [{ highway: 'footway' }]), objects('s', [{ highway: 'residential' }]), objects('s', [{ railway: 'light_rail' }]), objects('s', [{ route: 'ferry' }]), objects('s', null)], [['S01 loose 1'], ['S01 loose 1'], [], [], [], []]);
    eq('S02 Steig auf der Fahrbahn', [objects('p', [{ highway: 'primary' }]), objects('p', [{ highway: 'footway' }]), objects('p', [{ highway: 'platform' }]), objects('p', [])], [['S02 inside 1'], [], [], []]);
  }
  eq('G7 Steig im Namen', ['Bahnhof (6)', 'ZOB, Steig B', 'ZOB Bussteig 12', 'Platz der Einheit', 'Straße des 17', 'Markt (Rathaus)'].map((n) => [api.placeName(n), api.bayIn(n)].join('|')), ['Bahnhof|6', 'ZOB|b', 'ZOB|12', 'Platz der Einheit|', 'Straße des 17|', 'Markt (Rathaus)|']);
  eq('T02 Steig stört nicht', [api.similarName('Montabaur Bahnhof', 'Bahnhof (6)'), api.similarName('Montabaur Bahnhof', 'Rathaus (6)')], [true, false]);
  eq('S03 Netz vor der Nummer', [api.refFinding({ platforms: [{ tags: { route_ref: 'UL806' } }] }, ['806'], [], ['UL']), api.refFinding({ platforms: [{ tags: { route_ref: 'UL806' } }] }, ['806'])?.untagged], [null, ['806']]);
  {
    const list = road([way('a', '1-2', { route: 'ferry' })]), a = api.analyse(list, false), line = [metre(0), metre(500)];
    const first = (text) => api.orient(list, a, false, stops(text), (id) => place[id], line).passes[0].enter;
    eq('G5 einzelner Weg: Richtung nach den Haltestellen', [first('sA/0 sB/500'), first('sB/500 sA/0')], ['1', '2']);
  }
  const base = { type: 'restriction', restriction: 'no_left_turn' }, turn = [{ id: 'w1', type: 'way', role: 'from' }, { id: 'n1', type: 'node', role: 'via' }, { id: 'w2', type: 'way', role: 'to' }];
  const holds = (tags, mode = 'bus') => { const r = api.restrictionFor({ id: 'r', tags, members: turn }, mode); return r ? (r.sometimes ? 'zeitweise' : 'ja') : 'nein'; };
  eq('W05 für wen ein Verbot gilt', [holds(base), holds({ ...base, except: 'psv' }), holds({ ...base, except: 'bus' }), holds({ ...base, except: 'bus', 'restriction:bus': 'no_left_turn' }), holds({ ...base, type: 'restriction:hgv' }), holds({ type: 'restriction', 'restriction:conditional': 'no_left_turn @ (07:00-09:00)' })], ['ja', 'nein', 'nein', 'ja', 'nein', 'zeitweise']);
  eq('W05 Sammeltaxi ist kein Bus', [holds({ ...base, except: 'bus' }, 'share_taxi'), holds({ ...base, except: 'taxi' }, 'share_taxi')], ['ja', 'nein']);

  const look = require('../look.js');
  eq('Reiter: jede geprüfte Art hat genau einen', [...api.ROAD_ROUTES, ...api.RAIL_ROUTES, 'ferry'].map((m) => look.CLASSES.filter((c) => c.modes.includes(m)).length), Array(12).fill(1));
  eq('Reiter und Knöpfe haben ein Symbol und einen Namen', [look.CLASSES.filter((c) => !look.ICONS[c.key] || source('content.js').split(`${c.key}: '`).length < 5).length, [...source('content.js').matchAll(/(?:iconButton|icon|saying)\('(\w+)'/g)].map((m) => m[1]).filter((n) => !look.ICONS[n])], [0, []]);
  eq('Kurzname', [{ name: 'Bus 120: A => B', ref: '120' }, { name: 'Linie 12: A <=> B', ref: '12' }, { name: 'Ringbus: Nord', ref: '7' }, { name: 'RB 24: Köln -> Trier', ref: 'RB24' }, { ref: '5', from: 'A', to: 'B', via: 'C' }, { name: 'Schwebebahn' }].map(look.shortName), ['A → B', 'A ↔ B', 'Ringbus: Nord', 'Köln → Trier', 'A → C → B', 'Schwebebahn']);
  eq('Schrift auf der Linienfarbe', ['#ffff00', '#000080', '#ffffff', '#c00000', '#8fc640'].map(look.inkOn), ['#000000', '#ffffff', '#000000', '#ffffff', '#000000']);
  eq('Oberfläche spricht nicht nur vom Bus', ['content.js', 'migrate.js', 'popup.js'].flatMap((f) => source(f).replace(/^\s*(\/\/|\*|\/\*).*$/gm, '').match(/Buslinie|der Bus |the bus |bus routes?\b/gi) ?? []), []);

  const kinds = [...source('rules.js').matchAll(/finding\('(\w+)', (?:rail \? '(\w+)' : )?'(\w+)'/g)].flatMap((m) => [m[2], m[3]]).filter(Boolean);
  eq('Jeder Befund hat Worte in beiden Sprachen', [Object.keys(api.WORDS.de).join() === Object.keys(api.WORDS.en).join(), kinds.filter((k) => !api.WORDS.en[k])], [true, []]);
  eq('Worte ohne Lücken', Object.values(api.WORDS).flatMap((l) => Object.values(l)).filter((f) => /undefined/.test(f(...Array(f.length).fill('1')).join(' ')) || f('1', '2', '3').length !== 2).length, 0);
}

console.log(fail ? `${fail} von ${count} fehlgeschlagen` : `alle ${count} Prüfungen bestanden`);
process.exit(fail ? 1 : 0);
