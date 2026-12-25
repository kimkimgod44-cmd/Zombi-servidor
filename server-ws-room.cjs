'use strict';

function checkRoomAdmission(entries, candidate = {}, maxMembers = 8) {
  const socket = candidate.socket || null;
  const accountId = Number(candidate.accountId);
  const authenticated = candidate.authenticated === true &&
    Number.isSafeInteger(accountId) && accountId > 0;
  let count = 0;
  for (const entry of entries || []) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [memberSocket, member] = entry;
    if (!memberSocket || !member || memberSocket === socket) continue;
    count += 1;
    if (authenticated && member.authenticated === true &&
        Number(member.accountId) === accountId) {
      return { allowed: false, reason: 'duplicate_account' };
    }
  }
  if (count >= maxMembers) return { allowed: false, reason: 'full' };
  return { allowed: true, reason: null };
}

module.exports = { checkRoomAdmission };
