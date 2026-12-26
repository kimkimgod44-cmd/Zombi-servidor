'use strict';

async function listFriendRelations(pool, accountId) {
  const userId = Number(accountId);
  if (!pool || !Number.isSafeInteger(userId) || userId <= 0) {
    throw new TypeError('Invalid friend account ID');
  }
  const result = await pool.query(
    `SELECT COALESCE(sender.username, fr.from_name) AS from_name,
            COALESCE(recipient.username, fr.to_name) AS to_name,
            COALESCE(sender.player_id, '') AS from_id,
            COALESCE(recipient.player_id, '') AS to_id,
            fr.status
     FROM friend_requests fr
     LEFT JOIN users sender ON sender.id = fr.from_user_id
     LEFT JOIN users recipient ON recipient.id = fr.to_user_id
     WHERE fr.from_user_id = $1 OR fr.to_user_id = $1
     ORDER BY fr.created_at DESC LIMIT 200`,
    [userId]
  );
  return result.rows;
}

module.exports = { listFriendRelations };
