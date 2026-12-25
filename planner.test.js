'use strict';
// The planning logic shared by the page and the server. Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const P = require('./planner.js');

test('dates: add days, week start, days between', () => {
  assert.strictEqual(P.addDays('2026-12-31', 1), '2027-01-01');
  assert.strictEqual(P.addDays('2026-03-29', 1), '2026-03-30', 'a clock change does not skip a day');
  assert.strictEqual(P.weekStart('2026-12-01', 1), '2026-11-30');   // Tuesday -> Monday
  assert.strictEqual(P.weekStart('2026-12-06', 1), '2026-11-30');   // Sunday -> the Monday before
  assert.strictEqual(P.weekStart('2026-12-06', 0), '2026-12-06');
  assert.strictEqual(P.daysBetween('2026-12-01', '2026-12-04'), 3);
  assert.ok(P.validDate('2028-02-29') && !P.validDate('2026-02-30') && !P.validDate('1 Dec'));
});

test('times and lengths read naturally', () => {
  assert.strictEqual(P.fmtTime(9 * 60 + 5), '9:05');
  assert.strictEqual(P.fmtLength(45), '45 min');
  assert.strictEqual(P.fmtLength(90), '1 h 30 min');
  assert.strictEqual(P.fmtLength(120), '2 h');
  assert.strictEqual(P.snap(67), 60);
  assert.strictEqual(P.snap(68), 75);
});

test('a new task: defaults, and what is refused', () => {
  const t = P.sanitizeTask({ title: '  Problem sheet 4 ' }, null);
  assert.deepStrictEqual(t, { title: 'Problem sheet 4', notes: '', subject: null, due: null, date: null, start: null, minutes: 60, done: false });
  assert.throws(() => P.sanitizeTask({ title: ' ' }, null), /needs a title/);
  assert.throws(() => P.sanitizeTask({ title: 'x', due: '2026-13-01' }, null), /due date/);
  assert.throws(() => P.sanitizeTask({ title: 'x', minutes: 10 }, null), /length/);
  assert.throws(() => P.sanitizeTask({ title: 'x', start: 24 * 60 }, null), /start time/);
});

test('an update keeps what it does not name; no day means no time', () => {
  const prev = P.sanitizeTask({ title: 'x', date: '2026-12-01', start: 600, minutes: 90, due: '2026-12-04' }, null);
  const moved = P.sanitizeTask({ start: 660 }, prev);
  assert.strictEqual(moved.start, 660);
  assert.strictEqual(moved.due, '2026-12-04');
  const unplanned = P.sanitizeTask({ date: null }, prev);
  assert.strictEqual(unplanned.start, null);
  const late = P.sanitizeTask({ start: 23 * 60 + 30 }, prev);
  assert.strictEqual(late.minutes, 30, 'a task never runs past midnight');
});

test('split: part 1 keeps its slot, part 2 waits to be slotted in', () => {
  const t = { id: 'a', title: 'Lab report', notes: 'n', subject: 's', due: '2026-12-07', date: '2026-12-02', start: 840, minutes: 180, done: false };
  const [a, b] = P.splitTask(t);
  assert.strictEqual(a.title, 'Lab report (part 1)');
  assert.strictEqual(a.minutes, 90);
  assert.strictEqual(a.start, 840);
  assert.deepStrictEqual([b.title, b.minutes, b.date, b.due, b.subject], ['Lab report (part 2)', 90, null, '2026-12-07', 's']);
  const [, c] = P.splitTask({ ...b, title: 'Lab report (part 2)' });
  assert.strictEqual(c.title, 'Lab report (part 3)');
  assert.throws(() => P.splitTask({ ...t, minutes: 15 }), /too short/);
});

test('clone: same task, not planned, not done, not linked to Google', () => {
  const t = { id: 'a', title: 'Past paper 2023', notes: 'n', subject: 's', due: '2026-12-07', date: '2026-12-02', start: 840,
              minutes: 120, done: true, actual: 100, paper: true, year: 2023, exam: 'Calculus', reminders: ['r1'],
              gid: 'g', glist: 'l', createdAt: 'x' };
  const c = P.cloneTask(t);
  assert.deepStrictEqual(c, { title: 'Past paper 2023', notes: 'n', subject: 's', due: '2026-12-07', date: null, start: null,
                              minutes: 120, done: false, paper: true, year: 2023, exam: 'Calculus' });
  assert.deepStrictEqual(P.sanitizeTask(c, null), c);
});

