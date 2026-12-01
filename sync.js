'use strict';

// Two-way sync of study tasks with one Google Tasks list.
//
// Google keeps a task's title, notes, date and done. Studytools keeps those
// too, plus what Google has no field for: start time, length, subject, due
// date. Each linked task remembers the values it last agreed with Google
// (`gsynced`), so a change on one side is told apart from a change on the
// other; when both sides changed the same field, the newer edit wins.
//
// The Google date is the day you plan to do the task (`date`). Tasks that
// come in from Google while "dates are due dates" is chosen keep their Google
// date as the due date (`gDateIsDue`) until you plan them.
//
// The due date is also written as the last line of the Google notes
// ("Due Fri 4 Dec · Studytools"), so it shows on your phone. That line is
// taken off again when notes come back.

const Google = require('./google.js');

const FIELDS = ['title', 'notes', 'date', 'done'];
const FOOTER = /\n*Due [^\n]* · Studytools\s*$/;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function dueLine(due) {
  const d = new Date(due + 'T00:00:00Z');
  return `Due ${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} · Studytools`;
}
function stripFooter(notes) { return String(notes || '').replace(FOOTER, ''); }
function googleNotes(t) {
  const n = t.notes || '';
  return t.due ? (n ? n + '\n\n' : '') + dueLine(t.due) : n;
}

// What a Google task says, in Studytools' terms.
function fromGoogle(g) {
  return { title: (g.title || '').trim(), notes: stripFooter(g.notes), date: g.due ? String(g.due).slice(0, 10) : null,
           done: g.status === 'completed' };
}
// What a local task should look like in Google.
function localValues(t) {
  return { title: t.title, notes: t.notes || '', date: t.gDateIsDue && t.date === null ? t.due : t.date,
           done: !!t.done, due: t.due || null };
}
function googleBody(v, t) {
  return {
    title: v.title, notes: googleNotes(t), due: v.date ? v.date + 'T00:00:00.000Z' : null,
    status: v.done ? 'completed' : 'needsAction', ...(v.done ? {} : { completed: null }),
  };
}

// Merge one listing of a Google list into the data, in place. Returns what
// changed here and what must still be sent to Google.
function merge(d, gtasks, listId, opts) {
  const o = opts || {};
  const now = o.now || new Date().toISOString();
  const res = { imported: 0, updated: 0, removed: 0, pushes: [] };
  const seen = new Set();
  const newId = o.newId || (() => Date.now().toString(36) + Math.random().toString(36).slice(2, 7));

  for (const g of gtasks) {
    seen.add(g.id);
    const i = d.tasks.findIndex(t => t.gid === g.id && t.glist === listId);
    const local = i === -1 ? null : d.tasks[i];
    if (g.deleted) {
      if (local) { d.tasks.splice(i, 1); res.removed++; }
      continue;
    }
    const gv = fromGoogle(g);
    if (!local) {
      if (gv.done || !gv.title) continue;                  // old finished ones and blank rows stay in Google
      if ((d.gDeleted || []).some(x => x.list === listId && x.id === g.id)) continue;   // deleted here, on its way out
      const asDue = o.datesAs === 'due';
      const t = {
        id: newId(), title: gv.title.slice(0, 300), notes: gv.notes.slice(0, 8000), subject: null,
        due: asDue ? gv.date : null, date: asDue ? null : gv.date, start: null, minutes: 60, done: false,
        gid: g.id, glist: listId, createdAt: now, updatedAt: now,
      };
      if (asDue && gv.date) t.gDateIsDue = true;
      t.gsynced = { ...gv, due: t.due };
      d.tasks.push(t);
      res.imported++;
      continue;
    }
    const s = local.gsynced || {};
    let lv = localValues(local);
    let touched = false;
    for (const f of FIELDS) {
      const gc = gv[f] !== s[f], lc = lv[f] !== s[f];
      if (!gc) continue;
      if (lc && Date.parse(local.updatedAt || 0) > Date.parse(g.updated || 0)) continue;   // the local edit is newer
      if (f === 'date') {
        if (local.gDateIsDue && local.date === null) { local.due = gv.date; local.gDateIsDue = !!gv.date; }
        else if (local.date !== gv.date) { local.date = gv.date; local.start = null; }
      } else if (f === 'title') local.title = (gv.title || local.title).slice(0, 300);
      else if (f === 'notes') local.notes = gv.notes.slice(0, 8000);
      else local.done = gv.done;
      s[f] = gv[f];
      touched = true;
    }
    if (touched) { local.gsynced = { ...s, due: s.due === undefined ? local.due || null : s.due }; local.updatedAt = now; res.updated++; }
    lv = localValues(local);
    const differs = FIELDS.some(f => lv[f] !== gv[f]) || lv.due !== (local.gsynced.due === undefined ? null : local.gsynced.due);
    if (differs) res.pushes.push({ kind: 'patch', taskId: local.id, gid: g.id, sent: lv, body: googleBody(lv, local) });
  }

  // Linked here but no longer in Google at all: it was deleted there.
  if (o.complete !== false) {
    for (let i = d.tasks.length - 1; i >= 0; i--) {
      const t = d.tasks[i];
      if (t.glist === listId && t.gid && !seen.has(t.gid)) { d.tasks.splice(i, 1); res.removed++; }
    }
  }
  // New here: send them to Google.
  for (const t of d.tasks) {
    if (t.gid || t.sample || (t.glist && t.glist !== listId)) continue;
    const lv = localValues(t);
    res.pushes.push({ kind: 'insert', taskId: t.id, sent: lv, body: googleBody(lv, t) });
  }
  // Deleted here: delete them there.
  for (const g of d.gDeleted || []) if (g.list === listId) res.pushes.push({ kind: 'delete', gid: g.id });
  return res;
}

