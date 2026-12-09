'use strict';
// "Study Time" events in Google Calendar, kept in step with the planned tasks.
// From today to STUDY_DAYS ahead, every task with a day and a time becomes
// part of a Study Time event (merged blocks, or one per task). The events
// Studytools wrote carry the private property studytools=1; they are matched
// to the blocks day by day, moved or changed in place, made or deleted, and
// nothing else on the calendar is touched. Past events are left as they are.

const Google = require('./google.js');
const P = require('./planner.js');

const STUDY_DAYS = 60;
const TITLE = 'Study Time';
const COLOUR = '9';   // Google Calendar's event colour "Blueberry" (blue), not the calendar's own colour
let store = null;
const state = { running: false, timer: null, again: false, status: { at: null, ok: true, error: null } };

const pad = n => String(n).padStart(2, '0');
function localDT(date, min) {
  if (min >= 24 * 60) { date = P.addDays(date, 1); min -= 24 * 60; }
  return `${date}T${pad(Math.floor(min / 60))}:${pad(min % 60)}:00`;
}

// The event a block should be. `link`: the app's address, for the description.
function eventBody(b, tz, link) {
  const lines = b.tasks.map(t => `${P.fmtTime(t.start)}  ${t.title}${t.done ? ' (done)' : ''} · ${P.fmtLength(t.minutes)}`);
  return {
    summary: TITLE,
    description: lines.join('\n') + (link ? `\n\nPlanned in Studytools: ${link}` : '') + '\n(Moved and kept up to date by Studytools: change the tasks there.)',
    start: { dateTime: localDT(b.date, b.start), timeZone: tz },
    end: { dateTime: localDT(b.date, b.end), timeZone: tz },
    transparency: 'opaque',
    colorId: COLOUR,
    extendedProperties: { private: { studytools: '1' } },
  };
}

// Same event? Compares what Studytools sets, as Google sends it back.
function sameEvent(ev, body, tz) {
  const local = x => {
    if (!x || !x.dateTime) return null;
    const p = Google.localParts(Date.parse(x.dateTime), tz);
    return localDT(p.date, p.min);
  };
  return ev.summary === body.summary && (ev.description || '') === body.description
    && local(ev.start) === body.start.dateTime && local(ev.end) === body.end.dateTime && (ev.transparency || 'opaque') === 'opaque' && ev.colorId === COLOUR;
}

// What to do: pair each block with an event on the same day (in order),
// patch the ones that differ, insert the rest, delete events left over.
function plan(blocks, events, tz, link) {
  const byDay = new Map();
  for (const ev of events) {
    const at = ev.start && ev.start.dateTime ? Google.localParts(Date.parse(ev.start.dateTime), tz) : null;
    const day = at ? at.date : (ev.start && ev.start.date) || '';
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push({ ev, min: at ? at.min : 0 });
  }
  for (const list of byDay.values()) list.sort((a, b) => a.min - b.min);
  const ops = [];
  for (const b of blocks) {
    const body = eventBody(b, tz, link);
    const free = byDay.get(b.date);
    const pick = free && free.length ? free.shift().ev : null;
    if (!pick) ops.push({ kind: 'insert', body });
    else if (!sameEvent(pick, body, tz)) ops.push({ kind: 'patch', id: pick.id, body });
  }
  for (const list of byDay.values()) for (const { ev } of list) ops.push({ kind: 'delete', id: ev.id });
  return ops;
}

function init(s) { store = s; }
function status() { return { ...state.status, running: state.running }; }
function soon(ms) {
  clearTimeout(state.timer);
  state.timer = setTimeout(() => { run().catch(() => {}); }, ms === undefined ? 2500 : ms);
  if (state.timer.unref) state.timer.unref();
}

// `remove`: take every Study Time event from today on off that calendar (turned off).
async function run(opts) {
  if (!store) return status();
  if (state.running) { state.again = true; return status(); }
  const o = opts || {};
  const g = Google.status();
  const d = store.loadData();
  const cal = o.calendar || d.settings.studyCalendar;
  if (!cal || !g.connected || g.needsReconnect || !g.eventsAccess) return status();
  state.running = true;
  try {
    const cals = await Google.calendars(d.settings.calendarChoice);
    const tz = Google.zoneOf(cals);
    const today = (o.today) || Google.localParts(Date.now(), tz).date;
    const to = P.addDays(today, STUDY_DAYS);
    const nowMin = Google.localParts(Date.now(), tz).min;
    const events = await Google.listStudyEvents(cal, P.addDays(today, -1) + 'T00:00:00Z', P.addDays(to, 2) + 'T00:00:00Z');
    // Today's events that have already ended stay as a record; so do earlier ones.
    const keep = ev => {
      if (!ev.end || !ev.end.dateTime) return false;
      const e = Google.localParts(Date.parse(ev.end.dateTime), tz);
      return e.date < today || (e.date === today && e.min <= nowMin && !o.remove);
    };
    const mine = events.filter(ev => !keep(ev));
    let blocks = o.remove ? [] : P.studyBlocks(d.tasks, { from: today, to, each: d.settings.studyEvents === 'each' })
      .filter(b => b.date > today || b.end > nowMin);
    const ops = plan(blocks, mine, tz, process.env.PUBLIC_URL || '');
    let done = 0;
    for (const op of ops) {
      if (op.kind === 'insert') await Google.insertEvent(cal, op.body);
      else if (op.kind === 'patch') await Google.patchEvent(cal, op.id, op.body);
      else await Google.deleteEvent(cal, op.id);
      done++;
    }
    if (done) Google.forgetEvents();
    state.status = { at: new Date().toISOString(), ok: true, error: null, calendar: cal, events: blocks.length, changed: done };
  } catch (e) {
    state.status = { at: new Date().toISOString(), ok: false, error: e.message, calendar: cal };
    if (store.log && !e.needsReconnect) store.log('warn', 'Study Time events not updated', e.message);
  } finally {
    state.running = false;
    if (state.again) { state.again = false; soon(500); }
  }
  return status();
}

function start() {
  const t = setInterval(() => { run().catch(() => {}); }, 5 * 60 * 1000);   // also catches a day rolling over
  if (t.unref) t.unref();
  soon(5000);
}

module.exports = { init, run, soon, start, status, plan, eventBody, localDT, TITLE };
