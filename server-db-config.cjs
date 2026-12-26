// PostgreSQL: validar el esquema y mantener verificación TLS.
function normalizeDatabaseUrl(connectionString) {
  if (!connectionString) return connectionString;
  const url = new URL(connectionString);
  url.searchParams.set('sslmode', 'verify-full');
  return url.toString();
}
function createDatabaseConfig(connectionString, schema = 'public', includePublicFallback = true) {
  if (typeof schema !== 'string' || !/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new TypeError('Invalid PostgreSQL schema name');
  }
  return {
    connectionString: normalizeDatabaseUrl(connectionString),
    ssl: connectionString ? { rejectUnauthorized: true } : false,
    options: `-c search_path=${includePublicFallback && schema !== 'public' ? `${schema},public` : schema}`
  };
}
module.exports = { createDatabaseConfig, normalizeDatabaseUrl };