test('free time skips calendar events and planned tasks', () => {
  const d = '2026-12-01';
  const events = [{ date: d, start: 9 * 60, end: 11 * 60 }, { date: d, start: 10 * 60, end: 12 * 60 }];
  const tasks = [{ id: 't', date: d, start: 14 * 60, minutes: 60, done: false }];
  assert.deepStrictEqual(P.busyOn(d, events, tasks), [[540, 720], [840, 900]]);
  assert.deepStrictEqual(P.freeOn(d, events, tasks), [[480, 540], [720, 840], [900, 1320]]);
  assert.deepStrictEqual(P.freeOn(d, events, tasks, { skipId: 't' }), [[480, 540], [720, 1320]]);
});

test('suggested slots: one a day, from now, up to the due date', () => {
  const task = { id: 'x', minutes: 90, due: '2026-12-03', date: null, start: null };
  const events = [{ date: '2026-12-01', start: 8 * 60, end: 13 * 60 }, { date: '2026-12-02', start: 8 * 60, end: 22 * 60 }];
  const s = P.suggestSlots(task, events, [], { from: '2026-12-01', days: 7, today: '2026-12-01', nowMin: 14 * 60 + 5 });
  assert.deepStrictEqual(s, [
    { date: '2026-12-01', start: 14 * 60 + 15, minutes: 90 },   // after now, on the quarter hour
    { date: '2026-12-03', start: 8 * 60, minutes: 90 },         // Wednesday is full; nothing after the due date
  ]);
});

test('sample data is all marked as sample', () => {
  const s = P.sampleData('2026-12-01');
  assert.ok(s.tasks.length >= 5 && s.tasks.every(t => t.sample));
  assert.ok(s.subjects.every(x => x.sample));
  for (const t of s.tasks) assert.deepStrictEqual(P.sanitizeTask(t, null), { ...P.sanitizeTask(t, null) });
  assert.ok(P.sampleEvents('2026-11-30').every(e => e.end > e.start && P.validDate(e.date)));
});

test('a done task still takes up its time: marking it done frees nothing', () => {
  const t = { id: 'a', date: '2026-12-01', start: 600, minutes: 60, done: true };
  assert.deepStrictEqual(P.busyOn('2026-12-01', [], [t]), [[600, 660]]);
  assert.ok(!P.freeOn('2026-12-01', [], [t]).some(([a, b]) => a < 660 && b > 600));
});

test('time kept clear around events is not free, and no slot is suggested in it', () => {
  const ev = [{ date: '2026-12-02', start: 600, end: 660 }];           // 10:00 to 11:00
  assert.deepStrictEqual(P.freeOn('2026-12-02', ev, [], { from: 540, to: 720 }), [[540, 600], [660, 720]]);
  assert.deepStrictEqual(P.freeOn('2026-12-02', ev, [], { from: 540, to: 720, buffer: 30 }), [[540, 570], [690, 720]]);
  // A one-hour gap between two events leaves no free time with a 30-minute buffer.
  const two = [...ev, { date: '2026-12-02', start: 720, end: 780 }];
  assert.deepStrictEqual(P.freeOn('2026-12-02', two, [], { from: 660, to: 720, buffer: 30 }), []);
  // Tasks get no buffer; free events none either.
  const task = { id: 'x', date: '2026-12-02', start: 900, minutes: 60 };
  assert.deepStrictEqual(P.busyOn('2026-12-02', [{ date: '2026-12-02', start: 480, end: 540, free: true }], [task], null, 30), [[900, 960]]);
  const s = P.suggestSlots({ id: 'n', minutes: 60 }, two, [], { from: '2026-12-02', days: 1, buffer: 30 });
  assert.deepStrictEqual(s, [{ date: '2026-12-02', start: 480, minutes: 60 }]);
});

