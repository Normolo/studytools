// Notebooks: the handwritten foolscap pages, logged by volume. Pure logic,
// shared by the page (as a <script>) and the server and tests (as a module).
// No DOM, no I/O.
//
// A volume is one physical stack of pages (name, description, first page
// number, colour, archived). An entry is one page or range of pages in a
// volume: `pages` as written ("126 - 129", "163", "Appendix A"), a unit code
// (MAT1211: it links the entry to the subject with that module code), a
// title, notes, tags, and optionally the id of the study task it was written
// for. Entries live in their own list, each naming its volume.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Notebooks = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const COLOURS = 6;   // the subject colours: accent, accent-2, good, yellow, cyan, warn

  // "126 - 129", "45–48", "163" -> [lo, hi]; anything else (Appendix A) -> null.
  function pageRange(s) {
    const t = String(s == null ? '' : s).trim();
    let m = /^(\d{1,6})\s*[-–—]\s*(\d{1,6})$/.exec(t);
    if (m) { const a = +m[1], b = +m[2]; return a <= b ? [a, b] : [b, a]; }
    m = /^(\d{1,6})$/.exec(t);
    return m ? [+m[1], +m[1]] : null;
  }
  function fmtPages(s) {
    const r = pageRange(s);
    if (!r) return String(s || '').trim();
    return r[0] === r[1] ? `p.${r[0]}` : `p.${r[0]}–${r[1]}`;
  }
  function pageCount(s) { const r = pageRange(s); return r ? r[1] - r[0] + 1 : 0; }
  const firstPage = e => { const r = pageRange(e.pages); return r ? r[0] : Infinity; };
  const byPage = (a, b) => firstPage(a) - firstPage(b) || String(a.pages).localeCompare(String(b.pages));

  const str = (v, max, what) => {
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw new Error(`${what} must be text`);
    return v.trim().slice(0, max);
  };

  function sanitizeVolume(input, prev) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('A volume must be an object');
    const has = k => Object.prototype.hasOwnProperty.call(input, k);
    const v = prev ? { ...prev } : { name: '', desc: '', startPage: 1, colour: 0, archived: false };
    if (has('name')) v.name = str(input.name, 80, 'The name');
    if (!v.name) throw new Error('A volume needs a name');
    if (has('desc')) v.desc = str(input.desc, 200, 'The description');
    if (has('startPage')) {
      if (input.startPage === null || input.startPage === '') v.startPage = null;
      else if (Number.isInteger(input.startPage) && input.startPage >= 0 && input.startPage <= 999999) v.startPage = input.startPage;
      else throw new Error('The first page must be a whole number');
    }
    if (has('colour')) {
      if (!Number.isInteger(input.colour) || input.colour < 0 || input.colour >= COLOURS) throw new Error('No such colour');
      v.colour = input.colour;
    }
    if (has('archived')) v.archived = input.archived === true;
    if (has('group')) { const g = str(input.group, 60, 'The group'); if (g) v.group = g; else delete v.group; }
    return v;
  }

  function cleanTags(v) {
    const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
    const out = [];
    for (const t of list) {
      if (typeof t !== 'string') continue;
      const s = t.trim().slice(0, 40);
      if (s && !out.some(x => x.toLowerCase() === s.toLowerCase())) out.push(s);
    }
    return out.slice(0, 20);
  }
  const cleanUnit = v => str(v, 20, 'The unit code').toUpperCase().replace(/\s+/g, '');

  function sanitizeEntry(input, prev) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('A page entry must be an object');
    const has = k => Object.prototype.hasOwnProperty.call(input, k);
    const e = prev ? { ...prev } : { volume: null, pages: '', unit: '', title: '', body: '', tags: [], task: null };
    if (has('volume')) { if (typeof input.volume !== 'string' || !input.volume) throw new Error('Pick a volume'); e.volume = input.volume; }
    if (!e.volume) throw new Error('Pick a volume');
    if (has('pages')) e.pages = str(input.pages, 40, 'The pages');
    if (!e.pages) throw new Error('Say which page or pages, like 126 - 129');
    if (has('unit')) e.unit = cleanUnit(input.unit);
    if (has('title')) e.title = str(input.title, 200, 'The title');
    if (!e.title) throw new Error('A page entry needs a title');
    if (has('body')) e.body = str(input.body, 8000, 'The notes');
    if (has('tags')) e.tags = cleanTags(input.tags);
    if (has('task')) {
      if (input.task === null || input.task === '') e.task = null;
      else if (typeof input.task === 'string' && input.task.length <= 60) e.task = input.task;
      else throw new Error('No such task');
    }
    return e;
  }

  // The pages a volume's entries cover: { lo, hi, pages } (null without numbers).
  function span(entries) {
    const r = entries.map(e => pageRange(e.pages)).filter(Boolean);
    if (!r.length) return null;
    const lo = Math.min(...r.map(x => x[0])), hi = Math.max(...r.map(x => x[1]));
    return { lo, hi, pages: hi - lo + 1 };
  }
  const entriesIn = (vol, entries) => entries.filter(e => e.volume === vol.id).sort(byPage);

  // The first page after the last one logged in the volume (or its first page).
  function nextFreePage(vol, entries) {
    const s = span(entriesIn(vol, entries));
    if (s) return s.hi + 1;
    return Number.isInteger(vol.startPage) ? vol.startPage : 1;
  }

  // Page numbers skipped between the volume's first page and its last entry:
  // [[from, to], ...], at most `max`.
  function gaps(vol, entries, max) {
    const rs = entriesIn(vol, entries).map(e => pageRange(e.pages)).filter(Boolean).sort((a, b) => a[0] - b[0]);
    const out = [];
    if (!rs.length) return out;
    let next = Number.isInteger(vol.startPage) ? Math.min(vol.startPage, rs[0][0]) : rs[0][0];
    for (const [a, b] of rs) {
      if (a > next) out.push([next, a - 1]);
      next = Math.max(next, b + 1);
    }
    return out.slice(0, max || 50);
  }

  // Duplicate pages: entries in the same volume whose ranges overlap this one.
  function overlaps(entry, entries) {
    const r = pageRange(entry.pages);
    if (!r) return [];
    return entries.filter(e => e.id !== entry.id && e.volume === entry.volume && (() => {
      const q = pageRange(e.pages); return q && q[0] <= r[1] && r[0] <= q[1];
    })());
  }

  // Every word of the query in the page numbers, unit, title, notes or tags.
  function matches(e, query) {
    const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    const r = pageRange(e.pages);
    const text = [e.unit, e.title, e.body, ...(e.tags || [])].join(' ').toLowerCase();
    return words.every(w => {
      // A number: a page in the range, or that number as a whole word (2024, not 328 for 3).
      if (/^p?\.?\d+$/.test(w)) {
        const n = w.replace(/\D/g, '');
        if (r && +n >= r[0] && +n <= r[1]) return true;
        if (!r && String(e.pages).toLowerCase().includes(n)) return true;
        return new RegExp('(^|\\D)' + n + '(\\D|$)').test(text);
      }
      return text.includes(w) || String(e.pages).toLowerCase().includes(w);
    });
  }
  function search(entries, query, opts) {
    const o = opts || {};
    return entries.filter(e => (!o.unit || e.unit === o.unit) && (!o.tag || (e.tags || []).some(t => t.toLowerCase() === o.tag.toLowerCase()))
      && (!o.volume || e.volume === o.volume) && matches(e, query));
  }

  // The tags used, most used first.
  // Tags differing only in case count as one, shown in their most used spelling.
  function tagCounts(entries) {
    const n = new Map();
    for (const e of entries) for (const t of e.tags || []) {
      const k = t.toLowerCase(), x = n.get(k) || { n: 0, sp: {} };
      x.n++; x.sp[t] = (x.sp[t] || 0) + 1; n.set(k, x);
    }
    return [...n.values()].map(x => ({ tag: Object.keys(x.sp).sort((a, b) => x.sp[b] - x.sp[a] || a.localeCompare(b))[0], n: x.n }))
      .sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag));
  }

  // How many different pages the entries cover: a page logged twice counts once.
  function pagesCovered(entries) {
    const by = new Map();
    for (const e of entries) {
      const r = pageRange(e.pages); if (!r) continue;
      if (!by.has(e.volume)) by.set(e.volume, []);
      by.get(e.volume).push(r);
    }
    let n = 0;
    for (const rs of by.values()) {
      let end = -1;
      for (const [a, b] of rs.sort((x, y) => x[0] - y[0])) {
        if (b > end) { n += b - Math.max(a, end + 1) + 1; end = b; }
      }
    }
    return n;
  }

  // The tags that say what kind of work an entry is: "excercises (ai)" counts
  // as "excercises", and a tag that only repeats the unit (maths on MATHS) is left out.
  function kindTags(e) {
    const unit = String(e.unit || '').toLowerCase(), out = [];
    for (const t of e.tags || []) {
      const s = t.replace(/\s*\([^)]*\)\s*/g, ' ').trim() || t, k = s.toLowerCase();
      if (k !== unit && !out.some(x => x.toLowerCase() === k)) out.push(s);
    }
    return out;
  }

  // Everything the Statistics view shows. The pages of a unit are split into
  // `parts`: one number for each of the `tags` (the most used ones), then the
  // rest. A page counts once, under the most used of its tags, so the parts add
  // up to the unit's pages. Entries without a unit code are the row with unit ''.
  function stats(volumes, entries, opts) {
    const o = opts || {}, maxTags = o.tags || 3, maxRecent = o.recent || 10;
    const tags = tagCounts(entries.map(e => ({ tags: kindTags(e) }))).slice(0, maxTags);
    const rank = e => {
      const has = kindTags(e).map(t => t.toLowerCase());
      const i = tags.findIndex(t => has.includes(t.tag.toLowerCase()));
      return i < 0 ? tags.length : i;
    };
    const vols = volumes.map(v => {
      const es = entriesIn(v, entries), s = span(es), pages = pagesCovered(es);
      return { id: v.id, entries: es.length, pages, span: s, skipped: s ? s.pages - pages : 0,
               units: [...new Set(es.map(e => e.unit).filter(Boolean))] };
    });
    const units = [...new Set(entries.map(e => e.unit || ''))].map(unit => {
      const es = entries.filter(e => (e.unit || '') === unit), parts = [];
      let before = 0;
      for (let k = 0; k <= tags.length; k++) {
        const upTo = pagesCovered(es.filter(e => rank(e) <= k));
        parts.push(upTo - before); before = upTo;
      }
      return { unit, entries: es.length, pages: before, parts, span: span(es),
               volumes: volumes.filter(v => es.some(e => e.volume === v.id)).map(v => v.id) };
    }).sort((a, b) => !a.unit - !b.unit || b.entries - a.entries || b.pages - a.pages || a.unit.localeCompare(b.unit));
    const pages = pagesCovered(entries);
    const when = e => Date.parse(e.createdAt) || 0;
    return {
      tags, volumes: vols, units, entries: entries.length, pages, span: span(entries),
      noUnit: entries.filter(e => !e.unit).length,
      // Pages with entries of two units: counted under both units, once in `pages`.
      shared: units.reduce((n, u) => n + u.pages, 0) - pages,
      largest: vols.filter(v => v.entries).sort((a, b) => b.entries - a.entries || b.pages - a.pages)[0] || null,
      recent: entries.slice().sort((a, b) => when(b) - when(a)).slice(0, maxRecent),
    };
  }

  // The subject an entry belongs to: the one whose module code is its unit.
  function subjectFor(e, subjects) { return e.unit ? subjects.find(s => s.code && s.code === e.unit) || null : null; }
  function entriesForSubject(s, entries) { return s && s.code ? entries.filter(e => e.unit === s.code).sort(byPage) : []; }

  // "#5c7cfa" (the old app's colours) -> the nearest of the six colours, by hue.
  function colourOf(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return 0;
    const n = parseInt(m[1], 16), r = (n >> 16) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mx - mn < 0.08) return 0;
    let h;
    if (mx === r) h = ((g - b) / (mx - mn)) % 6; else if (mx === g) h = (b - r) / (mx - mn) + 2; else h = (r - g) / (mx - mn) + 4;
    h = (h * 60 + 360) % 360;
    if (h < 35 || h >= 345) return 5;   // red, orange: warn
    if (h < 70) return 3;               // yellow
    if (h < 160) return 2;              // green
    if (h < 200) return 4;              // cyan, teal
    if (h < 245) return 0;              // blue: accent
    return 1;                           // purple, pink: accent-2
  }

  // A Foolscap Volumes file ({ volumes: [{ name, desc, startPage, color,
  // archived, pages: [...] }] }) -> new volumes and entries. A volume with the
  // same name (and group) as one already here takes the new entries into it,
  // and an entry already there (same pages and title) is skipped, so the same
  // file can be imported twice. `opts`: { archived, group, newId }.
  function importFoolscap(file, have, opts) {
    const o = opts || {};
    if (!file || typeof file !== 'object' || !Array.isArray(file.volumes)) throw new Error('This is not a Foolscap Volumes file: it has no "volumes" list');
    const newId = o.newId || (() => Date.now().toString(36) + Math.random().toString(36).slice(2, 7));
    const group = typeof o.group === 'string' && o.group.trim() ? o.group.trim().slice(0, 60) : undefined;
    const volumes = [], entries = [];
    const res = { volumes, entries, newVolumes: 0, added: 0, skipped: 0 };
    const allVols = (have.volumes || []).slice();
    const allEntries = (have.entries || []).slice();
    for (const fv of file.volumes.slice(0, 500)) {
      if (!fv || typeof fv !== 'object') continue;
      const name = String(fv.name || '').trim().slice(0, 80) || 'Volume';
      let vol = allVols.find(v => v.name.toLowerCase() === name.toLowerCase() && (v.group || '') === (group || ''));
      if (!vol) {
        vol = sanitizeVolume({ name, desc: typeof fv.desc === 'string' ? fv.desc : '',
          startPage: Number.isInteger(fv.startPage) && fv.startPage >= 0 ? fv.startPage : null,
          colour: colourOf(fv.color), archived: o.archived === true || fv.archived === true, ...(group ? { group } : {}) });
        vol = { id: newId(), ...vol };
        volumes.push(vol); allVols.push(vol); res.newVolumes++;
      }
      for (const fp of Array.isArray(fv.pages) ? fv.pages.slice(0, 5000) : []) {
        if (!fp || typeof fp !== 'object') continue;
        let e;
        try {
          e = sanitizeEntry({ volume: vol.id, pages: String(fp.pageNum == null ? '' : fp.pageNum), unit: typeof fp.unit === 'string' ? fp.unit : '',
            title: typeof fp.title === 'string' && fp.title.trim() ? fp.title : '(untitled)', body: typeof fp.body === 'string' ? fp.body : '',
            tags: fp.tags, task: null });
        } catch { res.skipped++; continue; }
        if (allEntries.some(x => x.volume === vol.id && fmtPages(x.pages) === fmtPages(e.pages) && x.title.toLowerCase() === e.title.toLowerCase())) { res.skipped++; continue; }
        const when = s => (typeof s === 'string' && !isNaN(Date.parse(s)) ? new Date(s).toISOString() : null);
        const created = when(fp.createdAt) || when(fp.updatedAt) || new Date().toISOString();
        const out = { id: newId(), ...e, createdAt: created, updatedAt: when(fp.updatedAt) || created };
        entries.push(out); allEntries.push(out); res.added++;
      }
    }
    return res;
  }

  return { COLOURS, pageRange, fmtPages, pageCount, byPage, sanitizeVolume, sanitizeEntry, cleanTags, span, entriesIn,
           nextFreePage, gaps, overlaps, matches, search, tagCounts, pagesCovered, stats, subjectFor, entriesForSubject, colourOf, importFoolscap };
});
