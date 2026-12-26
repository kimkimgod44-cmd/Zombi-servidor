'use strict';

function duplicateFriendRequestMessage(row, requesterId) {
  const senderId = Number(row && row.from_user_id);
  const currentId = Number(requesterId);
  if (!Number.isSafeInteger(senderId) || senderId <= 0 || !Number.isSafeInteger(currentId) || currentId <= 0) {
    throw new TypeError('Invalid friend request identity');
  }
  return senderId === currentId
    ? 'Ya enviaste una solicitud a ese jugador.'
    : 'Ese jugador ya te envió una solicitud.';
}

module.exports = { duplicateFriendRequestMessage };
