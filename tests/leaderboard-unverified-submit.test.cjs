'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const start = server.indexOf("app.post('/api/leaderboard/submit'");
const end = server.indexOf("// Guardado y carga en la nube", start);
const route = server.slice(start, end);

test('leaderboard refuses to persist client-submitted match statistics', () => {
  assert.notEqual(start, -1, 'leaderboard submission route exists');
  assert.notEqual(end, -1, 'route boundary exists');
  assert.match(route, /requireAuth\(req, res\)/);
  assert.match(route, /validateLeaderboardSubmission\(req\.body\)/);
  assert.match(route, /res\.status\(202\)/);
  assert.match(route, /pendingServerValidation: true/);
  assert.doesNotMatch(route, /INSERT\s+INTO\s+global_leaderboard/i);
  assert.doesNotMatch(route, /pool\.query\s*\(/);
});


test('global leaderboard never publishes historical client-only scores', () => {
  const start = server.indexOf("app.get('/api/leaderboard'");
  const end = server.indexOf("// Guardar puntaje en el ranking", start);
  const route = server.slice(start, end);
  assert.notEqual(start, -1, 'leaderboard read route exists');
  assert.notEqual(end, -1, 'leaderboard route boundary exists');
  assert.match(route, /leaderboard:\s*\[\]/);
  assert.match(route, /verified:\s*false/);
  assert.match(route, /pendingServerValidation:\s*true/);
  assert.doesNotMatch(route, /SELECT\s+.*global_leaderboard/i);
  assert.doesNotMatch(route, /pool\.query\s*\(/);
});
