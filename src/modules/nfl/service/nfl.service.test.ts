/** Pure-mapping tests for the contract service (02-field-mapping.md). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeCursor,
  encodeCursor,
  httpsUrlOrNull,
  kickoffIso,
  rosterDesignation,
  mapPhase,
  mapPosition,
} from './nfl.service.js';

test('mapPosition: groups map to contract positions; K lives under SPEC', () => {
  assert.equal(mapPosition('QB', 'QB'), 'QB');
  assert.equal(mapPosition('DB', 'CB'), 'DB');
  assert.equal(mapPosition('SPEC', 'K'), 'K');
  // punters and linemen are out of contract
  assert.equal(mapPosition('SPEC', 'P'), null);
  assert.equal(mapPosition('OL', 'T'), null);
});

test('rosterDesignation: only the six owner-chosen codes show, with the sources\' own text', () => {
  // Puka Nacua in players.csv on 2026-11-29
  assert.deepEqual(rosterDesignation('SUS', 'Player is suspended from the NFL', 'R/Susp < 1Yr'), {
    rosterStatus: 'SUS',
    rosterStatusDescription: 'Player is suspended from the NFL',
    rosterStatusDetail: 'R/Susp < 1Yr',
  });
  for (const code of ['RES', 'RSR', 'RSN', 'PUP', 'EXE']) {
    assert.equal(rosterDesignation(code, 'x', 'y').rosterStatus, code);
  }
  for (const code of ['ACT', 'DEV', 'CUT', 'INA', null]) {
    assert.deepEqual(rosterDesignation(code, 'x', 'y'), { rosterStatus: null, rosterStatusDescription: null, rosterStatusDetail: null });
  }
});

test('mapPhase: REG stays REG; every playoff type is POST', () => {
  assert.equal(mapPhase('REG'), 'REG');
  for (const playoff of ['WC', 'DIV', 'CON', 'SB']) {
    assert.equal(mapPhase(playoff), 'POST');
  }
});

test('kickoffIso: gameday + Eastern time becomes a UTC instant', () => {
  // 13:00 ET (EST) = 18:00 UTC
  assert.equal(kickoffIso('2026-11-15', '13:00'), '2026-11-15T18:00:00.000Z');
  // a missing time falls back to the 1pm window
  assert.equal(kickoffIso('2026-11-15', null), '2026-11-15T18:00:00.000Z');
});

test('cursor round-trips, including player ids containing dashes', () => {
  const cursor = encodeCursor('00-0031234', 9);
  assert.deepEqual(decodeCursor(cursor), { playerId: '00-0031234', week: 9 });
  // null and malformed cursors both safely restart from the beginning
  assert.deepEqual(decodeCursor(null), { playerId: '', week: 0 });
  assert.deepEqual(decodeCursor('garbage'), { playerId: '', week: 0 });
});

test('httpsUrlOrNull: only https URLs are served as headshots (F04)', () => {
  const url = 'https://static.www.nfl.com/image/private/f_auto,q_auto/league/abc123';
  assert.equal(httpsUrlOrNull(url), url);
  assert.equal(httpsUrlOrNull(null), null);
  assert.equal(httpsUrlOrNull(''), null);
  assert.equal(httpsUrlOrNull('   '), null);
  assert.equal(httpsUrlOrNull('http://static.www.nfl.com/a.png'), null);
  assert.equal(httpsUrlOrNull('javascript:alert(1)'), null);
  assert.equal(httpsUrlOrNull('not a url'), null);
});
