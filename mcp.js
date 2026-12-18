'use strict';

// The Studytools MCP server: POST /mcp (Streamable HTTP, JSON replies), so
// Claude can read and change the plan when added as a custom connector.
//
// Every change goes through the same store and checks as the page, so Google
// Tasks and the Study Time events follow by themselves. Calendar events are
// read only. Sign-in: mcp-auth.js. Both protocol eras are served: the
// `initialize` handshake (2025-11-25 and before) and per-request _meta (2026-07-28).

const Auth = require('./mcp-auth.js');

const VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];
const LEGACY_DEFAULT = '2025-11-25';
const MAX_BODY = 1e6;

let D = null;   // deps from server.js

function init(deps) { D = deps; }

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
class ToolError extends Error {}
const fail = msg => { throw new ToolError(msg); };

const hhmm = m => (Number.isInteger(m) ? `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}` : null);
function minutesOf(v, what) {
  if (v === null || v === '') return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v).trim());
  if (!m || +m[1] > 23 || +m[2] > 59) fail(`${what} must be a time like 14:30`);
  return +m[1] * 60 + +m[2];
}
function dateOf(v, what) {
  if (v === null || v === '') return null;
  if (!D.Planner.validDate(v)) fail(`${what} must be a date like 2026-12-09`);
  return v;
}
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const weekday = d => WEEKDAYS[D.Planner.dayOfWeek(d)];

