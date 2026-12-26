'use strict';

const PLAYER_ID_PATTERN = /^(?:CX-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}|CX-CAR0-LlNA--01)$/;

function isValidPlayerId(value) {
  return typeof value === 'string' && PLAYER_ID_PATTERN.test(value);
}

module.exports = { PLAYER_ID_PATTERN, isValidPlayerId };
