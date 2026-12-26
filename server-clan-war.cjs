'use strict';

async function listClanMemberAccountIds(pool, accountId) {
  const userId = Number(accountId);
  if (!pool || !Number.isSafeInteger(userId) || userId <= 0) {
    throw new TypeError('Invalid clan account ID');
  }
  const result = await pool.query(
    `SELECT DISTINCT member.user_id
     FROM clan_members owner
     JOIN clan_members member ON member.clan_id = owner.clan_id
     WHERE owner.user_id = $1`,
    [userId]
  );
  return new Set(result.rows
    .map((row) => Number(row.user_id))
    .filter((id) => Number.isSafeInteger(id) && id > 0));
}

function isClanWarRecipient(client, allowedIds, senderSocket, socket) {
  if (!client || socket === senderSocket || !client.authenticated || !(allowedIds instanceof Set)) {
    return false;
  }
  const accountId = Number(client.accountId);
  return Number.isSafeInteger(accountId) && accountId > 0 && allowedIds.has(accountId);
}

module.exports = { listClanMemberAccountIds, isClanWarRecipient };
