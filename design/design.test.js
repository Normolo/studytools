'use strict';
// The app is on the shared design language (Normolo/design-system, the same
// one the homelab board uses). Run with the rest: node --test
//
// design/sync.js --check fails when a token block (index.html, server.js's
// README page) differs from design/tokens.css, when design/ holds files from
// different releases, when a file has more raw colours (#hex, rgb()) than
// design.json allows, or when anything uses text-transform: uppercase.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const sync = require('./sync.js');

const ROOT = path.join(__dirname, '..');

test('every token block is in step with design/tokens.css', () => {
  const problems = sync.check();
  assert.deepStrictEqual(problems, [], problems.join('\n'));
});

test("the app's colour names are aliases of the shared tokens", () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const aliases = {
    '--bg': '--ds-bg', '--surface': '--ds-surface', '--card': '--ds-card', '--border': '--ds-border',
    '--accent': '--ds-accent', '--accent2': '--ds-accent-2', '--green': '--ds-good', '--red': '--ds-bad',
    '--yellow': '--ds-yellow', '--cyan': '--ds-cyan', '--warn': '--ds-warn', '--text': '--ds-text',
    '--muted': '--ds-muted', '--radius': '--ds-radius', '--font': '--ds-font',
  };
  for (const [name, token] of Object.entries(aliases)) {
    assert.match(html, new RegExp(name + ':\\s*var\\(' + token + '\\)'), name + ' should be var(' + token + ')');
  }
  assert.ok(!/#3ecf8e/i.test(html), 'the retired green #3ecf8e is back: use var(--green) / --ds-good');
});

test('Claude Code is told about the design language', () => {
  assert.match(fs.readFileSync(path.join(ROOT, 'CLAUDE.md'), 'utf8'), /@design\/DESIGN\.md/);
  const settings = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude', 'settings.json'), 'utf8'));
  assert.strictEqual(settings.enabledPlugins['design-language@normolo'], true);
  assert.strictEqual(settings.extraKnownMarketplaces.normolo.source.repo, 'Normolo/design-system');
});

// The rest of DESIGN.md's type rules, which sync.js --check doesn't cover.
const PAGES = ['index.html', 'server.js'].map(f => [f, fs.readFileSync(path.join(ROOT, f), 'utf8')]);
const SCALE = [11, 12, 13, 14, 15, 16, 22];          // --ds-fs-2xs … --ds-fs-xl

test('font sizes come from the type scale', () => {
  for (const [file, text] of PAGES) {
    const off = [...text.matchAll(/font-size\s*:\s*([\d.]+)px|\bfont\s*:[^;"']*?\b([\d.]+)px/g)]
      .map(m => Number(m[1] || m[2])).filter(px => !SCALE.includes(px));
    assert.deepStrictEqual(off, [], file + ': font sizes off the scale (' + SCALE.join(', ') + ' px)');
  }
});

test('no letter-spaced text (only the brand\'s negative tracking)', () => {
  for (const [file, text] of PAGES) {
    const spaced = [...text.matchAll(/letter-spacing\s*:\s*([^;"'}]+)/g)]
      .map(m => m[1].trim()).filter(v => !/^-/.test(v));
    assert.deepStrictEqual(spaced, [], file + ': letter-spacing');
  }
});

// Words that keep their capital mid-label: the app's page names, the services it
// talks to, days and months. Anything else capitalised after the first word of a
// heading, label, button, table head or option is Title Case.
const PROPER = new Set(['Today', 'Tasks', 'Week', 'Planner', 'Subjects', 'Settings', 'Google', 'Calendar',
  'Cloudflare', 'Tailscale', 'Studytools',
  'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
test('labels are sentence case', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const bad = [];
  for (const m of html.matchAll(/<(h[1-4]|label|button|th|option|summary)\b[^>]*>([^<]+)/g)) {
    const words = m[2].replace(/&[a-z]+;/g, ' ').match(/[A-Za-z][\w'’-]*/g) || [];
    const caps = words.slice(1).filter(w => /^[A-Z][a-z]/.test(w) && !PROPER.has(w));
    if (caps.length) bad.push('<' + m[1] + '> ' + m[2].trim());
  }
  assert.deepStrictEqual(bad, [], 'Title Case labels: write them in sentence case');
});
