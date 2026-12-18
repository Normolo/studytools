'use strict';
// Notebooks: page ranges, volumes, entries, search and the Foolscap Volumes import. Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const N = require('./notebooks.js');

test('page ranges read the ways they are written', () => {
  assert.deepStrictEqual(N.pageRange('126 - 129'), [126, 129]);
  assert.deepStrictEqual(N.pageRange('136 -142'), [136, 142]);
  assert.deepStrictEqual(N.pageRange('45–48'), [45, 48]);
  assert.deepStrictEqual(N.pageRange('163'), [163, 163]);
  assert.deepStrictEqual(N.pageRange('129-126'), [126, 129]);
  assert.strictEqual(N.pageRange('Appendix A'), null);
  assert.strictEqual(N.fmtPages('126 - 129'), 'p.126–129');
  assert.strictEqual(N.fmtPages('Appendix A'), 'Appendix A');
  assert.strictEqual(N.pageCount('225 - 233'), 9);
});

test('volumes and entries are sanitised', () => {
  assert.throws(() => N.sanitizeVolume({ name: ' ' }), /name/);
  assert.throws(() => N.sanitizeVolume({ name: 'V', colour: 9 }), /colour/);
  const v = N.sanitizeVolume({ name: ' Volume 6 ', startPage: 335, group: ' ', junk: 1 });
  assert.deepStrictEqual(v, { name: 'Volume 6', desc: '', startPage: 335, colour: 0, archived: false });
  assert.throws(() => N.sanitizeEntry({ volume: 'v', title: 'x' }), /page/);
  assert.throws(() => N.sanitizeEntry({ volume: 'v', pages: '1' }), /title/);
  const e = N.sanitizeEntry({ volume: 'v', pages: ' 12 ', unit: 'mat 1211', title: 'Proofs', tags: 'proofs, PP, pp, ', task: '' });
  assert.deepStrictEqual(e, { volume: 'v', pages: '12', unit: 'MAT1211', title: 'Proofs', body: '', tags: ['proofs', 'PP'], task: null });
});

const vol = { id: 'v2', startPage: 126 };
const es = [
  { id: 'a', volume: 'v2', pages: '126 - 129', unit: 'MAT1116', title: 'Vectors PP 2025', body: '', tags: ['pp'] },
  { id: 'b', volume: 'v2', pages: '129 - 132', unit: 'MAT1116', title: 'Vectors PP 2023', body: '', tags: ['PP'] },
  { id: 'c', volume: 'v2', pages: '144 -146', unit: 'MAT1115', title: 'Groups PP 2023', body: 'Not in practice', tags: ['PP'] },
  { id: 'd', volume: 'v2', pages: '174 - 183', unit: 'CPS1014', title: 'OS definitions', body: 'from Anki', tags: ['definitions', 'PP'] },
];

test('next free page, skipped pages and overlaps', () => {
  assert.strictEqual(N.nextFreePage(vol, es), 184);
  assert.strictEqual(N.nextFreePage({ id: 'new', startPage: 335 }, es), 335);
  assert.deepStrictEqual(N.gaps(vol, es), [[133, 143], [147, 173]]);
  assert.deepStrictEqual(N.overlaps({ id: 'x', volume: 'v2', pages: '128' }, es).map(e => e.id), ['a']);
  assert.deepStrictEqual(N.overlaps({ id: 'x', volume: 'v1', pages: '128' }, es), [], 'another volume');
});

test('search: words, page numbers, unit and tag', () => {
  assert.deepStrictEqual(N.search(es, 'vectors 2023').map(e => e.id), ['b']);
  assert.deepStrictEqual(N.search(es, '130').map(e => e.id), ['b'], 'a page inside a range');
  assert.deepStrictEqual(N.search(es, 'anki').map(e => e.id), ['d'], 'the notes too');
  assert.deepStrictEqual(N.search(es, '', { unit: 'MAT1116', tag: 'PP' }).map(e => e.id), ['a', 'b'], 'tags ignore case');
  assert.deepStrictEqual(N.tagCounts(es).map(t => [t.tag, t.n]), [['PP', 4], ['definitions', 1]], 'the most used spelling');
});

test('subjects find their pages by module code', () => {
  const subs = [{ id: 's', name: 'Vectors', code: 'MAT1116' }, { id: 't', name: 'No code' }];
  assert.strictEqual(N.subjectFor(es[0], subs).id, 's');
  assert.deepStrictEqual(N.entriesForSubject(subs[0], es).map(e => e.id), ['a', 'b']);
  assert.deepStrictEqual(N.entriesForSubject(subs[1], es), []);
});

test('old colours map to the six colours by hue', () => {
  assert.deepStrictEqual(['#5c7cfa', '#f03e3e', '#f59f00', '#2f9e44', '#20c997', '#e64980'].map(N.colourOf), [0, 5, 3, 2, 4, 1]);
});

test('a Foolscap Volumes file imports once', () => {
  let n = 0;
  const file = { volumes: [
    { name: 'Volume 1', desc: 'Y1S2 Exams', startPage: 1, color: '#5c7cfa', archived: true, pages: [
      { pageNum: '121-125', unit: 'MAT1116', title: 'Vectors PP 2023', body: 'https://claude.ai/share/x', tags: ['PP'], updatedAt: '2026-06-05T08:45:42.396Z' },
      { pageNum: '', title: 'No pages' }] },
    { name: 'Volume 2', startPage: 126, color: '#f03e3e', pages: [{ pageNum: '163', unit: 'ADMIN', title: 'Study plan', tags: [] }] }] };
  const r = N.importFoolscap(file, { volumes: [], entries: [] }, { newId: () => 'id' + (++n) });
  assert.deepStrictEqual([r.newVolumes, r.added, r.skipped], [2, 2, 1]);
  assert.strictEqual(r.volumes[0].archived, true);
  assert.strictEqual(r.volumes[1].colour, 5);
  assert.strictEqual(r.entries[0].createdAt, '2026-06-05T08:45:42.396Z');
  assert.strictEqual(r.entries[0].volume, r.volumes[0].id);
  const again = N.importFoolscap(file, { volumes: r.volumes, entries: r.entries }, { newId: () => 'id' + (++n) });
  assert.deepStrictEqual([again.newVolumes, again.added], [0, 0], 'the same file twice adds nothing');
  const grouped = N.importFoolscap(file, { volumes: r.volumes, entries: r.entries }, { group: 'Matriculation', archived: true, newId: () => 'id' + (++n) });
  assert.strictEqual(grouped.newVolumes, 2, 'another group is other volumes');
  assert.ok(grouped.volumes.every(v => v.archived && v.group === 'Matriculation'));
  assert.throws(() => N.importFoolscap({}, { volumes: [], entries: [] }), /Foolscap/);
});
