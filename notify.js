'use strict';
// Which notifications are due right now. Pure: the server's scheduler calls
// it every half minute with the data, the time zone of the devices and the
// keys of what was already sent, and sends what comes back.
//
//   morning  at notifyMorning: what is planned today and tomorrow, deadlines
//            today and tomorrow, the next exam within two weeks
//   before   notifyBefore minutes before each planned session
//   evening  at notifyEvening: today's sessions not marked done
//
// Each notice has a key (sent once), and is only sent within its window, so
// a restart neither repeats one nor sends a stale one hours late.

const P = require('./planner.js');

const MORNING_WINDOW = 90;   // minutes after the set time a missed morning notice may still go
const EVENING_WINDOW = 60;

// The date (YYYY-MM-DD) and minutes after midnight at `now` in time zone `tz`.
function localNow(now, tz) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  } catch {
    parts = new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  }
  const g = t => parts.find(p => p.type === t).value;
  return { date: `${g('year')}-${g('month')}-${g('day')}`, min: Number(g('hour')) * 60 + Number(g('minute')) };
}

function inQuiet(min, s) {
  const a = s.quietFrom, b = s.quietTo;
  if (!Number.isInteger(a) || !Number.isInteger(b) || a === b) return false;
  return a < b ? min >= a && min < b : min >= a || min < b;
}

const open = t => !t.done;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function dueWords(today, due) {
  const n = P.daysBetween(today, due);
  if (n < 0) return `${-n} day${n === -1 ? '' : 's'} ago`;
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  return `${DAYS[new Date(due + 'T12:00:00Z').getUTCDay()]} ${Number(due.slice(8))}`;
}
const byStart = (a, b) => (a.start ?? 9999) - (b.start ?? 9999) || String(a.title).localeCompare(String(b.title));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
function sessionLine(t) { return (Number.isInteger(t.start) ? P.fmtTime(t.start) + ' ' : '') + t.title; }
function dayLine(label, list) {
  if (!list.length) return `${label}: nothing planned`;
  const mins = list.reduce((s, t) => s + (t.minutes || 0), 0);
  const shown = list.slice(0, 4).map(sessionLine).join(', ');
  return `${label} (${P.fmtLength(mins)}): ${shown}${list.length > 4 ? `, +${list.length - 4} more` : ''}`;
}

// Is the morning notice due and still to send? Then the server fetches the
// exams first (they come from Google Calendar).
function morningDue(now, tz, s, sent) {
  if (!Number.isInteger(s.notifyMorning)) return false;
  const l = localNow(now, tz);
  return l.min >= s.notifyMorning && l.min < s.notifyMorning + MORNING_WINDOW && !sent['morning:' + l.date];
}

function morningNotice(today, tasks, exams, s) {
  const tomorrow = P.addDays(today, 1);
  const on = d => tasks.filter(t => open(t) && t.date === d).sort(byStart);
  const t0 = on(today), t1 = on(tomorrow);
  const lines = [dayLine('Today', t0), dayLine('Tomorrow', t1)];
  if (s.notifyDeadlines !== false) {
    const dueToday = tasks.filter(t => open(t) && t.due === today).map(t => t.title);
    const dueTomorrow = tasks.filter(t => open(t) && t.due === tomorrow).map(t => t.title);
    if (dueToday.length) lines.push(`⚑ Due today: ${dueToday.join(', ')}`);
    if (dueTomorrow.length) lines.push(`⚑ Due tomorrow: ${dueTomorrow.join(', ')}`);
  }
  if (s.notifyExams !== false && exams && exams.length) {
    const next = exams.filter(e => e.date >= today && P.daysBetween(today, e.date) <= 14)
      .sort((a, b) => a.date.localeCompare(b.date))[0];
    if (next) {
      const n = P.daysBetween(today, next.date);
      lines.push(`★ ${next.name ? next.name + ' exam' : next.title} ${n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`}`);
    }
  }
  const title = t0.length ? `Today: ${plural(t0.length, 'session', 'sessions')}, ${P.fmtLength(t0.reduce((x, t) => x + (t.minutes || 0), 0))}`
    : 'Nothing planned today';
  return { key: 'morning:' + today, title, body: lines.join('\n'), url: '/#today', tag: 'morning', badge: t0.length, ttl: 4 * 3600 };
}

// Everything due now except the morning notice's exams, which come in `exams`.
function dueNotices({ now, tz, settings: s, tasks, exams, sent }) {
  const l = localNow(now, tz);
  const out = [];
  sent = sent || {};
  if (morningDue(now, tz, s, sent)) out.push(morningNotice(l.date, tasks, exams, s));
  if (Number.isInteger(s.notifyBefore)) {
    for (const t of tasks) {
      if (!open(t) || t.date !== l.date || !Number.isInteger(t.start)) continue;
      const key = `before:${t.id}:${t.date}:${t.start}`;
      if (sent[key] || l.min < t.start - s.notifyBefore || l.min >= t.start) continue;
      const bits = [P.fmtLength(t.minutes || 0)];
      if (t.due) bits.push('⚑ due ' + dueWords(l.date, t.due));
      out.push({ key, title: `${t.title} at ${P.fmtTime(t.start)}`, body: bits.join(' · '), url: '/#week',
                 tag: 'session', urgency: 'high', ttl: 15 * 60 });
    }
  }
  if (Number.isInteger(s.notifyEvening) && l.min >= s.notifyEvening && l.min < s.notifyEvening + EVENING_WINDOW
      && !sent['evening:' + l.date]) {
    const left = tasks.filter(t => open(t) && t.date === l.date).sort(byStart);
    if (left.length) {
      out.push({ key: 'evening:' + l.date, title: `${plural(left.length, 'session', 'sessions')} today not marked done`,
                 body: left.slice(0, 5).map(t => t.title).join(', ') + '\nOpen Studytools to tick them off or replan.',
                 url: '/#today', tag: 'evening', badge: left.length, ttl: 3 * 3600 });
    } else {
      out.push({ key: 'evening:' + l.date, skip: true });   // nothing to say: remember it was checked
    }
  }
  // Quiet hours: nothing is sent, and it is not sent later either.
  if (inQuiet(l.min, s)) for (const n of out) n.skip = true;
  return out;
}

module.exports = { localNow, inQuiet, morningDue, morningNotice, dueNotices };
