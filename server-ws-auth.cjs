'use strict';

async function resolveSocketIdentity(token, { verify, findUser }) {
  if (typeof token !== 'string' || !token.trim()) throw new TypeError('Missing session token');
  if (typeof verify !== 'function' || typeof findUser !== 'function') {
    throw new TypeError('Socket identity dependencies are required');
  }
  const payload = verify(token);
  const accountId = Number(payload && payload.id);
  if (!Number.isSafeInteger(accountId) || accountId <= 0) {
    throw new Error('Invalid account identity');
  }
  const user = await findUser(accountId);
  if (!user || Number(user.id) !== accountId) throw new Error('Account no longer exists');
  const username = String(user.username || '').trim();
  if (!username) throw new Error('Account has no valid username');
  return { accountId, username: username.slice(0, 40) };
}

module.exports = { resolveSocketIdentity };
