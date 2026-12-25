'use strict';

async function removeFriendRelation(client, requesterId, targetId) {
  const requester = Number(requesterId);
  const target = Number(targetId);
  if (!client || !Number.isSafeInteger(requester) || requester <= 0 ||
      !Number.isSafeInteger(target) || target <= 0 || requester === target) {
    throw new TypeError('Invalid friend account pair');
  }
  const firstId = Math.min(requester, target);
  const secondId = Math.max(requester, target);
  await client.query('SELECT pg_advisory_xact_lock($1, $2)', [firstId, secondId]);
  return client.query(
    `DELETE FROM friend_requests
     WHERE (from_user_id = $1 AND to_user_id = $2)
        OR (from_user_id = $2 AND to_user_id = $1)
     RETURNING id`,
    [requester, target]
  );
}

module.exports = { removeFriendRelation };
