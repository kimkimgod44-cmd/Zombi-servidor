// No permitir que el servidor firme sesiones con una clave pública o débil.
function requireJwtSecret(value) {
  if (typeof value !== 'string' || value.trim().length < 32) {
    throw new Error('JWT_SECRET debe configurarse con al menos 32 caracteres aleatorios.');
  }
  return value;
}

module.exports = { requireJwtSecret };