// ---------------------------------------------------------------------------
// The runner: one sync at a time, soon after a change and every minute.
// ---------------------------------------------------------------------------
let store = null;                 // { loadData, saveData, log }
const state = { running: false, again: false, timer: null, status: { at: null, ok: null, error: null } };

function init(s) { store = s; }

function soon(ms) {
  clearTimeout(state.timer);
  state.timer = setTimeout(() => { run().catch(() => {}); }, ms === undefined ? 1500 : ms);
  if (state.timer.unref) state.timer.unref();
}

function status() { return { ...state.status, running: state.running }; }

// Sync now. Called while a sync is under way, it waits for that one and then
// runs again, so what it returns includes every change made before the call.
async function run() {
  if (!store) return status();
  if (state.running) {
    state.waiting = state.waiting || state.current.then(() => { state.waiting = null; return run(); });
    return state.waiting;
  }
  state.current = runOnce();
  return state.current;
}

async function runOnce() {
  const g = Google.status();
  const d0 = store.loadData();
  const listId = d0.settings.tasksList;
  if (!g.connected || g.needsReconnect || !g.tasksAccess || !listId) return status();
  state.running = true;
  try {
    const gtasks = await Google.listTasks(listId);
    // Merge into a fresh copy: the page may have saved while Google answered.
    const d = store.loadData();
    if (d.settings.tasksList !== listId) return status();
    const r = merge(d, gtasks, listId, { datesAs: d.settings.tasksDatesAs, newId: store.newId });
    if (r.imported || r.updated || r.removed) store.saveData(d);
    let pushed = 0;
    for (const p of r.pushes) {
      if (p.kind === 'delete') {
        await Google.deleteTask(listId, p.gid);
        const dd = store.loadData();
        dd.gDeleted = (dd.gDeleted || []).filter(x => !(x.list === listId && x.id === p.gid));
        store.saveData(dd);
      } else {
        const res = p.kind === 'insert' ? await Google.insertTask(listId, p.body) : await Google.patchTask(listId, p.gid, p.body);
        const dd = store.loadData();
        const t = dd.tasks.find(x => x.id === p.taskId);
        if (!t) {
          // Deleted here while it was on its way: delete it there too, next round.
          if (p.kind === 'insert') { (dd.gDeleted = dd.gDeleted || []).push({ list: listId, id: res.id }); state.again = true; }
        } else {
          t.gid = res.id || p.gid; t.glist = listId;
          t.gsynced = { title: p.sent.title, notes: p.sent.notes, date: p.sent.date, done: p.sent.done, due: p.sent.due };
          if (t.gDateIsDue && t.date !== null) delete t.gDateIsDue;
          // Changed again here while it was on its way: send that too.
          if (FIELDS.some(f => localValues(t)[f] !== p.sent[f]) || localValues(t).due !== p.sent.due) state.again = true;
        }
        store.saveData(dd);
      }
      pushed++;
    }
    state.status = { at: new Date().toISOString(), ok: true, error: null, imported: r.imported, updated: r.updated,
                     removed: r.removed, pushed, linked: store.loadData().tasks.filter(t => t.glist === listId && t.gid).length };
  } catch (e) {
    state.status = { at: new Date().toISOString(), ok: false, error: e.message };
    if (store.log && !e.needsReconnect) store.log('warn', 'Google Tasks sync failed', e.message);
  } finally {
    state.running = false;
    if (state.again) { state.again = false; if (!state.waiting) soon(300); }
  }
  return status();
}

function start() {
  const t = setInterval(() => { run().catch(() => {}); }, 60 * 1000);
  if (t.unref) t.unref();
  soon(3000);
}

module.exports = { merge, fromGoogle, localValues, stripFooter, googleNotes, dueLine, init, soon, run, start, status };
