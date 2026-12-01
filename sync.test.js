'use strict';
// The Google Tasks merge, without Google. Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const Sync = require('./sync.js');

const L = 'list-1';
const G = (id, title, due, extra) => ({ id, title, due: due ? due + 'T00:00:00.000Z' : undefined, status: 'needsAction',
                                         updated: '2026-12-01T10:00:00.000Z', ...extra });
let n = 0;
const opts = extra => ({ now: '2026-12-01T10:00:00.000Z', newId: () => 'n' + (++n), ...extra });
const data = tasks => ({ settings: {}, tasks: tasks || [], subjects: [] });

// A local task as the first sync would leave it.
function linked(g, extra) {
  const d = data();
  Sync.merge(d, [g], L, opts());
  Object.assign(d.tasks[0], extra || {});
  return d;
}

test('import: open tasks come in on their Google date as the planned day', () => {
  const d = data();
  const r = Sync.merge(d, [G('a', 'Problem sheet 4', '2026-12-17'), G('b', 'Old', '2026-11-01', { status: 'completed' }),
                           G('c', '  ', null), G('d', 'OOP assignment', null, { notes: 'Read the spec' })], L, opts());
  assert.strictEqual(r.imported, 2);
  assert.deepStrictEqual(r.pushes, []);
  const [a, dd] = d.tasks;
  assert.deepStrictEqual([a.title, a.date, a.due, a.start, a.minutes, a.gid, a.glist], ['Problem sheet 4', '2026-12-17', null, null, 60, 'a', L]);
  assert.deepStrictEqual([dd.title, dd.date, dd.notes], ['OOP assignment', null, 'Read the spec']);
});

test('import with "dates are due dates": the date becomes the due date, and Google keeps it until planned', () => {
  const d = data();
  const r = Sync.merge(d, [G('a', 'Signals PP 2020', '2027-02-01')], L, opts({ datesAs: 'due' }));
  assert.deepStrictEqual(r.pushes, [], 'nothing to send: Google already has that date');
  const t = d.tasks[0];
  assert.deepStrictEqual([t.date, t.due, t.gDateIsDue], [null, '2027-02-01', true]);
  // Planned for a day: Google's date becomes the planned day, the due date shows in the notes.
  Object.assign(t, { date: '2026-12-10', start: 600, updatedAt: '2026-12-01T11:00:00.000Z' });
  const r2 = Sync.merge(d, [G('a', 'Signals PP 2020', '2027-02-01')], L, opts({ datesAs: 'due' }));
  assert.strictEqual(r2.pushes.length, 1);
  assert.strictEqual(r2.pushes[0].body.due, '2026-12-10T00:00:00.000Z');
  assert.strictEqual(r2.pushes[0].body.notes, 'Due Mon 1 Feb · Studytools');
});

test('a change in Google comes in; a new day drops the time', () => {
  const d = linked(G('a', 'Sheet 4', '2026-12-17'), { start: 600 });
  const r = Sync.merge(d, [G('a', 'Sheet 4 (all)', '2026-12-18', { updated: '2026-12-01T12:00:00.000Z' })], L, opts());
  assert.strictEqual(r.updated, 1);
  assert.deepStrictEqual(r.pushes, []);
  assert.deepStrictEqual([d.tasks[0].title, d.tasks[0].date, d.tasks[0].start], ['Sheet 4 (all)', '2026-12-18', null]);
});

test('a change here goes to Google, and the time and length stay here', () => {
  const d = linked(G('a', 'Sheet 4', '2026-12-17'));
  Object.assign(d.tasks[0], { date: '2026-12-15', start: 540, minutes: 90, done: true, updatedAt: '2026-12-01T11:00:00.000Z' });
  const r = Sync.merge(d, [G('a', 'Sheet 4', '2026-12-17')], L, opts());
  assert.deepStrictEqual(r.pushes.map(p => [p.kind, p.gid, p.body.due, p.body.status]), [['patch', 'a', '2026-12-15T00:00:00.000Z', 'completed']]);
  assert.ok(!('start' in r.pushes[0].body) && !('minutes' in r.pushes[0].body));
});

test('both sides changed the same field: the newer edit wins', () => {
  let d = linked(G('a', 'Sheet 4', null));
  Object.assign(d.tasks[0], { title: 'Mine', updatedAt: '2026-12-01T13:00:00.000Z' });
  let r = Sync.merge(d, [G('a', 'Theirs', null, { updated: '2026-12-01T12:00:00.000Z' })], L, opts());
  assert.strictEqual(d.tasks[0].title, 'Mine');
  assert.strictEqual(r.pushes[0].body.title, 'Mine');
  d = linked(G('a', 'Sheet 4', null));
  Object.assign(d.tasks[0], { title: 'Mine', updatedAt: '2026-12-01T11:00:00.000Z' });
  r = Sync.merge(d, [G('a', 'Theirs', null, { updated: '2026-12-01T12:00:00.000Z' })], L, opts());
  assert.strictEqual(d.tasks[0].title, 'Theirs');
  assert.deepStrictEqual(r.pushes, []);
});

test('deleted in Google, or gone from the list: deleted here', () => {
  let d = linked(G('a', 'Sheet 4', null));
  Sync.merge(d, [G('a', 'Sheet 4', null, { deleted: true })], L, opts());
  assert.strictEqual(d.tasks.length, 0);
  d = linked(G('a', 'Sheet 4', null));
  Sync.merge(d, [], L, opts());
  assert.strictEqual(d.tasks.length, 0);
});

test('new here goes to Google; samples and other lists stay put; deletes are sent', () => {
  const d = data([
    { id: 'x', title: 'New one', notes: 'n', due: '2026-12-04', date: '2026-12-02', start: 600, minutes: 60, done: false },
    { id: 's', title: 'Sample', notes: '', due: null, date: null, start: null, minutes: 60, done: false, sample: true },
    { id: 'o', title: 'Other list', notes: '', due: null, date: null, start: null, minutes: 60, done: false, gid: 'z', glist: 'list-2' },
  ]);
  d.gDeleted = [{ list: L, id: 'gone' }, { list: 'list-2', id: 'elsewhere' }];
  const r = Sync.merge(d, [], L, opts());
  assert.deepStrictEqual(r.pushes.map(p => [p.kind, p.taskId || p.gid]), [['insert', 'x'], ['delete', 'gone']]);
  assert.deepStrictEqual(r.pushes[0].body, { title: 'New one', notes: 'n\n\nDue Fri 4 Dec · Studytools', due: '2026-12-02T00:00:00.000Z',
                                             status: 'needsAction', completed: null });
  assert.strictEqual(d.tasks.length, 3, 'the task in the other list is not deleted');
});

test('the due line comes off notes from Google, and a new due date is sent', () => {
  assert.strictEqual(Sync.stripFooter('Read it\n\nDue Fri 4 Dec · Studytools'), 'Read it');
  assert.strictEqual(Sync.stripFooter('Due Fri 4 Dec · Studytools'), '');
  const d = linked(G('a', 'Sheet 4', null, { notes: 'Q3\n\nDue Fri 4 Dec · Studytools' }));
  assert.strictEqual(d.tasks[0].notes, 'Q3');
  Object.assign(d.tasks[0], { due: '2026-12-11', updatedAt: '2026-12-01T11:00:00.000Z' });
  const r = Sync.merge(d, [G('a', 'Sheet 4', null, { notes: 'Q3\n\nDue Fri 4 Dec · Studytools' })], L, opts());
  assert.strictEqual(r.pushes[0].body.notes, 'Q3\n\nDue Fri 11 Dec · Studytools');
});
