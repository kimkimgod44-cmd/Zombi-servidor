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

## Endurecimiento del sprint (diciembre de 2026)

### Límites de frecuencia

El servidor aplica límites por IP y ruta, con respuesta HTTP 429 y cabecera Retry-After:

- API general: 300 solicitudes/minuto por ruta.
- Registro, login y OAuth: 12 solicitudes/15 minutos.
- Amigos: 30 solicitudes/minuto.
- Guardados y ledger: 90 solicitudes/minuto.
- Economía y recompensas: 30 solicitudes/minuto.
- Telemetría: 60 solicitudes/minuto.

Los límites no sustituyen autenticación, validación ni permisos; esas comprobaciones permanecen activas.

### Guardados en la nube

El UPSERT de cloud_saves compara de forma atómica oleada, bajas, tiempo de juego, distancia y, en caso de empate, fecha de actualización. Un guardado con menor progreso no puede reemplazar otro más avanzado aunque envíe una fecha posterior. Los contadores se validan antes de usarse en SQL.

### Amistades

GET /api/friends devuelve los IDs de jugador asociados a cada extremo de la relación (from_id, to_id) para que el frontend pueda excluir relaciones con IDs provisionales. La ruta sigue requiriendo sesión autenticada.

### Telemetría

POST /api/telemetry solo acepta eventos y categorías allowlisted, además de duraciones acotadas. No persiste en Neon. El cliente solo envía datos si la persona activa explícitamente Enviar diagnósticos anónimos. No se envían nombres de usuario, IDs de cuenta, mensajes ni contenido del juego.

### Despliegue y Neon

1. Render backend Zombi-servidor: rama main, build npm install, start npm start.
   - La API usa el esquema `public` por defecto (`DB_SCHEMA=public`) para conservar las cuentas existentes. Configura `DB_SCHEMA` con otro nombre solo si has creado y verificado expresamente un esquema alternativo; no cambies este valor para intentar reparar un login sin revisar antes dónde están las cuentas.
2. Render frontend dead-horizon-web: rama main, despliegue estático automático.
3. Comprueba GET /api/health y los logs de Render tras una prueba de login/guardado.
4. **No ejecutar migraciones de Neon para estos cambios**: no se añadieron tablas ni índices. Se conservan los datos existentes.
5. No copiar .env, DATABASE_URL, JWT_SECRET ni credenciales a issues, README o chat.

### Pruebas

Ejecuta node --test tests/*.test.cjs en el backend. Los tests cubren límites de frecuencia, validación de guardados y minimización de telemetría. Las pruebas de concurrencia contra Neon y las pruebas de cliente real siguen siendo manuales.
### Salas cooperativas

- La lista pública de salas devuelve modo cooperativo, dificultad, mapa, anfitrión, estado, capacidad y nombres de jugadores.
- Las dificultades aceptadas al crear sala son facil, normal y dificil; los mapas se normalizan con una lista permitida.
- El cliente mide RTT mediante ping/pong cada 15 segundos. El servidor limita esos mensajes por conexión.
- El ping que se muestra en la lista es el RTT del jugador actual al servidor, no una medición individual de cada sala o de cada miembro.
- La elección de nuevo anfitrión tras la salida/desconexión del anfitrión ya existe en la lógica de salas; debe probarse con dos clientes reales.


## Recuperación segura de amistades heredadas

Si existen filas antiguas en `friend_requests` sin `from_user_id` o `to_user_id`, la API nueva no puede asociarlas por nombre ambiguo. Primero ejecuta la vista previa de solo lectura `migrations/20261226_backfill_friend_account_ids_preview.sql` y revisa los conteos elegibles y ambiguos. Después, si los resultados son correctos y existe un respaldo reciente, puedes ejecutar manualmente `migrations/20261226_backfill_friend_account_ids.sql`: solo completa IDs cuando el nombre coincide con una única cuenta y conserva nombres, estados y filas ambiguas. **Ninguno de estos archivos se ejecuta al iniciar el servidor**.