test('exams and past papers: found and linked', () => {
  assert.ok(P.isExamTitle('Rings Exam') && P.isExamTitle('Exam: Rings') && !P.isExamTitle('Movie GC post exam pv'));
  assert.strictEqual(P.examName('Linear Algebra 1 Exam'), 'Linear Algebra 1');
  assert.strictEqual(P.moduleCode('Faculty of Science exam. Code: MAT2212 Type'), 'MAT2212');
  assert.strictEqual(P.moduleCode('in 2023 we'), null);
  assert.ok(P.isPaper({ title: 'Rings past paper 2023' }) && P.isPaper({ title: 'PP Rings' }) && !P.isPaper({ title: 'Read the paper' }));
  assert.ok(!P.isPaper({ title: 'Rings past paper 2023', paper: false }) && P.isPaper({ title: 'Mock', paper: true }));
  const exams = [
    { id: 'a', name: 'Rings', code: 'MAT2113', date: '2027-01-27' },
    { id: 'b', name: 'Linear Algebra 1', code: 'MAT2112', date: '2027-01-30' },
  ];
  const subjects = [{ id: 's1', name: 'Algebra', code: 'MAT2112' }];
  assert.strictEqual(P.examFor({ title: 'Rings past paper 2023' }, exams, []).id, 'a');               // by name in title
  assert.strictEqual(P.examFor({ title: 'MAT2112 PP 2022' }, exams, []).id, 'b');                     // by code in title
  assert.strictEqual(P.examFor({ title: 'Past paper 2021', subject: 's1' }, exams, subjects).id, 'b'); // by subject code
  assert.strictEqual(P.examFor({ title: 'Past paper 2021', exam: 'Rings' }, exams, subjects).id, 'a');  // picked by hand
  assert.strictEqual(P.examFor({ title: 'Rings notes' }, exams, []), null);                           // not a paper
  const t = P.sanitizeTask({ title: 'Rings PP 2023', year: 2023, paper: true, exam: 'Rings' }, null);
  assert.deepStrictEqual([t.year, t.paper, t.exam], [2023, true, 'Rings']);
  assert.throws(() => P.sanitizeTask({ title: 'x', year: 12 }, null));
  const u = P.sanitizeTask({ paper: null, year: null, exam: '' }, t);
  assert.ok(!('paper' in u) && !('year' in u) && !('exam' in u));
});

test('auto-plan keeps to the daily cap, the paper cap, study hours and breaks', () => {
  const T = (id, minutes, extra) => ({ id, title: id, minutes, date: null, start: null, done: false, due: null, ...extra });
  const tasks = [T('a', 120), T('b', 120), T('c', 60, { due: '2026-12-02' })];
  const ev = [{ date: '2026-12-02', start: 600, end: 660 }];
  const r = P.autoPlan(tasks, ev, { today: '2026-12-02', days: 7, cap: 180, from: 540, to: 1200, brk: 15, buffer: 30 });
  assert.deepStrictEqual(r.unplaced, []);
  const by = Object.fromEntries(r.plan.map(p => [p.id, p]));
  assert.strictEqual(r.plan[0].id, 'c', 'the one due soonest goes first');
  assert.deepStrictEqual([by.c.date, by.c.start], ['2026-12-02', 690]);         // after the event and its 30 minutes
  assert.deepStrictEqual([by.a.date, by.a.start], ['2026-12-02', 765]);         // 15 minute break after c
  assert.strictEqual(by.b.date, '2026-12-03', 'over 3 h a day spills onto the next day');
  for (const p of r.plan) assert.ok(p.start >= 540 && p.start + p.minutes <= 1200);
  // Past papers: one a day, spread before the exam, oldest first.
  const exams = [{ id: 'x', name: 'Rings', date: '2026-12-12' }];
  const pp = [T('Rings past paper 2024', 120), T('Rings past paper 2022', 120), T('Rings past paper 2023', 120)]
    .map((t, i) => ({ ...t, id: 'p' + i }));
  const q = P.autoPlan(pp, [], { today: '2026-12-02', days: 14, cap: 600, paperCap: 1, exams });
  const days = q.plan.map(p => [p.id, p.date]);
  assert.deepStrictEqual(days.map(x => x[1]), [...new Set(days.map(x => x[1]))], 'one paper a day');
  assert.ok(q.plan.every(p => p.date < '2026-12-12'));
  const day = id => q.plan.find(p => p.id === id).date;
  assert.ok(day('p1') < day('p2') && day('p2') < day('p0'), '2022, then 2023, then 2024');
  assert.ok(day('p0') > '2026-12-06', 'the newest one is close to the exam');
  // Too little room before a deadline: planned after it and reported late.
  const l = P.autoPlan([T('big', 240, { due: '2026-12-02' })], [{ date: '2026-12-02', start: 540, end: 1200 }],
    { today: '2026-12-02', days: 3, cap: 300 });
  assert.deepStrictEqual(l.late, [{ id: 'big', due: '2026-12-02' }]);
  assert.strictEqual(l.plan[0].date, '2026-12-03');
});

