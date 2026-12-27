'use strict';

async function transferClanLeadership(client, clanId, departingAccountId) {
  if (!client || typeof client.query !== 'function') throw new TypeError('Database client is required');
  const clan = Number(clanId);
  const departing = Number(departingAccountId);
  if (!Number.isSafeInteger(clan) || clan <= 0 ||
      !Number.isSafeInteger(departing) || departing <= 0) {
    throw new TypeError('Clan and account IDs must be positive integers');
  }
  return client.query(
    `UPDATE clans c
     SET leader_id = (
       SELECT m.user_id FROM clan_members m
       WHERE m.clan_id = c.id
       ORDER BY m.joined_at ASC NULLS LAST, m.user_id ASC
       LIMIT 1
     )
     WHERE c.id = $1 AND c.leader_id = $2
       AND EXISTS (SELECT 1 FROM clan_members m WHERE m.clan_id = c.id)`,
    [clan, departing]
  );
}

module.exports = { transferClanLeadership };