// The person's time zone: the primary Google calendar's, else the one a phone
// with notifications on reported, else the server's.
async function zone() {
  const g = D.Google.status();
  if (g.connected && !g.needsReconnect && g.calendarAccess) {
    try { return D.Google.zoneOf(await D.Google.calendars(D.loadData().settings.calendarChoice)); } catch { /* below */ }
  }
  try { const tz = [...D.WebPush.load().devices].reverse().map(x => x.tz).find(Boolean); if (tz) return tz; } catch { /* below */ }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

async function clock() {
  const tz = await zone();
  const { date, min } = D.Google.localParts(Date.now(), tz);
  return { tz, today: date, nowMin: min };
}

function calendarOn() {
  const g = D.Google.status();
  return g.connected && !g.needsReconnect && g.calendarAccess;
}

// Calendar events from `from` for `days` days; [] (and connected: false) without Google.
async function events(from, days) {
  if (!calendarOn()) return { connected: false, events: [] };
  const r = await D.Google.events(from, days, D.loadData().settings.calendarChoice);
  return { connected: true, events: r.events };
}

async function upcomingExams(today, days) {
  return (await events(today, days || 240)).events.filter(e => e.exam);
}

function subjectName(d, id) { const s = d.subjects.find(x => x.id === id); return s ? s.name : null; }

// A subject from what Claude says: its id, name or module code, any case.
function subjectId(d, v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim().toLowerCase();
  const hit = d.subjects.find(x => x.id === v) || d.subjects.find(x => x.name.toLowerCase() === s)
    || d.subjects.find(x => (x.code || '').toLowerCase() === s.replace(/\s/g, ''));
  if (hit) return hit.id;
  const part = d.subjects.filter(x => x.name.toLowerCase().includes(s));
  if (part.length === 1) return part[0].id;
  fail(`No subject "${v}". The subjects are: ${d.subjects.map(x => x.name).join(', ') || 'none yet (create_subject adds one)'}`);
}

function taskOut(t, d) {
  const o = { id: t.id, title: t.title, subject: subjectName(d, t.subject), date: t.date || null,
              start: hhmm(t.start), end: Number.isInteger(t.start) ? hhmm(Math.min(1440, t.start + t.minutes)) : null,
              minutes: t.minutes, due: t.due || null, done: !!t.done };
  if (t.notes) o.notes = t.notes.length > 600 ? t.notes.slice(0, 600) + '…' : t.notes;
  if (D.Planner.isPaper(t)) { o.past_paper = true; const y = D.Planner.paperYear(t); if (y) o.year = y; }
  if (t.exam) o.exam = t.exam;
  if (t.sample) o.sample = true;
  o.in_google_tasks = !!t.gid;
  return o;
}

function entryOut(e, d) {
  const v = d.volumes.find(x => x.id === e.volume);
  const t = e.task ? d.tasks.find(x => x.id === e.task) : null;
  const o = { id: e.id, volume: v ? v.name : null, pages: D.Notebooks.fmtPages(e.pages), title: e.title };
  if (e.unit) o.unit = e.unit;
  const s = D.Notebooks.subjectFor(e, d.subjects); if (s) o.subject = s.name;
  if (e.body) o.notes = e.body.length > 400 ? e.body.slice(0, 400) + '…' : e.body;
  if ((e.tags || []).length) o.tags = e.tags;
  if (t) o.task = { id: t.id, title: t.title, done: !!t.done };
  if (v && v.archived) o.archived_volume = true;
  return o;
}

function eventOut(e) {
  const o = { title: e.title, calendar: e.calendar || null };
  if (e.allDay) o.all_day = true; else { o.start = hhmm(e.start); o.end = hhmm(e.end); }
  if (e.free) o.shown_as_free = true;
  if (e.exam) { o.exam = true; if (e.code) o.code = e.code; if (e.location) o.location = e.location; }
  return o;
}

function findTask(d, id) {
  const t = d.tasks.find(x => x.id === id);
  if (!t) fail(`No task with id "${id}". list_tasks gives the ids.`);
  return t;
}

// Load, change, save, and let Google Tasks and the Study Time events follow.
function change(fn) {
  const d = D.loadData();
  const out = fn(d);
  D.saveData(d);
  D.syncSoon();
  return out;
}

function sanitize(input, prev, d) {
  let t;
  try { t = D.Planner.sanitizeTask(input, prev); } catch (e) { fail(e.message); }
  if (t.subject !== null && !d.subjects.some(s => s.id === t.subject)) fail('No such subject');
  return t;
}

// Tool arguments -> the store's task fields (only the ones given).
function taskPatch(a, d) {
  const p = {};
  const has = k => Object.prototype.hasOwnProperty.call(a, k);
  if (has('title')) p.title = a.title;
  if (has('notes')) p.notes = a.notes === null ? '' : a.notes;
  if (has('subject')) p.subject = subjectId(d, a.subject);
  if (has('date')) p.date = dateOf(a.date, 'date');
  if (has('start')) p.start = minutesOf(a.start, 'start');
  if (has('minutes')) p.minutes = a.minutes;
  if (has('due')) p.due = dateOf(a.due, 'due');
  if (has('done')) p.done = a.done === true;
  if (has('past_paper')) p.paper = a.past_paper === null ? undefined : a.past_paper;
  if (has('year')) p.year = a.year;
  if (has('exam')) p.exam = a.exam;
  return p;
}

const removeTask = (d, i) => {
  const [gone] = d.tasks.splice(i, 1);
  if (gone.gid && gone.glist) (d.gDeleted = d.gDeleted || []).push({ list: gone.glist, id: gone.gid });
  return gone;
};

function planOpts(st, c, days, exams, subjects) {
  return { today: c.today, nowMin: c.nowMin, days, cap: st.planCap ?? 180, paperCap: st.planPapers ?? 1,
           from: st.planFrom ?? 540, to: st.planTo ?? 1200, brk: st.planBreak ?? 15,
           buffer: Number.isInteger(st.eventBuffer) ? st.eventBuffer : 30, exams, subjects };
}

function remindersList() {
  const id = D.loadData().settings.remindersList;
  if (!id) fail('No Google Tasks list is linked as the reminders list yet (Studytools, Settings, Google account).');
  return id;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
const S = {
  date: { type: 'string', description: 'A date, YYYY-MM-DD' },
  time: { type: 'string', description: 'Local time, HH:MM (24-hour)' },
  id: { type: 'string', description: 'The task id (from list_tasks or get_schedule)' },
};
const TASK_FIELDS = {
  title: { type: 'string' },
  subject: { type: ['string', 'null'], description: 'Subject name or module code; null for none' },
  date: { type: ['string', 'null'], description: 'Day it is planned for, YYYY-MM-DD; null to take it off the plan (back to "to slot in")' },
  start: { type: ['string', 'null'], description: 'Start time on that day, HH:MM; null for no time' },
  minutes: { type: 'integer', minimum: 15, maximum: 720, description: 'How long it takes, in minutes' },
  due: { type: ['string', 'null'], description: 'Deadline, YYYY-MM-DD, or null' },
  notes: { type: ['string', 'null'] },
  past_paper: { type: ['boolean', 'null'], description: 'Whether it is a past exam paper (normally guessed from the title)' },
  year: { type: ['integer', 'null'], description: "A past paper's year" },
  exam: { type: ['string', 'null'], description: 'Name of the exam it prepares for, if not its subject\'s' },
};
const ro = { readOnlyHint: true, openWorldHint: false };
const rw = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

const TOOLS = [
  {
    name: 'get_overview', title: 'Overview', annotations: ro,
    description: "Start here. Today's date, time and time zone, today's and tomorrow's plan, tasks still to slot in, overdue sessions, deadlines in the next week, the next exams, subjects, and the planning limits.",
    inputSchema: { type: 'object', properties: {} },
    async run() {
      const c = await clock(), d = D.loadData(), st = d.settings;
      const tomorrow = D.Planner.addDays(c.today, 1), week = D.Planner.addDays(c.today, 7);
      const open = d.tasks.filter(t => !t.done);
      const byTime = (a, b) => (a.date || '').localeCompare(b.date || '') || (a.start ?? 1e4) - (b.start ?? 1e4);
      let exams = [], examsError = null;
      try { exams = (await upcomingExams(c.today, 120)).slice(0, 5).map(e => ({ date: e.date, ...eventOut(e), name: e.name })); }
      catch (e) { examsError = e.message; }
      const g = D.Google.status();
      return {
        today: c.today, weekday: weekday(c.today), now: hhmm(c.nowMin), time_zone: c.tz,
        today_plan: d.tasks.filter(t => t.date === c.today).sort(byTime).map(t => taskOut(t, d)),
        tomorrow_plan: d.tasks.filter(t => t.date === tomorrow).sort(byTime).map(t => taskOut(t, d)),
        to_slot_in: open.filter(t => !t.date).map(t => taskOut(t, d)),
        overdue_sessions: open.filter(t => t.date && t.date < c.today).sort(byTime).map(t => taskOut(t, d)),
        deadlines_this_week: open.filter(t => t.due && t.due >= c.today && t.due <= week).sort((a, b) => a.due.localeCompare(b.due)).map(t => taskOut(t, d)),
        next_exams: exams, ...(examsError ? { exams_error: examsError } : {}),
        subjects: d.subjects.map(s => ({ id: s.id, name: s.name, ...(s.code ? { code: s.code } : {}) })),
        planning_limits: { study_minutes_per_day: st.planCap, past_papers_per_day: st.planPapers, study_hours: `${hhmm(st.planFrom)}-${hhmm(st.planTo)}`,
                           break_minutes: st.planBreak, minutes_kept_clear_around_events: st.eventBuffer },
        google: { connected: !!g.connected, needs_reconnect: !!g.needsReconnect, calendar: calendarOn(),
                  tasks_list_linked: !!st.tasksList, reminders_list_linked: !!st.remindersList, study_time_events: !!st.studyCalendar },
      };
    },
  },
  {
    name: 'list_tasks', title: 'List tasks', annotations: ro,
    description: 'Study tasks, filtered. Each has an id, title, subject, planned date and start/end time (or none: still to slot in), length, deadline and done.',
    inputSchema: { type: 'object', properties: {
      status: { type: 'string', enum: ['open', 'done', 'all'], description: 'Default open' },
      from: { ...S.date, description: 'Only tasks planned on or after this day' },
      to: { ...S.date, description: 'Only tasks planned on or before this day' },
      unplanned_only: { type: 'boolean', description: 'Only tasks with no day yet' },
      subject: { type: 'string', description: 'Subject name or module code' },
      search: { type: 'string', description: 'Words in the title or notes' },
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Default 150' },
    } },
    async run(a) {
      const d = D.loadData();
      const status = a.status || 'open';
      const sub = a.subject ? subjectId(d, a.subject) : undefined;
      const from = a.from ? dateOf(a.from, 'from') : null, to = a.to ? dateOf(a.to, 'to') : null;
      const words = String(a.search || '').toLowerCase().split(/\s+/).filter(Boolean);
      const list = d.tasks.filter(t => (status === 'all' || (status === 'done') === !!t.done)
        && (!a.unplanned_only || !t.date) && (!from || (t.date && t.date >= from)) && (!to || (t.date && t.date <= to))
        && (sub === undefined || t.subject === sub)
        && words.every(w => (t.title + ' ' + (t.notes || '')).toLowerCase().includes(w)))
        .sort((x, y) => (x.date || '9999').localeCompare(y.date || '9999') || (x.start ?? 1e4) - (y.start ?? 1e4));
      const limit = a.limit || 150;
      return { count: list.length, tasks: list.slice(0, limit).map(t => taskOut(t, d)), ...(list.length > limit ? { truncated: true } : {}) };
    },
  },
  {
    name: 'get_schedule', title: 'Day-by-day schedule', annotations: ro,
    description: "Each day's calendar events (read only), planned study tasks, deadlines and free gaps (8:00-22:00, keeping the travel buffer around events clear). Use it before moving or adding sessions.",
    inputSchema: { type: 'object', properties: {
      from: { ...S.date, description: 'First day; default today' },
      days: { type: 'integer', minimum: 1, maximum: 14, description: 'Default 7' },
    } },
    async run(a) {
      const c = await clock(), d = D.loadData();
      const from = a.from ? dateOf(a.from, 'from') : c.today, days = a.days || 7;
      const ev = await events(from, days);
      const buffer = Number.isInteger(d.settings.eventBuffer) ? d.settings.eventBuffer : 30;
      const out = [];
      for (let i = 0; i < days; i++) {
        const day = D.Planner.addDays(from, i);
        const evs = ev.events.filter(e => e.date === day).sort((x, y) => (x.allDay ? -1 : x.start) - (y.allDay ? -1 : y.start));
        const free = D.Planner.freeOn(day, evs, d.tasks, { buffer, from: day === c.today ? Math.max(D.Planner.DAY_START, Math.ceil(c.nowMin / 15) * 15) : undefined });
        out.push({ date: day, weekday: weekday(day),
          events: evs.map(eventOut),
          tasks: d.tasks.filter(t => t.date === day).sort((x, y) => (x.start ?? -1) - (y.start ?? -1)).map(t => taskOut(t, d)),
          deadlines: d.tasks.filter(t => t.due === day && !t.done).map(t => ({ id: t.id, title: t.title })),
          free: free.map(([s, e]) => ({ start: hhmm(s), end: hhmm(e), minutes: e - s })),
          free_minutes: free.reduce((n, [s, e]) => n + e - s, 0) });
      }
      return { time_zone: c.tz, today: c.today, calendar_connected: ev.connected, travel_buffer_minutes: buffer, days: out };
    },
  },
  {
    name: 'create_task', title: 'Add a task', annotations: rw,
    description: 'Add a study task. Without a date it waits in "to slot in"; with a date and start it is planned then. It goes to Google Tasks, and gets a Study Time calendar event, by itself.',
    inputSchema: { type: 'object', required: ['title'], properties: { ...TASK_FIELDS, minutes: { ...TASK_FIELDS.minutes, description: 'How long it takes; default 60' } } },
    async run(a) {
      return change(d => {
        const t = sanitize(taskPatch(a, d), null, d);
        const now = new Date().toISOString();
        const task = { id: D.newId(), ...t, createdAt: now, updatedAt: now };
        d.tasks.push(task);
        return { created: taskOut(task, d) };
      });
    },
  },
  {
    name: 'update_task', title: 'Change a task', annotations: rw,
    description: 'Change a task: move it (date and/or start), unplan it (date null), change its length, title, subject, deadline or notes, or mark it done / not done. Only the fields given change. Moving a task keeps its start time unless a new one is given.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: S.id, ...TASK_FIELDS, done: { type: 'boolean' } } },
    async run(a) {
      return change(d => {
        const t0 = findTask(d, a.id), i = d.tasks.indexOf(t0);
        const { id, ...rest } = a;
        const t = sanitize(taskPatch(rest, d), t0, d);
        d.tasks[i] = { ...t, id: t0.id, createdAt: t0.createdAt, updatedAt: new Date().toISOString() };
        return { updated: taskOut(d.tasks[i], d) };
      });
    },
  },
  {
    name: 'delete_task', title: 'Delete a task', annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    description: 'Delete a task for good (from Google Tasks too). To just take it off the plan, use update_task with date null instead.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: S.id } },
    async run(a) {
      return change(d => {
        const i = d.tasks.indexOf(findTask(d, a.id));
        return { deleted: taskOut(removeTask(d, i), d) };
      });
    },
  },
  {
    name: 'split_task', title: 'Split a task', annotations: rw,
    description: 'Split a task in two sittings: the first part keeps its slot, "(part 2)" waits to be slotted in.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: S.id,
      first_minutes: { type: 'integer', minimum: 15, description: 'Length of the first part; default half' } } },
    async run(a) {
      return change(d => {
        const i = d.tasks.indexOf(findTask(d, a.id));
        let parts;
        try { parts = D.Planner.splitTask(d.tasks[i], a.first_minutes); } catch (e) { fail(e.message); }
        const now = new Date().toISOString();
        d.tasks[i] = { ...parts[0], updatedAt: now };
        const nb = { id: D.newId(), ...parts[1], createdAt: now, updatedAt: now };
        for (const k of ['gid', 'glist', 'gsynced', 'gDateIsDue']) delete nb[k];
        if (!nb.sample) delete nb.sample;
        d.tasks.splice(i + 1, 0, nb);
        return { first: taskOut(d.tasks[i], d), second: taskOut(nb, d) };
      });
    },
  },
  {
    name: 'clone_task', title: 'Duplicate a task', annotations: rw,
    description: 'Make a copy of a task (title, subject, length, deadline, notes, past paper details). The copy is not done and waits in "to slot in" unless a date (and start) is given; any field given here replaces the copied one.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: S.id, ...TASK_FIELDS } },
    async run(a) {
      return change(d => {
        const { id, ...rest } = a;
        const t = sanitize({ ...D.Planner.cloneTask(findTask(d, id)), ...taskPatch(rest, d) }, null, d);
        const now = new Date().toISOString();
        const task = { id: D.newId(), ...t, createdAt: now, updatedAt: now };
        d.tasks.push(task);
        return { created: taskOut(task, d) };
      });
    },
  },
  {
    name: 'merge_tasks', title: 'Merge tasks', annotations: rw,
    description: 'Merge tasks (usually split parts) into the first one given: lengths add up, it keeps the first planned slot.',
    inputSchema: { type: 'object', required: ['ids'], properties: { ids: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 50 } } },
    async run(a) {
      return change(d => {
        if (new Set(a.ids).size !== a.ids.length) fail('A task is in the list twice');
        const ts = a.ids.map(id => findTask(d, id));
        let r;
        try { r = D.Planner.mergeTasks(ts); } catch (e) { fail(e.message); }
        const i = d.tasks.findIndex(t => t.id === r.keep.id);
        d.tasks[i] = { ...sanitize(r.keep, d.tasks[i], d), id: r.keep.id, createdAt: d.tasks[i].createdAt, updatedAt: new Date().toISOString() };
        for (const k of ['gid', 'glist', 'gsynced', 'gDateIsDue']) if (r.keep[k] !== undefined) d.tasks[i][k] = r.keep[k];
        for (const id of r.drop) removeTask(d, d.tasks.findIndex(t => t.id === id));
        return { merged: taskOut(d.tasks.find(t => t.id === r.keep.id), d), removed: r.drop };
      });
    },
  },
  {
    name: 'find_free_slots', title: 'Find free slots', annotations: ro,
    description: 'Free slots long enough for a task (or for a length in minutes), day by day, around calendar events, the travel buffer and other planned tasks.',
    inputSchema: { type: 'object', properties: {
      task_id: { type: 'string', description: 'The task to find a slot for' },
      minutes: { type: 'integer', minimum: 15, maximum: 720, description: 'Or just a length' },
      from: { ...S.date, description: 'Default today' },
      days: { type: 'integer', minimum: 1, maximum: 28, description: 'Default 7' },
      per_day: { type: 'integer', minimum: 1, maximum: 6, description: 'Slots a day at most; default 3' },
    } },
    async run(a) {
      const c = await clock(), d = D.loadData();
      let task;
      if (a.task_id) task = findTask(d, a.task_id);
      else if (Number.isInteger(a.minutes)) task = { id: '\0', minutes: a.minutes, due: null };
      else fail('Give task_id or minutes');
      const from = a.from ? dateOf(a.from, 'from') : c.today, days = a.days || 7;
      const ev = await events(from, days);
      const slots = D.Planner.suggestSlots(task, ev.events, d.tasks, { from, days, limit: 60, perDay: a.per_day || 3, today: c.today,
        nowMin: c.nowMin, buffer: Number.isInteger(d.settings.eventBuffer) ? d.settings.eventBuffer : 30, pastDue: true });
      return { calendar_connected: ev.connected, minutes: task.minutes,
               slots: slots.map(s => ({ date: s.date, weekday: weekday(s.date), start: hhmm(s.start), end: hhmm(s.start + s.minutes), ...(s.late ? { after_deadline: true } : {}) })) };
    },
  },
  {
    name: 'plan_tasks', title: 'Auto-plan or replan', annotations: rw,
    description: "Suggest a day and time for tasks, within the planning limits (study minutes a day, past papers a day, study hours, breaks), around calendar events; past papers spread out before their exam. Without task_ids it plans every task still to slot in; with task_ids it replans just those (planned or not). apply=false (default) only suggests: show the plan, and call again with apply=true once agreed.",
    inputSchema: { type: 'object', properties: {
      task_ids: { type: 'array', items: { type: 'string' }, maxItems: 200 },
      days: { type: 'integer', minimum: 1, maximum: 42, description: 'How far ahead; default 28' },
      apply: { type: 'boolean', description: 'Save the plan (default false: a suggestion only)' },
    } },
    async run(a) {
      const c = await clock(), d = D.loadData(), days = a.days || 28;
      const only = Array.isArray(a.task_ids) ? new Set(a.task_ids) : null;
      if (only) for (const id of only) findTask(d, id);
      const tasks = only
        ? d.tasks.filter(t => (only.has(t.id) && !t.done) || t.date).map(t => (only.has(t.id) && !t.done ? { ...t, date: null, start: null } : t))
        : d.tasks;
      const todo = tasks.filter(t => !t.done && !t.date);
      if (!todo.length) return { plan: [], note: only ? 'Those tasks are done' : 'Every task already has a day' };
      const ev = await events(c.today, Math.max(days, 1));
      let exams = [];
      try { exams = await upcomingExams(c.today); } catch { /* plan without them */ }
      const r = D.Planner.autoPlan(tasks, ev.events, planOpts(d.settings, c, days, exams, d.subjects));
      const byId = id => d.tasks.find(t => t.id === id);
      const plan = r.plan.map(p => ({ id: p.id, title: byId(p.id).title, date: p.date, weekday: weekday(p.date), start: hhmm(p.start),
        end: hhmm(p.start + p.minutes), minutes: p.minutes, ...(byId(p.id).date ? { was: `${byId(p.id).date} ${hhmm(byId(p.id).start) || ''}`.trim() } : {}),
        ...(r.late.some(l => l.id === p.id) ? { after_deadline: true } : {}) }));
      const unplaced = r.unplaced.map(id => ({ id, title: byId(id).title }));
      if (!a.apply) return { applied: false, calendar_connected: ev.connected, plan, unplaced };
      change(d2 => {
        const now = new Date().toISOString();
        for (const p of r.plan) {
          const i = d2.tasks.findIndex(t => t.id === p.id);
          if (i === -1) continue;
          d2.tasks[i] = { ...sanitize({ date: p.date, start: p.start }, d2.tasks[i], d2), id: d2.tasks[i].id, createdAt: d2.tasks[i].createdAt, updatedAt: now };
        }
      });
      return { applied: true, plan, unplaced };
    },
  },
  {
    name: 'list_exams', title: 'List exams', annotations: ro,
    description: 'Exams from the calendar (events called "… Exam"), from today on, with module code and room when known.',
    inputSchema: { type: 'object', properties: { include_past: { type: 'boolean', description: 'Also the last 60 days' } } },
    async run(a) {
      const c = await clock();
      if (!calendarOn()) return { calendar_connected: false, exams: [] };
      const from = a.include_past ? D.Planner.addDays(c.today, -60) : c.today;
      const exams = (await events(from, a.include_past ? 300 : 240)).events.filter(e => e.exam)
        .sort((x, y) => x.date.localeCompare(y.date) || (x.start || 0) - (y.start || 0));
      return { calendar_connected: true, exams: exams.map(e => ({ date: e.date, weekday: weekday(e.date), name: e.name, ...eventOut(e),
        days_left: D.Planner.daysBetween(c.today, e.date) })) };
    },
  },
  {
    name: 'create_subject', title: 'Add a subject', annotations: rw,
    description: 'Add a subject (module). The module code (like MAT2113) links it to its exam.',
    inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, code: { type: 'string' } } },
    async run(a) {
      const d = D.loadData();
      let s;
      try { s = D.sanitizeSubject({ name: a.name, ...(a.code ? { code: a.code } : {}) }, null, d); } catch (e) { fail(e.message); }
      d.subjects.push({ id: D.newId(), ...s });
      D.saveData(d);
      const n = d.subjects[d.subjects.length - 1];
      return { created: { id: n.id, name: n.name, ...(n.code ? { code: n.code } : {}) } };
    },
  },
  {
    name: 'list_volumes', title: 'List notebook volumes', annotations: ro,
    description: 'The notebook volumes: stacks of handwritten foolscap pages, with the pages they cover, how many entries each has and the next free page.',
    inputSchema: { type: 'object', properties: { include_archived: { type: 'boolean', description: 'Also archived volumes (default true)' } } },
    async run(a) {
      const d = D.loadData(), N = D.Notebooks;
      return { volumes: d.volumes.filter(v => a.include_archived !== false || !v.archived).map(v => {
        const es = N.entriesIn(v, d.entries), sp = N.span(es);
        return { id: v.id, name: v.name, ...(v.desc ? { description: v.desc } : {}), ...(v.group ? { group: v.group } : {}), archived: !!v.archived,
                 entries: es.length, ...(sp ? { first_page: sp.lo, last_page: sp.hi } : {}), next_free_page: N.nextFreePage(v, d.entries) };
      }) };
    },
  },
  {
    name: 'find_pages', title: 'Find notebook pages', annotations: ro,
    description: 'Search the notebook page entries (where something was written down by hand): by words in the title, notes, unit code or tags, a page number, a subject, a tag or a volume. Answers "where did I do the 2023 probability paper?".',
    inputSchema: { type: 'object', properties: {
      query: { type: 'string', description: 'Words that must all appear, or a page number' },
      subject: { type: 'string', description: 'Subject name or module code (the entry\'s unit code)' },
      tag: { type: 'string' }, volume: { type: 'string', description: 'Volume name or id' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50' } } },
    async run(a) {
      const d = D.loadData(), N = D.Notebooks;
      let unit = null;
      if (a.subject) {
        const s = String(a.subject).trim();
        const hit = d.subjects.find(x => x.name.toLowerCase() === s.toLowerCase()) || d.subjects.find(x => x.name.toLowerCase().includes(s.toLowerCase()));
        unit = hit && hit.code ? hit.code : s.toUpperCase().replace(/\s+/g, '');
      }
      let vol = null;
      if (a.volume) {
        const v = d.volumes.find(x => x.id === a.volume) || d.volumes.find(x => x.name.toLowerCase() === String(a.volume).trim().toLowerCase());
        if (!v) fail(`No volume "${a.volume}". The volumes are: ${d.volumes.map(x => x.name).join(', ') || 'none yet'}`);
        vol = v.id;
      }
      const found = N.search(d.entries, a.query || '', { unit, tag: a.tag || null, volume: vol });
      const order = new Map(d.volumes.map((v, i) => [v.id, i]));
      found.sort((x, y) => (order.get(x.volume) ?? 0) - (order.get(y.volume) ?? 0) || N.byPage(x, y));
      const lim = Number.isInteger(a.limit) ? a.limit : 50;
      return { total: found.length, pages: found.slice(0, lim).map(e => entryOut(e, d)) };
    },
  },
  {
    name: 'add_page_entry', title: 'Log notebook pages', annotations: rw,
    description: 'Log a page or range of pages written in a notebook volume. Without pages, it starts at the volume\'s next free page and takes `page_count` pages (default 1). Without a volume, the active volume with the highest pages is used.',
    inputSchema: { type: 'object', required: ['title'], properties: {
      title: { type: 'string' }, pages: { type: 'string', description: 'Like "126 - 129" or "163"' },
      page_count: { type: 'integer', minimum: 1, maximum: 200 },
      volume: { type: 'string', description: 'Volume name or id' },
      subject: { type: 'string', description: 'Subject name or unit code, like MAT1211' },
      notes: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } },
      task_id: { type: 'string', description: 'The study task the pages were written for' } } },
    async run(a) {
      const d = D.loadData(), N = D.Notebooks;
      let v;
      if (a.volume) {
        v = d.volumes.find(x => x.id === a.volume) || d.volumes.find(x => x.name.toLowerCase() === String(a.volume).trim().toLowerCase());
        if (!v) fail(`No volume "${a.volume}". The volumes are: ${d.volumes.map(x => x.name).join(', ') || 'none yet'}`);
      } else {
        const act = d.volumes.filter(x => !x.archived);
        if (!act.length) fail('There is no volume yet: add one on the Notebooks page.');
        v = act.sort((x, y) => N.nextFreePage(y, d.entries) - N.nextFreePage(x, d.entries))[0];
      }
      let pages = a.pages;
      if (!pages) { const n = N.nextFreePage(v, d.entries), c = a.page_count || 1; pages = c > 1 ? `${n} - ${n + c - 1}` : String(n); }
      let unit = '';
      if (a.subject) {
        const s = String(a.subject).trim();
        const hit = d.subjects.find(x => x.name.toLowerCase() === s.toLowerCase() || (x.code || '') === s.toUpperCase());
        unit = hit ? (hit.code || '') : s;
        if (hit && !hit.code) fail(`The subject "${hit.name}" has no module code, and pages link to a subject by its code. Give the code instead.`);
      }
      if (a.task_id) findTask(d, a.task_id);
      let e;
      try { e = N.sanitizeEntry({ volume: v.id, pages, unit, title: a.title, body: a.notes || '', tags: a.tags || [], task: a.task_id || null }, null); } catch (err) { fail(err.message); }
      const now = new Date().toISOString();
      const entry = { id: D.newId(), ...e, createdAt: now, updatedAt: now };
      d.entries.push(entry);
      D.saveData(d);
      const clash = N.overlaps(entry, d.entries);
      return { added: entryOut(entry, d), ...(clash.length ? { note: `Overlaps ${clash.map(x => N.fmtPages(x.pages) + ' ' + x.title).join('; ')}` } : {}) };
    },
  },
  {
    name: 'list_reminders', title: 'List reminders', annotations: ro,
    description: 'The reminders: the Google Tasks list linked as reminders (not study sessions).',
    inputSchema: { type: 'object', properties: { include_done: { type: 'boolean' } } },
    async run(a) {
      const list = remindersList();
      const items = (await D.Google.listTasks(list, { deleted: false })).filter(g => (g.title || '').trim() || g.notes)
        .map(g => ({ id: g.id, title: g.title || '', date: g.due ? String(g.due).slice(0, 10) : null, done: g.status === 'completed',
                     ...(g.notes ? { notes: g.notes } : {}) }))
        .filter(r => a.include_done || !r.done);
      return { reminders: items };
    },
  },
  {
    name: 'create_reminder', title: 'Add a reminder', annotations: rw,
    description: 'Add a reminder to the Google Tasks reminders list.',
    inputSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, date: S.date, notes: { type: 'string' } } },
    async run(a) {
      let body;
      try { body = D.sanitizeReminder({ title: a.title, ...(a.date ? { date: a.date } : {}), ...(a.notes ? { notes: a.notes } : {}) }, true); } catch (e) { fail(e.message); }
      const g = await D.Google.insertTask(remindersList(), body);
      return { created: { id: g.id, title: g.title, date: g.due ? String(g.due).slice(0, 10) : null } };
    },
  },
  {
    name: 'update_reminder', title: 'Change a reminder', annotations: rw,
    description: 'Change a reminder: title, date (null clears it), notes, or done.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, title: { type: 'string' },
      date: { type: ['string', 'null'] }, notes: { type: ['string', 'null'] }, done: { type: 'boolean' } } },
    async run(a) {
      const { id, ...rest } = a;
      if (rest.notes === null) rest.notes = '';
      let body;
      try { body = D.sanitizeReminder(rest, false); } catch (e) { fail(e.message); }
      const g = await D.Google.patchTask(remindersList(), id, body);
      return { updated: { id: g.id, title: g.title, date: g.due ? String(g.due).slice(0, 10) : null, done: g.status === 'completed' } };
    },
  },
  {
    name: 'delete_reminder', title: 'Delete a reminder', annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    description: 'Delete a reminder for good. To tick it off, use update_reminder with done=true.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    async run(a) { await D.Google.deleteTask(remindersList(), a.id); return { deleted: a.id }; },
  },
  {
    name: 'sync_with_google', title: 'Sync with Google Tasks now', annotations: rw,
    description: 'Sync the study tasks with Google Tasks right away (it also runs by itself every few minutes and after each change).',
    inputSchema: { type: 'object', properties: {} },
    async run() { return { result: await D.Sync.run() }; },
  },
];