test('suggested slots: every gap a day up to perDay, and late ones after the deadline', () => {
  const ev = [{ date: '2026-12-02', start: 600, end: 660 }, { date: '2026-12-02', start: 780, end: 840 }];
  const task = { id: 't', minutes: 60, due: '2026-12-02' };
  const s = P.suggestSlots(task, ev, [], { from: '2026-12-02', days: 2, perDay: 4, limit: 20, pastDue: true });
  assert.deepStrictEqual(s.filter(x => x.date === '2026-12-02').map(x => x.start), [480, 660, 840]);
  assert.ok(s.filter(x => x.date === '2026-12-03').every(x => x.late));
  assert.strictEqual(P.suggestSlots(task, ev, [], { from: '2026-12-02', days: 2 }).length, 1, 'default: first gap, to the deadline');
});

test('split parts are found and merge back into part 1', () => {
  const ts = [
    { id: 'a', title: 'Essay (part 1)', subject: 's', minutes: 60, date: '2026-12-03', start: 600, due: '2026-12-06', notes: 'intro', done: true },
    { id: 'b', title: 'Essay (part 2)', subject: 's', minutes: 90, date: null, start: null, due: '2026-12-05', notes: 'body', done: false },
    { id: 'c', title: 'Essay', subject: 's', minutes: 30 },                                   // another task with that name
    { id: 'd', title: 'Essay (part 3)', subject: 'x', minutes: 30 },                          // another subject
  ];
  assert.deepStrictEqual(P.partsOf(ts[1], ts).map(t => t.id), ['a', 'b']);
  const { keep, drop } = P.mergeTasks(P.partsOf(ts[0], ts));
  assert.deepStrictEqual(drop, ['b']);
  assert.deepStrictEqual([keep.id, keep.title, keep.minutes, keep.date, keep.start, keep.due, keep.notes, keep.done],
    ['a', 'Essay', 150, '2026-12-03', 600, '2026-12-05', 'intro\n\nbody', false]);
  assert.throws(() => P.mergeTasks([ts[0]]));
  // a task never renamed to "(part 1)" is part 1 when there is none
  const old = [{ id: 'e', title: 'Sheet 4', subject: 's', minutes: 60 }, { id: 'f', title: 'Sheet 4 (part 2)', subject: 's', minutes: 30 }];
  assert.deepStrictEqual(P.partsOf(old[1], old).map(t => t.id), ['e', 'f']);
  assert.deepStrictEqual(P.partsOf(old[0], old).map(t => t.id), ['e', 'f']);
  assert.throws(() => P.mergeTasks([{ ...ts[0], minutes: P.MAX_LEN }, { ...ts[1], minutes: 30 }]), /more than/);
  // Late in the day: the start moves back so it still ends by midnight.
  assert.strictEqual(P.mergeTasks([{ ...ts[0], start: 22 * 60 }, ts[1]]).keep.start, 24 * 60 - 150);
});

test('a task keeps the reminders it is linked to', () => {
  const t = P.sanitizeTask({ title: 'Sheet', reminders: ['abc_1-X', 'abc_1-X', 'bad id!', 7] }, null);
  assert.deepStrictEqual(t.reminders, ['abc_1-X']);
  assert.strictEqual('reminders' in P.sanitizeTask({ reminders: [] }, t), false, 'an empty list unlinks');
  const m = P.mergeTasks([{ id: 'a', title: 'S (part 1)', minutes: 30, reminders: ['r1'] }, { id: 'b', title: 'S (part 2)', minutes: 30, reminders: ['r2', 'r1'] }]);
  assert.deepStrictEqual(m.keep.reminders, ['r1', 'r2']);
});

