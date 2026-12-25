// Pure planning logic, shared by the page (as a <script>) and the server and
// tests (as a module). No DOM, no I/O.
//
// A task is a task, not a calendar event: it has a day you plan to do it
// (`date`), optionally a start time on that day (`start`, minutes after
// midnight) and a length (`minutes`), and separately a due date (`due`).
// Google Tasks only keeps the date, so `start` and `minutes` live here.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Planner = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SNAP = 15;                         // minutes: drag and resize snap to this
  const DAY_START = 8 * 60;                // the day for suggestions: 8:00 ...
  const DAY_END = 22 * 60;                 // ... to 22:00
  const MIN_LEN = 15;
  const MAX_LEN = 12 * 60;
  // Subject colours (.s0 to .s23 in index.html): 12 hues, the design system's six
  // first, then the same 12 in a second tone for when the hues run out.
  const SUBJECT_HUES = 12;
  const SUBJECT_COLOURS = 24;

  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  function validDate(s) {
    if (typeof s !== 'string' || !ISO.test(s)) return false;
    const d = new Date(s + 'T00:00:00Z');
    return !isNaN(d) && d.toISOString().slice(0, 10) === s;
  }

  // Dates are plain 'YYYY-MM-DD' strings in the person's own time zone, so
  // arithmetic on them is done in UTC, where a day is always 24 hours.
  function addDays(s, n) {
    const d = new Date(s + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function dayOfWeek(s) { return new Date(s + 'T00:00:00Z').getUTCDay(); }
  function weekStart(s, startsOn) { return addDays(s, -((dayOfWeek(s) - (startsOn || 0) + 7) % 7)); }
  function daysBetween(a, b) { return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000); }

  // A steady number from a text (FNV-1a, 32 bits).
  function hashText(s) {
    let h = 0x811c9dc5;
    for (const c of String(s)) h = Math.imul(h ^ c.codePointAt(0), 0x01000193) >>> 0;
    return h;
  }
  // The colour for a subject called `name`: its hash says where to start, and a
  // colour another subject has is skipped, so no two are the same. When all are
  // taken, an archived subject's colour is used again before an active one's.
  function pickColour(name, others) {
    const h = hashText(String(name).trim().toLowerCase());
    const free = list => {
      const used = new Set(list.map(s => s.colour));
      for (let base = 0; base < SUBJECT_COLOURS; base += SUBJECT_HUES) {
        for (let i = 0; i < SUBJECT_HUES; i++) {
          const c = base + (h + i * 5) % SUBJECT_HUES;   // 5 shares no factor with 12: every hue is tried
          if (!used.has(c)) return c;
        }
      }
      return null;
    };
    return free(others) ?? free(others.filter(s => !s.archived)) ?? h % SUBJECT_COLOURS;
  }
  // Once, for subjects from before v0.17.0, when the colours went round in sixes.
  // A colour that isn't the one its place in the list gave was picked by hand: it
  // stays (the first one to have it, if two do). The rest get theirs from the hash.
  function recolourSubjects(subjects) {
    const kept = [];
    subjects.forEach((s, i) => {
      if (Number.isInteger(s.colour) && s.colour !== i % 6 && !kept.some(k => k.colour === s.colour)) kept.push(s);
    });
    const done = new Map(kept.map(s => [s, s]));
    const order = [...subjects].sort((a, b) => !!a.archived - !!b.archived);   // active ones choose first
    for (const s of order) if (!done.has(s)) done.set(s, { ...s, colour: pickColour(s.name, [...done.values()]) });
    return subjects.map(s => done.get(s));
  }

  function snap(min) { return Math.round(min / SNAP) * SNAP; }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  function fmtTime(min) {
    const h = Math.floor(min / 60), m = min % 60;
    return h + ':' + String(m).padStart(2, '0');
  }
  function fmtLength(min) {
    if (min < 60) return min + ' min';
    const h = Math.floor(min / 60), m = min % 60;
    return h + ' h' + (m ? ' ' + m + ' min' : '');
  }

  // Clean a task coming from the page. `prev` is the stored task for an
  // update (fields not in `input` keep their value), or null for a new one.
  // Throws an Error with a message fit for the person on bad input.
  function sanitizeTask(input, prev) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('A task must be an object');
    const t = prev ? { ...prev } : { title: '', notes: '', subject: null, due: null, date: null, start: null,
                                     minutes: 60, done: false };
    const has = k => Object.prototype.hasOwnProperty.call(input, k);
    if (has('title')) {
      if (typeof input.title !== 'string') throw new Error('The title must be text');
      t.title = input.title.trim().slice(0, 300);
    }
    if (!t.title) throw new Error('A task needs a title');
    if (has('notes')) t.notes = typeof input.notes === 'string' ? input.notes.slice(0, 8000) : '';
    if (has('subject')) t.subject = typeof input.subject === 'string' && input.subject ? input.subject : null;
    for (const k of ['due', 'date']) {
      if (!has(k)) continue;
      if (input[k] === null || input[k] === '') t[k] = null;
      else if (validDate(input[k])) t[k] = input[k];
      else throw new Error(`${k === 'due' ? 'The due date' : 'The planned day'} is not a date`);
    }
    if (has('start')) {
      if (input.start === null || input.start === '') t.start = null;
      else if (Number.isInteger(input.start) && input.start >= 0 && input.start < 24 * 60) t.start = input.start;
      else throw new Error('The start time is not a time of day');
    }
    if (has('minutes')) {
      if (!Number.isInteger(input.minutes) || input.minutes < MIN_LEN || input.minutes > MAX_LEN) {
        throw new Error(`The length must be between ${MIN_LEN} minutes and ${MAX_LEN / 60} hours`);
      }
      t.minutes = input.minutes;
    }
    if (t.date === null) t.start = null;        // no day, no time
    if (t.start !== null && t.start + t.minutes > 24 * 60) t.minutes = 24 * 60 - t.start;
    if (has('done')) { t.done = input.done === true; if (!t.done) delete t.actual; }
    // How long it really took, in minutes, given when it was ticked off (for the statistics).
    if (has('actual')) {
      if (input.actual === null || input.actual === '') delete t.actual;
      else if (Number.isInteger(input.actual) && input.actual >= 1 && input.actual <= 1440) t.actual = input.actual;
      else throw new Error('The time taken must be 1 minute to 24 hours');
    }
    if (has('sample')) t.sample = input.sample === true;
    // Past papers: your own yes/no, year, which exam.
    if (has('paper')) { if (input.paper === true || input.paper === false) t.paper = input.paper; else delete t.paper; }
    if (has('year')) {
      if (input.year === null || input.year === '') delete t.year;
      else if (Number.isInteger(input.year) && input.year >= 1950 && input.year <= 2100) t.year = input.year;
      else throw new Error('The year is not a year');
    }
    // Reminders it is linked to: ids of items on the Google reminders list.
    if (has('reminders')) {
      const ids = Array.isArray(input.reminders)
        ? [...new Set(input.reminders.filter(x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(x)))].slice(0, 10) : [];
      if (ids.length) t.reminders = ids; else delete t.reminders;
    }
    if (has('exam')) {
      if (typeof input.exam === 'string' && input.exam.trim()) t.exam = input.exam.trim().slice(0, 200); else delete t.exam;
    }
    return t;
  }

  // Split a task in two: the first part keeps `firstMinutes`, the rest becomes
  // a new unscheduled task "<title> (part N)" with the same subject and due date.
  function splitTask(task, firstMinutes) {
    const first = clamp(snap(firstMinutes || Math.round(task.minutes / 2)), MIN_LEN, task.minutes - MIN_LEN);
    if (task.minutes < 2 * MIN_LEN) throw new Error('This task is too short to split');
    const m = /^(.*) \(part (\d+)\)$/.exec(task.title);
    const base = m ? m[1] : task.title;
    const n = m ? Number(m[2]) + 1 : 2;
    return [
      { ...task, title: m ? task.title : base + ' (part 1)', minutes: first },
      { title: `${base} (part ${n})`, notes: task.notes || '', subject: task.subject, due: task.due,
        date: null, start: null, minutes: task.minutes - first, done: false, sample: task.sample === true || undefined },
    ];
  }

  // The fields a copy of a task starts with: what it is, not when or whether
  // it was done. The copy waits in "to slot in" and is a new Google task.
  function cloneTask(task) {
    const c = { title: task.title, notes: task.notes || '', subject: task.subject || null, due: task.due || null,
                date: null, start: null, minutes: task.minutes, done: false };
    if (task.paper === true || task.paper === false) c.paper = task.paper;
    if (Number.isInteger(task.year)) c.year = task.year;
    if (task.exam) c.exam = task.exam;
    return c;
  }

  // The parts a task was split into: the "<base> (part N)" tasks with the same
  // subject, done or not. Includes `task` itself, part 1 first.
  const PART = /^(.*) \(part (\d+)\)$/;
  function baseTitle(title) { const m = PART.exec(title || ''); return m ? m[1] : title; }
  function partNo(title) { const m = PART.exec(title || ''); return m ? Number(m[2]) : 0; }
  // The unnumbered "<base>" task counts as part 1 only when there is no
  // "(part 1)", e.g. a part 1 renamed back by hand.
  function partsOf(task, tasks) {
    const base = baseTitle(task.title);
    const same = t => (t.subject || null) === (task.subject || null);
    const parts = (tasks || []).filter(t => t.id === task.id || (PART.test(t.title) && baseTitle(t.title) === base && same(t)));
    if (!parts.some(t => partNo(t.title) === 1)) {
      const first = (tasks || []).find(t => t.title === base && same(t) && !parts.includes(t));
      if (first) parts.push(first);
    }
    return parts.sort((a, b) => partNo(a.title) - partNo(b.title));
  }
  // Merge `tasks` (two or more, in order) into the first: lengths added up,
  // the base title, the earliest due date, the first one's day and time (or
  // the first planned part's), notes kept, done only if all were.
  function mergeTasks(tasks) {
    if (!tasks || tasks.length < 2) throw new Error('Pick two or more tasks to merge');
    const [keep, ...rest] = tasks;
    const minutes = tasks.reduce((s, t) => s + t.minutes, 0);
    if (minutes > MAX_LEN) throw new Error(`Together they are ${fmtLength(minutes)}, more than the ${MAX_LEN / 60} hours a task can be`);
    const bases = new Set(tasks.map(t => baseTitle(t.title)));
    const planned = tasks.find(t => t.date);
    const notes = [];
    for (const t of tasks) if (t.notes && t.notes.trim() && !notes.includes(t.notes.trim())) notes.push(t.notes.trim());
    const dues = tasks.map(t => t.due).filter(Boolean).sort();
    const merged = {
      ...keep, title: bases.size === 1 ? baseTitle(keep.title) : keep.title, minutes,
      notes: notes.join('\n\n').slice(0, 8000), due: dues[0] || null,
      date: keep.date || (planned ? planned.date : null),
      start: keep.date ? keep.start : planned ? planned.start : null,
      done: tasks.every(t => t.done),
    };
    const rems = [...new Set(tasks.flatMap(t => t.reminders || []))];
    if (rems.length) merged.reminders = rems.slice(0, 10); else delete merged.reminders;
    if (merged.start !== null && merged.start + minutes > 24 * 60) merged.start = Math.max(0, 24 * 60 - minutes);
    return { keep: merged, drop: rest.map(t => t.id) };
  }

  // Planned against actual time, for done tasks whose time taken was given:
  // { count, planned, actual } in all and per subject id ('' for none).
  function timeStats(tasks, opts) {
    const o = opts || {};
    const add = (m, k, t) => { const x = m[k] || (m[k] = { count: 0, planned: 0, actual: 0 }); x.count++; x.planned += t.minutes; x.actual += t.actual; };
    const all = { count: 0, planned: 0, actual: 0 }, bySubject = {};
    for (const t of tasks || []) {
      if (!t.done || !Number.isInteger(t.actual) || !(t.minutes > 0)) continue;
      if (o.since && (t.doneAt || t.updatedAt || '').slice(0, 10) < o.since) continue;
      all.count++; all.planned += t.minutes; all.actual += t.actual;
      add(bySubject, t.subject || '', t);
    }
    return { all, bySubject };
  }

  // Statistics on the Subjects page. A ticked-off task counts on its planned
  // day (else the day it was completed) for the time it took (else its plan).
  function studyLog(tasks) {
    const out = [];
    for (const t of tasks || []) {
      if (!t.done) continue;
      const date = validDate(t.date) ? t.date : String(t.completed || t.updatedAt || '').slice(0, 10);
      const minutes = Number.isInteger(t.actual) ? t.actual : t.minutes;
      if (!validDate(date) || !(minutes > 0)) continue;
      out.push({ date, subject: t.subject || '', minutes });
    }
    return out;
  }
  // The last `weeks` weeks up to the one holding `today`, then `ahead` more,
  // oldest first: [{ start, total, bySubject, planned, plannedBySubject, intended }].
  // total = studied (ticked off); planned = open tasks planned from today on.
  // intended = every task of the week at its planned length, ticked off or not, missed ones too.
  function weeklyStudy(tasks, today, weeks, startsOn, ahead) {
    const n = (weeks || 10) + (ahead || 0), first = addDays(weekStart(today, startsOn), -7 * ((weeks || 10) - 1));
    const out = Array.from({ length: n }, (_, i) => ({ start: addDays(first, 7 * i), total: 0, bySubject: {}, planned: 0, plannedBySubject: {}, intended: 0 }));
    const weekOf = date => out[Math.floor(daysBetween(first, date) / 7)];
    const put = (date, subject, minutes, plan) => {
      const i = Math.floor(daysBetween(first, date) / 7);
      if (i < 0 || i >= n) return;
      const w = out[i], by = plan ? w.plannedBySubject : w.bySubject;
      if (plan) w.planned += minutes; else w.total += minutes;
      by[subject] = (by[subject] || 0) + minutes;
    };
    for (const e of studyLog(tasks)) put(e.date, e.subject, e.minutes, false);
    for (const t of tasks || []) {
      if (!t.done && validDate(t.date) && t.date >= today && t.minutes > 0) put(t.date, t.subject || '', t.minutes, true);
      // One ticked off without a planned day counts in the week it was done, as in `total`.
      const day = validDate(t.date) ? t.date : t.done ? String(t.completed || t.updatedAt || '').slice(0, 10) : null;
      const w = t.minutes > 0 && validDate(day) ? weekOf(day) : null;
      if (w) w.intended += t.minutes;
    }
    return out;
  }
  // Minutes studied per day from `from` to `to`: { 'YYYY-MM-DD': minutes }.
  function studyDays(tasks, from, to) {
    const out = {};
    for (const e of studyLog(tasks)) if (e.date >= from && e.date <= to) out[e.date] = (out[e.date] || 0) + e.minutes;
    return out;
  }
  // Open work per subject next to its next exam, soonest exam first; subjects
  // with open tasks and no exam come last. Archived subjects are left out.
  function workLeft(tasks, subjects, exams, today) {
    const rows = [];
    const up = (exams || []).filter(e => e.date >= today).sort((a, b) => a.date.localeCompare(b.date));
    for (const s of (subjects || []).filter(x => !x.archived)) {
      const open = (tasks || []).filter(t => !t.done && t.subject === s.id);
      const exam = up.find(e => examSubject(e, [s])) || null;
      if (!open.length && !exam) continue;
      rows.push({ subject: s, exam, openCount: open.length, openMinutes: open.reduce((m, t) => m + (t.minutes || 0), 0),
                  days: exam ? daysBetween(today, exam.date) : null });
    }
    return rows.sort((a, b) => (a.exam ? 0 : 1) - (b.exam ? 0 : 1) || (a.exam && a.exam.date.localeCompare(b.exam.date))
      || a.subject.name.localeCompare(b.subject.name));
  }

  // "Study Time" blocks for Google Calendar: every task with a day and a time,
  // from `from` to `to`. Merged: tasks on the same day that touch, overlap or
  // are at most `gap` minutes apart make one block. Each block lists its tasks.
  function studyBlocks(tasks, opts) {
    const o = opts || {};
    const gap = Number.isInteger(o.gap) ? o.gap : 15;
    const timed = (tasks || []).filter(t => t.date && Number.isInteger(t.start) && t.minutes > 0
      && (!o.from || t.date >= o.from) && (!o.to || t.date <= o.to))
      .map(t => ({ date: t.date, start: t.start, end: Math.min(24 * 60, t.start + t.minutes), tasks: [t] }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.start - b.start || a.end - b.end);
    if (o.each) return timed;
    const out = [];
    for (const b of timed) {
      const last = out[out.length - 1];
      if (last && last.date === b.date && b.start <= last.end + gap) {
        last.end = Math.max(last.end, b.end); last.tasks.push(b.tasks[0]);
      } else out.push({ ...b, tasks: [...b.tasks] });
    }
    return out;
  }

  // The busy intervals of one day, [start, end) in minutes, merged and sorted:
  // calendar events (timed ones not marked free) and timed tasks, except `skipId`.
  // `buffer` minutes before and after each event count as busy too: getting
  // there and back (tasks get none, they are done where you already are).
  function busyOn(date, events, tasks, skipId, buffer) {
    const iv = [];
    const pad = Number.isInteger(buffer) && buffer > 0 ? buffer : 0;
    for (const e of events || []) {
      if (e.date === date && !e.free && Number.isInteger(e.start) && Number.isInteger(e.end)) {
        iv.push([Math.max(0, e.start - pad), Math.min(24 * 60, e.end + pad)]);
      }
    }
    for (const t of tasks || []) {
      // Done tasks too: the time was spent on them, so it is not free.
      if (t.id !== skipId && t.date === date && t.start !== null && t.start !== undefined) {
        iv.push([t.start, t.start + t.minutes]);
      }
    }
    iv.sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const [a, b] of iv) {
      if (out.length && a <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
      else out.push([a, b]);
    }
    return out;
  }

  // Free gaps of one day between `from` and `to` (default 8:00 to 22:00),
  // keeping `buffer` minutes clear around each event.
  function freeOn(date, events, tasks, opts) {
    const o = opts || {};
    const from = o.from !== undefined ? o.from : DAY_START, to = o.to !== undefined ? o.to : DAY_END;
    const gaps = [];
    let t = from;
    for (const [a, b] of busyOn(date, events, tasks, o.skipId, o.buffer)) {
      if (b <= t) continue;
      if (a >= to) break;
      if (a > t) gaps.push([t, Math.min(a, to)]);
      t = Math.max(t, b);
    }
    if (t < to) gaps.push([t, to]);
    return gaps.filter(([a, b]) => b - a >= (o.minLength || SNAP));
  }

  // Where `task` could go: for each day from `from` to its due date (or the
  // `days` after `from` when it has none), the free gaps long enough for it
  // (the first `perDay` of them, 1 by default), snapped to the quarter hour.
  // Today starts at `nowMin`. At most `limit`. With `pastDue`, days after the
  // due date are looked at too and their slots marked `late`.
  function suggestSlots(task, events, tasks, opts) {
    const o = opts || {};
    const from = o.from, limit = o.limit || 5, perDay = o.perDay || 1;
    let last = addDays(from, (o.days || 7) - 1);
    if (task.due && task.due < last && !o.pastDue) last = task.due;
    const out = [];
    for (let d = from; d <= last && out.length < limit; d = addDays(d, 1)) {
      const earliest = d === o.today && Number.isInteger(o.nowMin)
        ? Math.ceil(o.nowMin / SNAP) * SNAP : DAY_START;
      let n = 0;
      for (const [a, b] of freeOn(d, events, tasks, { skipId: task.id, from: Math.max(DAY_START, earliest), buffer: o.buffer })) {
        const start = Math.ceil(a / SNAP) * SNAP;
        if (b - start < task.minutes) continue;
        out.push({ date: d, start, minutes: task.minutes, ...(task.due && d > task.due ? { late: true } : {}) });
        if (++n >= perDay || out.length >= limit) break;
      }
    }
    return out;
  }

  // All-day events on `days` (consecutive dates) as bars, like Google Calendar:
  // a run of days with the same event, or with separate events of the same name
  // in the same calendar, is one bar. Gives [{ e, from, to, lane, before, after }]:
  // `from`/`to` index `days`; bars sharing a `lane` never overlap; `before` and
  // `after` say that it goes on outside `days`.
  function allDayBars(events, days) {
    const evId = e => String(e.id || '').replace(/\/[^/]*$/, '');
    const key = e => JSON.stringify([e.title, e.calendar, !!e.free, e.colour || null]);
    const all = events.filter(e => e.allDay);
    const bars = [];
    days.forEach((d, i) => {
      const open = bars.filter(b => b.to === i - 1);
      const rest = [];
      const extend = (b, e) => { b.to = i; b.last = e; open.splice(open.indexOf(b), 1); };
      for (const e of all.filter(e => e.date === d)) {
        const b = open.find(b => evId(b.last) === evId(e) && key(b.e) === key(e));
        if (b) extend(b, e); else rest.push(e);
      }
      for (const e of rest) {
        const b = open.find(b => key(b.e) === key(e));
        if (b) extend(b, e); else bars.push({ e, last: e, from: i, to: i });
      }
    });
    const on = (d, e) => all.some(x => x.date === d && key(x) === key(e));
    bars.sort((a, b) => a.from - b.from || b.to - a.to);
    const ends = [];                                      // the last day taken in each lane
    return bars.map(({ e, last, from, to }) => {
      let lane = ends.findIndex(x => x < from);
      if (lane < 0) lane = ends.length;
      ends[lane] = to;
      const d0 = days[0], d1 = days[days.length - 1];
      return { e, from, to, lane,
        before: from === 0 && (!!(e.firstDay && e.firstDay < d0) || on(addDays(d0, -1), e)),
        after: to === days.length - 1 && (!!(last.lastDay && last.lastDay > d1) || on(addDays(d1, 1), e)) };
    });
  }

  // Sample calendar events for the week starting `ws`, shown until Google
  // Calendar is connected, so the Week page can be tried out.
  function sampleEvents(ws) {
    const E = (day, h0, h1, title, calendar) => ({
      id: `sample-${day}-${h0}`, date: addDays(ws, day), start: Math.round(h0 * 60), end: Math.round(h1 * 60),
      title, calendar,
    });
    return [
      E(0, 9, 11, 'Calculus lecture', 'Uni'), E(0, 13, 15, 'Physics lecture', 'Uni'), E(0, 18, 21, 'Shift at café', 'Work'),
      E(1, 8, 9, 'Gym', 'Personal'), E(1, 13, 14, 'Data structures lecture', 'Uni'), E(1, 14, 16, 'Tutorial', 'Uni'),
      E(1, 19, 20.5, 'Dinner with Sam', 'Personal'),
      E(2, 11, 13, 'Calculus lecture', 'Uni'), E(2, 16, 17, 'Physics lab', 'Uni'), E(2, 18, 21, 'Shift at café', 'Work'),
      E(3, 9, 10, 'Calculus lecture', 'Uni'), E(3, 12, 13, 'Office hours', 'Uni'), E(3, 15, 17, 'Data structures lab', 'Uni'),
      E(4, 8, 9, 'Gym', 'Personal'), E(4, 11, 13, 'Physics lecture', 'Uni'), E(4, 17, 23, 'Shift at café', 'Work'),
      E(5, 12, 16, 'Shift at café', 'Work'), E(5, 20, 23, 'Party', 'Personal'),
      E(6, 11, 13, 'Family lunch', 'Personal'),
    ];
  }

  // Sample subjects and tasks, relative to `today`, for trying the app out.
  function sampleData(today) {
    const subjects = [
      { id: 'sample-calc', name: 'Calculus', colour: 0, sample: true, code: 'MAT1801' },
      { id: 'sample-ds', name: 'Data structures', colour: 1, sample: true },
      { id: 'sample-phys', name: 'Physics', colour: 2, sample: true, code: 'PHY1101' },
      { id: 'sample-writing', name: 'Academic writing', colour: 3, sample: true },
    ];
    const T = (title, subject, due, date, start, minutes) => ({
      title, notes: '', subject, due: due === null ? null : addDays(today, due),
      date: date === null ? null : addDays(today, date), start, minutes, done: false, sample: true,
    });
    const tasks = [
      T('Problem sheet 4', 'sample-calc', 3, 0, 10 * 60, 120),
      T('Lab 3: hash tables', 'sample-ds', 1, 1, 9 * 60, 120),
      T('Pendulum lab report', 'sample-phys', 6, 1, 14 * 60, 120),
      T('Essay outline', 'sample-writing', 2, 2, 10 * 60 + 30, 60),
      T('Read chapter 5', 'sample-phys', 3, 3, 9 * 60 + 30, 60),
      T('Problem sheet 4 (part 2)', 'sample-calc', 3, null, null, 90),
      T('Pendulum lab report (part 2)', 'sample-phys', 6, null, null, 180),
      T('Revise lecture 7 notes', 'sample-calc', null, null, null, 60),
      // Past papers, linked to the sample exams by subject.
      { ...T('Calculus past paper 2022', 'sample-calc', null, -2, 9 * 60, 120), done: true },
      T('Calculus past paper 2023', 'sample-calc', null, null, null, 120),
      T('Calculus past paper 2024', 'sample-calc', null, null, null, 120),
      T('Physics past paper 2024', 'sample-phys', null, null, null, 120),
    ];
    return { subjects, tasks };
  }

  // ---------------------------------------------------------------------------
  // Exams and past papers
  // ---------------------------------------------------------------------------
  // An exam is a calendar event whose title ends in "exam" ("Rings Exam") or
  // starts with "Exam:". Its name is the title without that word.
  const EXAM_END = /[\s:–-]*\b(exam|examination)\s*$/i, EXAM_START = /^\s*(exam|examination)\s*[:–-]\s*/i;
  function isExamTitle(title) { return EXAM_END.test(title || '') || EXAM_START.test(title || ''); }
  function examName(title) { return String(title || '').replace(EXAM_END, '').replace(EXAM_START, '').trim(); }
  // A university module code such as MAT2113 or CPS 1002, upper case without the space.
  function moduleCode(text) {
    const m = /\b([A-Za-z]{3})\s?(\d{4})\b/.exec(text || '');
    return m && /[A-Z]{3}/.test(m[1]) ? (m[1] + m[2]).toUpperCase() : null;
  }
  const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // "past paper", "exam paper", "PP", or "paper" with a year ("Rings paper 2023") in a title.
  function looksLikePaper(title) {
    const x = title || '';
    return /\b(past|exam)\s*papers?\b|\bpp\b/i.test(x) || (/\bpapers?\b/i.test(x) && yearIn(x) !== null);
  }
  function yearIn(title) { const m = /\b(19[5-9]\d|20\d\d)\b/.exec(title || ''); return m ? Number(m[1]) : null; }
  // Is this task a past paper? Your own yes/no on the task wins over the title.
  function isPaper(t) { return t.paper === true || (t.paper !== false && looksLikePaper(t.title)); }
  function paperYear(t) { return Number.isInteger(t.year) ? t.year : yearIn(t.title); }

  // The subject an exam belongs to: the one with its module code, else the
  // one whose name is the exam's name.
  function examSubject(exam, subjects) {
    const subs = subjects || [];
    return (exam.code && subs.find(s => s.code && s.code === exam.code))
      || subs.find(s => norm(s.name) === norm(exam.name)) || null;
  }
  // The exam a past paper is for, from `exams` (soonest first, today on):
  // the one named on the task, else the next one of its subject, else the
  // next one whose code or name is in its title.
  function examFor(t, exams, subjects) {
    if (!isPaper(t)) return null;
    const list = exams || [];
    if (t.exam) return list.find(e => norm(e.name) === norm(t.exam)) || null;
    if (t.subject) {
      const e = list.find(x => { const s = examSubject(x, subjects); return s && s.id === t.subject; });
      if (e) return e;
    }
    const title = norm(t.title), code = moduleCode(t.title);
    return list.find(e => code && e.code === code)
      || list.find(e => e.name && (' ' + title + ' ').includes(' ' + norm(e.name) + ' ')) || null;
  }
  // Sample exams for trying the app out: in 3 and 5 weeks.
  function sampleExams(today) {
    return [
      { id: 'sample-exam-calc', title: 'Calculus Exam', date: addDays(today, 23), start: 8 * 60 + 30, end: 10 * 60 + 35,
        calendar: 'Uni', location: 'Main hall', code: 'MAT1801' },
      { id: 'sample-exam-phys', title: 'Physics Exam', date: addDays(today, 34), start: 10 * 60, end: 12 * 60 + 5,
        calendar: 'Uni', location: 'Auditorium', code: 'PHY1101' },
    ].map(e => ({ ...e, name: examName(e.title), exam: true }));
  }

  // ---------------------------------------------------------------------------
  // Auto-plan: a suggestion for the tasks with no day yet, within limits, so
  // it never fills a whole day. Nothing is saved: the page shows it, you accept.
  // ---------------------------------------------------------------------------
  // opts: today, nowMin, days (how far ahead), cap (study minutes a day at
  // most, counting what is already planned), paperCap (past papers a day),
  // from / to (study hours, minutes after midnight), brk (minutes between
  // sessions), buffer (kept clear around events), exams, subjects.
  // Returns { plan: [{ id, date, start, minutes }], late: [{ id, due }], unplaced: [id] }.
  function autoPlan(tasks, events, opts) {
    const o = opts || {};
    const today = o.today, last = addDays(today, Math.max(1, o.days || 14) - 1);
    const cap = o.cap || 180, paperCap = o.paperCap === undefined ? 1 : o.paperCap, brk = o.brk || 0;
    const from = o.from === undefined ? 9 * 60 : o.from, to = o.to === undefined ? 20 * 60 : o.to;
    const exams = o.exams || [], subjects = o.subjects || [];
    // What to plan: open tasks with no day. A past paper with no deadline of
    // its own is due the day before its exam.
    const items = (tasks || []).filter(t => !t.done && !t.date).map(t => {
      const ex = !t.due ? examFor(t, exams, subjects) : null;
      return { t, paper: isPaper(t), ex, due: t.due || (ex ? addDays(ex.date, -1) : null), earliest: today };
    });
    // An exam's papers are spread over the days before it, oldest year first,
    // instead of all landing in the first free days.
    const byExam = {};
    for (const it of items) if (it.paper && it.ex) (byExam[it.ex.id] = byExam[it.ex.id] || []).push(it);
    for (const list of Object.values(byExam)) {
      list.sort((a, b) => (paperYear(a.t) || 0) - (paperYear(b.t) || 0));
      const span = Math.max(1, daysBetween(today, list[0].due) + 1);
      list.forEach((it, i) => { it.earliest = addDays(today, Math.floor(i * span / list.length)); });
    }
    // Most urgent first; no deadline last; longer first among equals.
    items.sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999') || a.earliest.localeCompare(b.earliest)
      || b.t.minutes - a.t.minutes);
    // What each day already holds (done sessions too: that time was spent).
    const load = {}, papers = {};
    const busy = [];
    const pad = (date, start, minutes) => ({ id: '\0busy', date, start: start - brk, minutes: minutes + 2 * brk });
    for (const t of tasks || []) {
      if (!t.date || t.start === null || t.start === undefined) continue;
      load[t.date] = (load[t.date] || 0) + t.minutes;
      if (isPaper(t)) papers[t.date] = (papers[t.date] || 0) + 1;
      busy.push(pad(t.date, t.start, t.minutes));
    }
    const res = { plan: [], late: [], unplaced: [] };
    const tryDay = (it, d) => {
      const m = it.t.minutes, used = load[d] || 0;
      if (used + m > cap && used > 0) return null;          // over the day's cap (a long one may have an empty day)
      if (it.paper && (papers[d] || 0) >= paperCap) return null;
      const dayFrom = d === today && Number.isInteger(o.nowMin) ? Math.max(from, Math.ceil(o.nowMin / SNAP) * SNAP) : from;
      if (dayFrom >= to) return null;
      for (const [a, b] of freeOn(d, events, busy, { from: dayFrom, to, buffer: o.buffer })) {
        const start = Math.ceil(a / SNAP) * SNAP;
        if (b - start >= m) return start;
      }
      return null;
    };
    for (const it of items) {
      let first = it.earliest < today ? today : it.earliest;
      if (it.due && first > it.due) first = it.due < today ? today : it.due;
      let at = null, day = null;
      // Before its deadline if it can be, else as soon as it fits after.
      for (let d = first; d <= last && at === null; d = addDays(d, 1)) { const s = tryDay(it, d); if (s !== null) { at = s; day = d; } }
      if (at === null) { res.unplaced.push(it.t.id); continue; }
      load[day] = (load[day] || 0) + it.t.minutes;
      if (it.paper) papers[day] = (papers[day] || 0) + 1;
      busy.push(pad(day, at, it.t.minutes));
      res.plan.push({ id: it.t.id, date: day, start: at, minutes: it.t.minutes });
      if (it.due && day > it.due) res.late.push({ id: it.t.id, due: it.due });
    }
    return res;
  }

  return { autoPlan, studyBlocks, timeStats, studyLog, weeklyStudy, studyDays, workLeft, baseTitle, partsOf, mergeTasks, isExamTitle, examName, moduleCode, looksLikePaper, yearIn, isPaper, paperYear, examSubject, examFor,
           sampleExams,
           SNAP, DAY_START, DAY_END, MIN_LEN, MAX_LEN, SUBJECT_COLOURS, pickColour, recolourSubjects,
           validDate, addDays, dayOfWeek, weekStart, daysBetween, snap, clamp, fmtTime, fmtLength,
           sanitizeTask, splitTask, cloneTask, busyOn, freeOn, suggestSlots, allDayBars, sampleEvents, sampleData };
});