const INSTRUCTIONS = [
  'Studytools is a study planner. A study task has a planned day and start time and a length (a session), and maybe a deadline; tasks with no day wait in "to slot in".',
  'Dates are YYYY-MM-DD and times HH:MM in the time zone get_overview reports. Call get_overview first to learn today\'s date.',
  'Calendar events are read only. Changing a task updates Google Tasks and the "Study Time" calendar events by itself.',
  'Before moving or adding sessions, look at get_schedule or find_free_slots so nothing lands on an event.',
  'plan_tasks only suggests unless apply=true: show its plan first and apply it once the person agrees.',
].join(' ');

// ---------------------------------------------------------------------------
// JSON-RPC over Streamable HTTP
// ---------------------------------------------------------------------------
const serverInfo = () => ({ name: 'studytools', title: 'Studytools', version: D.appVersion() || '0' });
const capabilities = { tools: { listChanged: false } };
const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
const unsupported = (id, v) => rpcError(id, -32022, 'Unsupported protocol version', { supported: VERSIONS, requested: v });

async function callTool(params) {
  const tool = TOOLS.find(t => t.name === (params && params.name));
  if (!tool) return null;
  const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
  try {
    const out = await tool.run(args);
    D.log('info', `Claude connector: ${tool.name}`);
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out, isError: false };
  } catch (e) {
    const msg = e instanceof ToolError ? e.message : `${tool.name} failed: ${e.message}`;
    if (!(e instanceof ToolError)) D.log('warn', `Claude connector: ${tool.name} failed`, e.stack || e.message);
    return { content: [{ type: 'text', text: msg }], isError: true };
  }
}