test('study blocks: back-to-back tasks merge, a gap splits, untimed ones are left out', () => {
  const ts = [
    { id: 'a', date: '2026-12-10', start: 600, minutes: 60 }, { id: 'b', date: '2026-12-10', start: 675, minutes: 30 },
    { id: 'c', date: '2026-12-10', start: 800, minutes: 30 }, { id: 'd', date: '2026-12-11', start: 600, minutes: 30 },
    { id: 'e', date: '2026-12-10', start: null, minutes: 30 }, { id: 'f', date: null, start: 600, minutes: 30 },
  ];
  assert.deepStrictEqual(P.studyBlocks(ts).map(b => [b.date, b.start, b.end, b.tasks.map(t => t.id).join('')]),
    [['2026-12-10', 600, 705, 'ab'], ['2026-12-10', 800, 830, 'c'], ['2026-12-11', 600, 630, 'd']]);
  assert.strictEqual(P.studyBlocks(ts, { each: true }).length, 4);
  assert.strictEqual(P.studyBlocks(ts, { from: '2026-12-11' }).length, 1);
});

test('time taken: kept on a done task, cleared when it is undone, and summed per subject', () => {
  let t = P.sanitizeTask({ title: 'Sheet', minutes: 60, done: true, actual: 75 }, null);
  assert.strictEqual(t.actual, 75);
  assert.throws(() => P.sanitizeTask({ actual: 0 }, t), /1 minute/);
  assert.strictEqual('actual' in P.sanitizeTask({ done: false }, t), false);
  const st = P.timeStats([
    { subject: 'a', minutes: 60, actual: 90, done: true }, { subject: 'a', minutes: 30, actual: 30, done: true },
    { subject: null, minutes: 60, actual: 45, done: true }, { subject: 'a', minutes: 60, done: true }, { minutes: 60, actual: 10, done: false },
  ]);
  assert.deepStrictEqual(st.all, { count: 3, planned: 150, actual: 165 });
  assert.deepStrictEqual(st.bySubject.a, { count: 2, planned: 90, actual: 120 });
});

test('subject statistics: weekly hours, study days and work left before exams', () => {
  const tasks = [
    { subject: 'a', minutes: 60, actual: 90, done: true, date: '2026-12-15' },
    { subject: 'b', minutes: 30, done: true, date: '2026-12-14' },
    { subject: 'a', minutes: 60, done: true, date: '2026-12-08' },
    { subject: 'a', minutes: 60, done: true, completed: '2026-12-17T10:00:00Z' },
    { subject: 'a', minutes: 45, done: false },
    { subject: 'b', minutes: 60, done: true, date: '2026-09-01' },
  ];
  const w = P.weeklyStudy(tasks, '2026-12-18', 2, 1);
  assert.deepStrictEqual(w.map(x => x.start), ['2026-12-07', '2026-12-14']);
  assert.deepStrictEqual(w[1], { start: '2026-12-14', total: 180, bySubject: { a: 150, b: 30 }, planned: 0, plannedBySubject: {}, intended: 150 });
  assert.strictEqual(w[0].total, 60);
  const plan = [...tasks, { subject: 'b', minutes: 30, done: false, date: '2026-12-19' }, { subject: 'a', minutes: 60, done: false, date: '2026-12-21' },
    { subject: 'a', minutes: 60, done: false, date: '2026-12-16' }];
  const wp = P.weeklyStudy(plan, '2026-12-18', 1, 1, 2);
  assert.deepStrictEqual(wp.map(x => [x.start, x.total, x.planned]), [['2026-12-14', 180, 30], ['2026-12-21', 0, 60], ['2026-12-28', 0, 0]]);
  const pa = P.weeklyStudy([
    { minutes: 60, actual: 90, done: true, date: '2026-12-15' },                  // took longer than planned
    { minutes: 45, done: false, date: '2026-12-14' },                             // missed: planned, not done
    { minutes: 30, done: true, date: null, updatedAt: '2026-12-16T10:00:00Z' },   // never planned for a day
    { minutes: 120, done: false, date: '2026-12-22' }, { minutes: 500, done: false, date: null },
  ], '2026-12-18', 1, 1, 1);
  assert.deepStrictEqual(pa.map(x => [x.intended, x.total]), [[135, 120], [120, 0]]);
  assert.deepStrictEqual(P.studyDays(tasks, '2026-12-14', '2026-12-15'), { '2026-12-14': 30, '2026-12-15': 90 });
  const subjects = [{ id: 'a', name: 'Rings', code: 'MAT2201' }, { id: 'b', name: 'OOP' }, { id: 'c', name: 'Old', archived: true }];
  const exams = [{ name: 'Rings Exam', code: 'MAT2201', date: '2027-01-20' }, { name: 'Old', date: '2027-01-02' }];
  const wl = P.workLeft(tasks, subjects, exams, '2026-12-18');
  assert.deepStrictEqual(wl.map(r => [r.subject.id, r.openMinutes, r.days]), [['a', 45, 33]]);
});

