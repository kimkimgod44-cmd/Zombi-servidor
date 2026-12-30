'use strict';

const DEFAULT_SUPPORT_EMAIL = 'yuki93@muse.ai';
const DEFAULT_BG = 'https://dead-horizon-web.onrender.com/assets/lobby-official.jpg';

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function cleanText(text, max = 300) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function formatDateEs(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('es-MX', {
    timeZone: 'America/Mexico_City',
    day: 'numeric', month: 'long', year: 'numeric',
    hour: 'numeric', minute: '2-digit'
  }).format(date);
}

// Plantilla común segura para Gmail/Outlook: tablas, estilos en línea y
// texto alternativo. El atributo lang="es" evita que Gmail lo detecte en inglés.
function emailLayout({ preheader, eyebrow, title, intro, bodyHtml, cta, note, supportEmail }) {
  const support = escapeHtml(supportEmail || DEFAULT_SUPPORT_EMAIL);
  const button = cta ? `
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 18px 0;">
              <tr><td style="background-color:#ffd453;border-radius:6px;">
                <a href="${escapeHtml(cta.href)}" style="display:inline-block;padding:14px 24px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;letter-spacing:1px;color:#14100a;text-decoration:none;">${escapeHtml(cta.label)}</a>
              </td></tr>
            </table>
            <p style="margin:0 0 18px 0;font-size:13px;line-height:19px;color:#b9c4b5;">Si el botón no funciona, copia y pega este enlace en tu navegador:<br><a href="${escapeHtml(cta.href)}" style="color:#ffd453;word-break:break-all;">${escapeHtml(cta.href)}</a></p>` : '';
  return `<!doctype html>
<html lang="es" xmlns="http://www.w3.org/1999/xhtml">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark">
<title>${escapeHtml(title)} · Dead Horizon</title></head>
<body style="margin:0;padding:0;background-color:#07090b;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#07090b;">
  <tr><td align="center" style="padding:24px 12px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background-color:#10151a;border:1px solid #3a3f35;border-radius:12px;overflow:hidden;">
      <tr><td background="${DEFAULT_BG}" style="background-color:#120406;background-image:url('${DEFAULT_BG}');background-size:cover;background-position:center;padding:34px 28px 26px 28px;">
        <p style="margin:0 0 8px 0;font-family:Arial,Helvetica,sans-serif;font-size:12px;font-weight:bold;letter-spacing:3px;color:#ffd453;">DEAD HORIZON</p>
        <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:12px;letter-spacing:2px;color:#e5ede3;">${escapeHtml(eyebrow)}</p>
      </td></tr>
      <tr><td style="padding:30px 28px 8px 28px;font-family:Arial,Helvetica,sans-serif;color:#eef3ec;">
        <h1 style="margin:0 0 16px 0;font-size:27px;line-height:34px;color:#ffd453;">${escapeHtml(title)}</h1>
        <p style="margin:0 0 16px 0;font-size:16px;line-height:24px;color:#eef3ec;">${intro}</p>
        ${bodyHtml}
        ${button}
        ${note ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 22px 0;background-color:#171d22;border-left:4px solid #ffd453;"><tr><td style="padding:14px 16px;font-size:13px;line-height:20px;color:#cbd5c8;">${note}</td></tr></table>` : ''}
      </td></tr>
      <tr><td style="padding:18px 28px 26px 28px;border-top:1px solid #2b332d;font-family:Arial,Helvetica,sans-serif;">
        <p style="margin:0 0 6px 0;font-size:13px;line-height:19px;color:#aeb9ab;">¿Necesitas ayuda? Escríbenos a <a href="mailto:${support}" style="color:#ffd453;">${support}</a>.</p>
        <p style="margin:0;font-size:12px;line-height:18px;color:#7f8b7d;">Equipo de Dead Horizon · Este es un correo automático de tu cuenta.</p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}

function verificationEmail({ username, link, supportEmail } = {}) {
  const nick = cleanText(username, 60) || 'superviviente';
  const safeLink = String(link || '');
  const subject = `Verifica tu cuenta de Dead Horizon, ${nick}`;
  const text = [
    `Hola, ${nick}:`, '',
    'Tu cuenta de Dead Horizon ya quedó registrada. Solo falta verificar este correo para activarla y proteger tu progreso.',
    '', 'Verifica tu cuenta abriendo este enlace:', safeLink, '',
    'El enlace caduca en 24 horas y solo puede usarse una vez. Si caduca, intenta iniciar sesión en el juego para recibir uno nuevo.',
    'Si no creaste esta cuenta, ignora este correo: nadie podrá entrar sin verificarla.',
    'Nunca compartas este enlace ni tu contraseña. El equipo de Dead Horizon nunca te pedirá tu contraseña por correo.',
    '', `¿Necesitas ayuda? Escríbenos a ${supportEmail || DEFAULT_SUPPORT_EMAIL}.`,
    '', 'Buena suerte, superviviente.', 'Equipo de Dead Horizon'
  ].join('\n');
  const html = emailLayout({
    preheader: 'Activa tu cuenta de Dead Horizon. El enlace caduca en 24 horas.',
    eyebrow: 'VERIFICACIÓN DE CUENTA',
    title: `Verifica tu cuenta, ${nick}`,
    intro: 'Tu registro ya quedó listo. Solo falta confirmar que este correo es tuyo para activar tu cuenta y proteger tu progreso.',
    bodyHtml: `<p style="margin:0 0 14px 0;font-size:15px;line-height:23px;color:#dbe4d8;">Pulsa el botón para terminar. Después podrás iniciar sesión y entrar al apocalipsis con tu personaje, tu inventario y tu avance guardados en tu cuenta.</p>`,
    cta: { href: safeLink, label: 'VERIFICAR MI CUENTA' },
    note: '<b style="color:#ffd453;">Importante:</b> el enlace caduca en <b>24 horas</b> y solo puede usarse una vez. Si caduca, intenta iniciar sesión en el juego para recibir uno nuevo.<br><br>Si no creaste esta cuenta, ignora este correo. Nunca compartas este enlace ni tu contraseña; el equipo de Dead Horizon nunca te pedirá tu contraseña por correo.',
    supportEmail
  });
  return { subject, html, text };
}

