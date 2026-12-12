import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { CLOUD_ROUTES, DATA_CENTER_ONLY, NON_ROUTE_SCOPES } from '../src/route-scopes.js';

const SRC = new URL('../src/', import.meta.url);
// dc-exporter.js is the Data Center export script: every route in it is a Data Center route.
const sources = readdirSync(SRC, { withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith('.js') && f.name !== 'dc-exporter.js' && f.name !== 'route-scopes.js');
const text = sources.map((f) => readFileSync(new URL(f.name, SRC), 'utf8')).join('\n');

const normalise = (literal) => literal.replace(/\$\{[^}]*\}/g, '{}').replace(/\?.*/, '');
const routesInSource = () => new Set([...text.matchAll(/[`'"](\/rest\/[^`'"]*)[`'"]/g)].map((m) => normalise(m[1])).filter((route) => !route.includes(' ')));

/** Scopes from the manifest. Parsed as plain lines, because the manifest is simple and no YAML parser is a dependency. */
const manifestScopes = () => {
  const lines = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.trim() === 'scopes:');
  const scopes = [];
  for (const line of lines.slice(start + 1)) {
    const m = line.match(/^\s+-\s+(\S+)\s*$/);
    if (!m) break;
    scopes.push(m[1]);
  }
  return scopes;
};

test('every Jira route the code calls has a recorded scope requirement, so a new route cannot slip in unreviewed', () => {
  const known = new Set([...Object.keys(CLOUD_ROUTES), ...Object.keys(DATA_CENTER_ONLY)]);
  assert.deepEqual([...routesInSource()].filter((route) => !known.has(route)), []);
});

test('every recorded route is still called by the code, so the table does not keep rows for routes that are gone', () => {
  const inSource = routesInSource();
  assert.deepEqual(Object.keys({ ...CLOUD_ROUTES, ...DATA_CENTER_ONLY }).filter((route) => !inSource.has(route)), []);
});

test('the manifest declares every scope the routes need', () => {
  const declared = new Set(manifestScopes());
  const missing = Object.entries(CLOUD_ROUTES).flatMap(([route, methods]) => Object.entries(methods).flatMap(([method, scopes]) => scopes.filter((s) => !declared.has(s)).map((s) => `${method} ${route} needs ${s}`)));
  assert.deepEqual(missing, []);
});

test('the manifest declares no scope that no route needs, so the app asks for no more access than it uses', () => {
  const needed = new Set(Object.values(CLOUD_ROUTES).flatMap((methods) => Object.values(methods).flat()));
  assert.deepEqual(manifestScopes().filter((s) => !needed.has(s) && !(s in NON_ROUTE_SCOPES)), []);
});

test('the write and POST routes in the table are really sent with those methods', () => {
  assert.match(text, /method: 'PUT'/);
  assert.match(text, /method: 'POST'/);
  const nonGet = Object.values(CLOUD_ROUTES).flatMap((methods) => Object.keys(methods)).filter((m) => m !== 'GET').sort();
  assert.deepEqual(nonGet, ['POST', 'PUT']);
});