test('all-day events on consecutive days become one bar', () => {
  const days = Array.from({ length: 7 }, (_, i) => P.addDays('2026-12-20', i));
  const ev = (id, title, date, extra) => ({ id: `cal/${id}/${date}`, title, calendar: 'Uni', allDay: true, date, ...extra });
  const short = bars => bars.map(b => [b.e.title, b.from, b.to, b.lane, b.before, b.after]);
  const span = { firstDay: '2026-12-19', lastDay: '2026-12-28' };
  const events = [
    ev('eva', 'Eva over', '2026-12-20'),
    ...days.map(d => ev('recess', 'Recess', d, span)),                       // one long event, going on both sides
    ev('m1', 'Market', '2026-12-22'), ev('m2', 'Market', '2026-12-23'),      // separate events, same name
    ev('m3', 'Market', '2026-12-25'),                                        // a day's gap: a bar of its own
    { id: 'cal/x/2026-12-21', title: 'Lecture', calendar: 'Uni', date: '2026-12-21', start: 540, end: 600 },
  ];
  assert.deepStrictEqual(short(P.allDayBars(events, days)), [
    ['Recess', 0, 6, 0, true, true], ['Eva over', 0, 0, 1, false, false],
    ['Market', 2, 3, 1, false, false], ['Market', 5, 5, 1, false, false]]);
  // Same name in another calendar, or two on one day, stay apart.
  const two = [ev('a', 'Off', days[0]), ev('b', 'Off', days[1], { calendar: 'Home' }), ev('c', 'Off', days[1]), ev('d', 'Off', days[1])];
  assert.deepStrictEqual(short(P.allDayBars(two, days)).map(b => b.slice(1, 4)), [[0, 1, 0], [1, 1, 1], [1, 1, 2]]);
  // Separate events that go on past the days shown, when those days are known.
  assert.deepStrictEqual(short(P.allDayBars([ev('a', 'Off', days[6]), ev('b', 'Off', '2026-12-27')], days)), [['Off', 6, 6, 0, false, true]]);
  assert.deepStrictEqual(P.allDayBars([], days), []);
});

test('subject colours: from the name, never the same twice', () => {
  assert.strictEqual(P.pickColour('Rings', []), P.pickColour(' rings ', []), 'steady');
  const subs = [];
  for (let i = 0; i < P.SUBJECT_COLOURS; i++) subs.push({ name: 'Unit ' + i, colour: P.pickColour('Unit ' + i, subs) });
  assert.strictEqual(new Set(subs.map(s => s.colour)).size, P.SUBJECT_COLOURS);
  assert.ok(subs.slice(0, 12).every(s => s.colour < 12), 'all 12 hues before a second tone');
  subs[7].archived = true;
  assert.strictEqual(P.pickColour('One more', subs), subs[7].colour, 'then an archived one');
});

test('recolouring older subjects keeps hand picks and ends the repeats', () => {
  const old = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'].map((name, i) => ({ id: name, name, colour: i % 6 }));
  old[1].colour = 4; old[8].colour = 4;   // both picked by hand
  const r = P.recolourSubjects(old);
  assert.deepStrictEqual(r.map(s => s.id), old.map(s => s.id), 'same order');
  assert.strictEqual(r[1].colour, 4);
  assert.strictEqual(new Set(r.map(s => s.colour)).size, 9);
});
