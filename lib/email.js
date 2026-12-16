const { signPurpose } = require('./auth');

function appUrl(req) {
  return process.env.APP_URL || (req ? `https://${req.headers.host}` : '');
}

function magicLink(user, req) {
  const t = signPurpose('magic', { userId: user.id, email: user.email }, '7d');
  return `${appUrl(req)}/#acesso?t=${encodeURIComponent(t)}`;
}

const esc = s => String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function sendAccessEmail(user, req, { firstPurchase = true } = {}) {
  const link = magicLink(user, req);
  const first = esc(String(user.name || '').trim().split(' ')[0] || 'criador(a)');
  if (!process.env.RESEND_API_KEY) {
    console.log(`[DEV EMAIL] Link de acesso para ${user.email}: ${link}`);
    return { sent: false };
  }
  const { Resend } = require('resend');
  const resend = new Resend(process.env.RESEND_API_KEY);
  const titulo = firstPurchase ? 'Seu acesso ao Mapa do Criador está liberado' : 'Seu link de acesso ao InfluVerso';
  await resend.emails.send({
    from: process.env.EMAIL_FROM || 'InfluVerso <onboarding@resend.dev>',
    to: user.email,
    subject: titulo,
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:28px;border-radius:14px;background:#FFF6F1;color:#2A1418">
<p style="font-weight:900;font-size:20px;margin:0 0 18px">influ<span style="color:#D81F58">/</span>verso</p>
<h2 style="margin:0 0 12px;font-size:22px">Olá, ${first}!</h2>
<p style="line-height:1.6">${firstPurchase ? 'Pagamento aprovado. Seu acesso vitalício ao <b>Mapa do Criador</b> já está liberado.' : 'Use o botão abaixo para entrar na sua conta.'}</p>
<p style="margin:24px 0"><a href="${link}" style="display:inline-block;background:#D81F58;color:#fff;font-weight:700;text-decoration:none;padding:14px 24px;border-radius:10px">Entrar no InfluVerso</a></p>
<p style="font-size:13px;color:#7D5E63;line-height:1.5">O link vale por 7 dias. Depois, é só pedir um novo na tela de login com o seu e-mail. Se quiser, você pode criar uma senha dentro do portal.</p>
${firstPurchase ? '<p style="font-size:13px;color:#7D5E63">Garantia de 7 dias: se não fizer sentido para você, responda este e-mail pedindo o reembolso.</p>' : ''}
</div>`
  });
  return { sent: true };
}

// Lembrete único de checkout abandonado. Sem RESEND_API_KEY não envia e não registra nada.
async function sendCheckoutReminder(lead, req) {
  if (!process.env.RESEND_API_KEY) return { sent: false, skipped: true };
  const link = `${appUrl(req)}/#checkout?r=${encodeURIComponent(lead.token)}`;
  const first = esc(String(lead.name || '').trim().split(' ')[0] || 'criador(a)');
  const { Resend } = require('resend');
  const resend = new Resend(process.env.RESEND_API_KEY);
  await resend.emails.send({
    from: process.env.EMAIL_FROM || 'InfluVerso <onboarding@resend.dev>',
    to: lead.email,
    subject: 'Seu Mapa do Criador ficou esperando',
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:28px;border-radius:14px;background:#FFF6F1;color:#2A1418">
<p style="font-weight:900;font-size:20px;margin:0 0 18px">influ<span style="color:#D81F58">/</span>verso</p>
<h2 style="margin:0 0 12px;font-size:22px">Oi, ${first}!</h2>
<p style="line-height:1.6">Você começou o pedido do <b>Mapa do Criador</b>, mas o pagamento não foi concluído. Se ainda fizer sentido, é só continuar de onde parou: seu nome e e-mail já estão preenchidos.</p>
<p style="margin:24px 0"><a href="${link}" style="display:inline-block;background:#D81F58;color:#fff;font-weight:700;text-decoration:none;padding:14px 24px;border-radius:10px">Continuar meu pedido</a></p>
<p style="font-size:13px;color:#7D5E63;line-height:1.5">Pagamento único, sem mensalidade, com garantia de 7 dias: se não fizer sentido para você, é só pedir o reembolso e devolvemos 100% do valor.</p>
<p style="font-size:13px;color:#7D5E63;line-height:1.5">Se já resolveu ou mudou de ideia, pode ignorar esta mensagem. Não vamos mandar outra.</p>
</div>`
  });
  return { sent: true };
}

module.exports = { sendAccessEmail, sendCheckoutReminder, magicLink, appUrl };
