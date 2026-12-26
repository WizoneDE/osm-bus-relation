// Tests for the route logic in ../content.js and the settings: node dev/test.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const api = require('../content.js');
const shared = vm.runInNewContext(`${fs.readFileSync(path.join(__dirname, '..', 'settings.js'), 'utf8')}
;({ OBR_DEFAULTS, obrCleanSettings })`, {});
let fail = 0, count = 0;
const eq = (name, got, want) => { count++; const a = JSON.stringify(got), b = JSON.stringify(want); if (a !== b) { fail++; console.log('FAIL', name, '\n   got ', a, '\n   want', b); } };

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

console.log(fail ? `${fail} von ${count} fehlgeschlagen` : `alle ${count} Prüfungen bestanden`);
process.exit(fail ? 1 : 0);