async function dispatch(msg, headerVersion) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg && msg.id !== undefined ? msg.id : null, -32600, 'Invalid request');
  }
  const { id, method } = msg;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  if (id === undefined || id === null) return null;                     // a notification: nothing to say
  const metaV = params._meta && params._meta['io.modelcontextprotocol/protocolVersion'];
  if (metaV !== undefined && !VERSIONS.includes(metaV)) return unsupported(id, metaV);
  const ok = result => ({ jsonrpc: '2.0', id, result: { ...result, resultType: 'complete' } });
  switch (method) {
    case 'initialize': {
      const v = VERSIONS.includes(params.protocolVersion) && params.protocolVersion !== '2026-07-28' ? params.protocolVersion : LEGACY_DEFAULT;
      return ok({ protocolVersion: v, capabilities, serverInfo: serverInfo(), instructions: INSTRUCTIONS });
    }
    case 'server/discover':
      return ok({ supportedVersions: VERSIONS, capabilities, serverInfo: serverInfo(), instructions: INSTRUCTIONS, ttlMs: 300000, cacheScope: 'private' });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS.map(({ run, ...t }) => t), ttlMs: 300000, cacheScope: 'private' });
    case 'tools/call': {
      const r = await callTool(params);
      return r ? ok(r) : rpcError(id, -32602, `Unknown tool: ${params.name}`);
    }
    case 'resources/list': return ok({ resources: [] });
    case 'prompts/list': return ok({ prompts: [] });
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

