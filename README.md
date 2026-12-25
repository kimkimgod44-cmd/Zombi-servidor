# Zombi-servidor

Servidor de Dead Horizon: API de cuentas, verificación por correo, guardados, amigos y WebSockets multijugador.

## Inicio local

1. Instala Node.js 22.
2. Copia `.env.example` a `.env` y completa las variables necesarias.
3. Instala dependencias con `npm install`.
4. Inicia con `npm start` o `node server.js`.

## Variables necesarias

- `DATABASE_URL`: conexión a PostgreSQL/Neon.
- `JWT_SECRET`: secreto largo y único para firmar sesiones.
- `APP_URL`: URL pública del servidor; se usa para crear enlaces de verificación.
- `GAME_URL`: URL del juego a la que vuelve la página de verificación.

## Correo de verificación

Configura **una** de estas opciones en Render:

- Recomendado: `RESEND_API_KEY` y, si tienes dominio verificado, `MAIL_FROM`.
- Alternativa: `GMAIL_USER` y `GMAIL_APP_PASSWORD` (SMTP puede estar bloqueado en Render Free).

Sin un proveedor de correo configurado, el registro no puede completar la verificación. No pongas secretos en el repositorio ni los compartas por chat.

## GitHub OAuth (opcional)

Configura `GITHUB_CLIENT_ID` y `GITHUB_CLIENT_SECRET`, con la URL de callback correspondiente al servidor.

## Seguridad

- Mantén `.env` fuera de Git.
- Usa un `JWT_SECRET` distinto para staging y producción.
- No reutilices la base de datos de producción para pruebas.
