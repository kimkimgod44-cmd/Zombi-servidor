'use strict';

const ALLOWED_MAPS = new Set(['original', 'nexterra', 'isla']);
const ALLOWED_DIFFICULTIES = new Set(['facil', 'normal', 'dificil']);

function normalizeRoomOptions(input = {}) {
  const mapValue = String(input.map || '').trim().toLowerCase();
  const difficultyValue = String(input.difficulty || '').trim().toLowerCase();
  return {
    mode: 'cooperativo',
    map: ALLOWED_MAPS.has(mapValue) ? mapValue : 'original',
    difficulty: ALLOWED_DIFFICULTIES.has(difficultyValue) ? difficultyValue : 'normal'
  };
}

module.exports = { normalizeRoomOptions };
