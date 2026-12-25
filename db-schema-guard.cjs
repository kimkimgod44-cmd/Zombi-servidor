// Validación no destructiva del esquema de cuentas antes de ejecutar migraciones.
const REQUIRED_USERS_COLUMNS = Object.freeze(['id', 'email', 'password_hash', 'username']);

function validateUsersSchema(columns) {
  const names = new Set((columns || []).map((column) =>
    typeof column === 'string' ? column : column && column.column_name
  ));
  const missing = REQUIRED_USERS_COLUMNS.filter((name) => !names.has(name));
  return { compatible: missing.length === 0, missing };
}

module.exports = { REQUIRED_USERS_COLUMNS, validateUsersSchema };