function reply(res, status, body, headers) {
  const s = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { ...(s ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) } : {}),
                          'Cache-Control': 'no-store', ...(headers || {}) });
  res.end(s);
}

// Handles /mcp; false for any other path.
async function handle(req, res, url, method, p) {
  const c = Auth.config();
  if (!c.enabled || p !== c.path) {
    if (p === '/mcp' && !c.enabled) { reply(res, 404, { error: 'The Claude connector is off on this server: ' + c.why }); return true; }
    return false;
  }
  // The bearer token is checked before anything else (it also defeats DNS rebinding).
  if (!Auth.verify(req, c)) {
    reply(res, 401, { error: 'Sign-in needed' }, { 'WWW-Authenticate': Auth.challengeHeader(c, req.headers.authorization ? 'invalid_token' : null) });
    return true;
  }
  if (method !== 'POST') { reply(res, 405, { error: 'Use POST' }, { Allow: 'POST' }); return true; }
  const hv = req.headers['mcp-protocol-version'];
  let raw = '';
  try {
    raw = await new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', b => { size += b.length; if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else chunks.push(b); });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  } catch { reply(res, 413, rpcError(null, -32600, 'Request too large')); return true; }
  let msg;
  try { msg = JSON.parse(raw); } catch { reply(res, 400, rpcError(null, -32700, 'Parse error')); return true; }
  if (hv && !VERSIONS.includes(hv)) { reply(res, 400, unsupported(Array.isArray(msg) ? null : msg && msg.id, hv)); return true; }
  if (Array.isArray(msg)) {
    if (!msg.length || msg.length > 50) { reply(res, 400, rpcError(null, -32600, 'Invalid request')); return true; }
    const out = (await Promise.all(msg.map(m => dispatch(m, hv)))).filter(Boolean);
    if (!out.length) reply(res, 202); else reply(res, 200, out);
    return true;
  }
  const out = await dispatch(msg, hv);
  if (!out) reply(res, 202); else reply(res, 200, out);
  return true;
}

module.exports = { init, handle, TOOLS, VERSIONS };