function accountRestrictionEmail({ username, kind, reason, until, supportEmail } = {}) {
  const nick = cleanText(username, 60) || 'superviviente';
  const suspended = kind === 'suspend';
  const cleanReason = cleanText(reason, 240);
  const untilText = suspended ? formatDateEs(until) : '';
  const title = suspended ? 'Tu cuenta fue suspendida temporalmente' : 'Tu cuenta fue baneada';
  const subject = `${title} · Dead Horizon`;
  const duration = suspended
    ? (untilText ? `La suspensión termina el ${untilText} (hora del centro de México). Después de esa fecha podrás volver a iniciar sesión, siempre que no exista otra sanción activa.` : 'La suspensión es temporal. Cuando termine, podrás volver a iniciar sesión, siempre que no exista otra sanción activa.')
    : 'El baneo es permanente: la cuenta no podrá volver a entrar al juego ni usar sus servicios, salvo que una revisión del equipo determine que se trató de un error.';
  const reasonText = cleanReason ? `Motivo registrado: ${cleanReason}.` : 'La medida se aplicó después de revisar la actividad de la cuenta y detectar un incumplimiento de las reglas de Dead Horizon.';
  const appeal = `Si consideras que se trata de un error, responde a este correo o escribe a ${supportEmail || DEFAULT_SUPPORT_EMAIL} con tu apodo, tu ID de jugador si lo recuerdas y una explicación breve de lo ocurrido. No envíes tu contraseña. El equipo revisará el caso; enviar una apelación no garantiza que la sanción se retire.`;
  const text = [
    `Hola, ${nick}:`, '',
    suspended
      ? 'Te escribimos para informarte que tu cuenta de Dead Horizon ha sido suspendida temporalmente por incumplir las reglas del juego.'
      : 'Te escribimos para informarte que tu cuenta de Dead Horizon ha sido baneada por incumplir las reglas del juego.',
    '', reasonText, '', duration, '',
    'Mientras la sanción esté activa no podrás iniciar sesión, entrar a partidas ni usar los servicios conectados a esta cuenta. Tu progreso no se borra por este aviso, pero permanecerá inaccesible mientras dure la restricción.',
    '', appeal, '',
    'Te pedimos no crear cuentas alternas para evadir la sanción, porque eso puede extenderla o convertirla en un baneo permanente.',
    '', 'Equipo de Dead Horizon'
  ].join('\n');
  const html = emailLayout({
    preheader: suspended ? 'Información importante sobre la suspensión temporal de tu cuenta.' : 'Información importante sobre el baneo de tu cuenta.',
    eyebrow: suspended ? 'SUSPENSIÓN DE CUENTA' : 'BANEO DE CUENTA',
    title,
    intro: `Hola, <b>${escapeHtml(nick)}</b>. Te escribimos para informarte que tu cuenta de Dead Horizon ${suspended ? 'ha sido <b>suspendida temporalmente</b>' : 'ha sido <b>baneada</b>'} por incumplir las reglas del juego.`,
    bodyHtml: `
      <p style="margin:0 0 14px 0;font-size:15px;line-height:23px;color:#dbe4d8;">${escapeHtml(reasonText)}</p>
      <p style="margin:0 0 14px 0;font-size:15px;line-height:23px;color:#dbe4d8;">${escapeHtml(duration)}</p>
      <p style="margin:0 0 14px 0;font-size:15px;line-height:23px;color:#dbe4d8;">Mientras la sanción esté activa no podrás iniciar sesión, entrar a partidas ni usar los servicios conectados a esta cuenta. Tu progreso no se borra por este aviso, pero permanecerá inaccesible mientras dure la restricción.</p>
      <p style="margin:0 0 14px 0;font-size:15px;line-height:23px;color:#dbe4d8;">${escapeHtml(appeal)}</p>`,
    note: 'Te pedimos no crear cuentas alternas para evadir la sanción, porque eso puede extenderla o convertirla en un baneo permanente. Nunca envíes tu contraseña al apelar.',
    supportEmail
  });
  return { subject, html, text };
}

function restrictionLoginMessage(user, now = Date.now()) {
  if (user?.banned) {
    return 'Tu cuenta fue baneada por incumplir las reglas de Dead Horizon. No puedes iniciar sesión ni usar los servicios del juego. Revisa el correo de tu cuenta para ver la información completa y cómo apelar si crees que es un error.';
  }
  const until = user?.suspended_until ? new Date(user.suspended_until).getTime() : 0;
  if (until > now) {
    const when = formatDateEs(until);
    return `Tu cuenta está suspendida temporalmente por incumplir las reglas de Dead Horizon${when ? ` hasta el ${when} (hora del centro de México)` : ''}. Revisa el correo de tu cuenta para ver la información completa y cómo apelar si crees que es un error.`;
  }
  return '';
}

module.exports = {
  DEFAULT_SUPPORT_EMAIL,
  escapeHtml,
  formatDateEs,
  verificationEmail,
  accountRestrictionEmail,
  restrictionLoginMessage
};
