const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { prisma } = require('../lib/db');
const { signToken, verifyToken } = require('../lib/auth');

const rateLimits = new Map();
function isRateLimited(key, max) {
  const now = Date.now();
  const rec = rateLimits.get(key);
  if (!rec || now - rec.startedAt > 15 * 60 * 1000) {
    rateLimits.set(key, { startedAt: now, count: 1 });
    return false;
  }
  if (rec.count >= max) return true;
  rec.count += 1;
  return false;
}

function codeMatches(expected, provided) {
  const a = String(expected || '');
  const b = String(provided || '');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

async function sendVerificationEmail(email, name, code) {
  if (!process.env.RESEND_API_KEY) {
    console.log(`[DEV EMAIL] Código para ${email}: ${code}`);
    return { sent: false, devCode: code };
  }
  const { Resend } = require('resend');
  const resend = new Resend(process.env.RESEND_API_KEY);
  await resend.emails.send({
    from: process.env.EMAIL_FROM || 'InfluVerso <onboarding@resend.dev>',
    to: email,
    subject: `${code} é o seu código de acesso ao InfluVerso`,
    html: `<div style="font-family:sans-serif;max-width:480px;margin:auto;padding:24px;border-radius:16px;background:#FFF8FB;color:#1B0B2E"><h2>Olá, ${name}! ✨</h2><p>Use o código abaixo para confirmar seu e-mail no <b>InfluVerso · Mapa do Criador</b>:</p><div style="font-size:32px;font-weight:800;letter-spacing:6px;padding:16px;background:#12081F;color:#D7FF4A;border-radius:12px;text-align:center;margin:20px 0">${code}</div><p style="font-size:13px;color:#6B5A7E">O código expira em 30 minutos.</p></div>`
  });
  return { sent: true };
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const { action } = req.query;

  try {
    if (req.method === 'POST' && action === 'register') {
      const { name, email, password } = req.body || {};
      const cleanEmail = String(email || '').trim().toLowerCase();
      const cleanName = String(name || '').trim();

      if (cleanName.length < 3) return res.status(400).json({ error: 'Digite seu nome completo.' });
      if (!/^\S+@\S+\.\S+$/.test(cleanEmail)) return res.status(400).json({ error: 'E-mail inválido.' });
      if (String(password || '').length < 8) return res.status(400).json({ error: 'A senha precisa ter no mínimo 8 caracteres.' });

      const existing = await prisma.user.findUnique({ where: { email: cleanEmail } });
      if (existing && existing.hasAccess) return res.status(409).json({ error: 'Este e-mail já possui conta ativa. Faça login.' });

      const passwordHash = await bcrypt.hash(password, 10);
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const codeExpiresAt = new Date(Date.now() + 30 * 60 * 1000);

      const user = existing
        ? await prisma.user.update({ where: { email: cleanEmail }, data: { name: cleanName, passwordHash, verificationCode: code, codeExpiresAt, emailVerified: false } })
        : await prisma.user.create({ data: { name: cleanName, email: cleanEmail, passwordHash, verificationCode: code, codeExpiresAt } });

      const mailRes = await sendVerificationEmail(cleanEmail, cleanName.split(' ')[0], code);
      const token = signToken({ userId: user.id, email: user.email });

      return res.status(200).json({
        token,
        user: { id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified, hasAccess: user.hasAccess, hasAiAddon: false },
        devCode: mailRes.devCode || undefined
      });
    }

    if (req.method === 'POST' && action === 'verify') {
      const { email, code } = req.body || {};
      const cleanEmail = String(email || '').trim().toLowerCase();
      const decoded = verifyToken(req);
      if (!decoded || decoded.email !== cleanEmail) return res.status(401).json({ error: 'Não autenticado.' });

      const rateKey = 'verify:' + cleanEmail;
      if (isRateLimited(rateKey, 10)) return res.status(429).json({ error: 'Muitas tentativas. Tente novamente em alguns minutos.' });

      const user = await prisma.user.findUnique({ where: { email: cleanEmail } });
      if (!user) return res.status(404).json({ error: 'Conta não encontrada.' });
      if (!codeMatches(user.verificationCode, String(code || '').trim())) return res.status(400).json({ error: 'Código incorreto.' });
      if (user.codeExpiresAt && new Date() > user.codeExpiresAt) return res.status(400).json({ error: 'Código expirado.' });

      rateLimits.delete(rateKey);
      await prisma.user.update({ where: { id: user.id }, data: { emailVerified: true, verificationCode: null, codeExpiresAt: null } });
      return res.status(200).json({ ok: true });
    }

    if (req.method === 'POST' && action === 'resend') {
      const { email } = req.body || {};
      const cleanEmail = String(email || '').trim().toLowerCase();
      const decoded = verifyToken(req);
      if (!decoded || decoded.email !== cleanEmail) return res.status(401).json({ error: 'Não autenticado.' });
      if (isRateLimited('resend:' + cleanEmail, 5)) return res.status(429).json({ error: 'Muitos reenvios. Tente novamente em alguns minutos.' });

      const user = await prisma.user.findUnique({ where: { email: cleanEmail } });
      if (!user) return res.status(404).json({ error: 'Conta não encontrada.' });

      const code = String(Math.floor(100000 + Math.random() * 900000));
      const codeExpiresAt = new Date(Date.now() + 30 * 60 * 1000);
      await prisma.user.update({ where: { id: user.id }, data: { verificationCode: code, codeExpiresAt } });

      const mailRes = await sendVerificationEmail(cleanEmail, user.name.split(' ')[0], code);
      return res.status(200).json({ ok: true, devCode: mailRes.devCode || undefined });
    }

    if (req.method === 'POST' && action === 'login') {
      const { email, password } = req.body || {};
      const cleanEmail = String(email || '').trim().toLowerCase();
      const user = await prisma.user.findUnique({ where: { email: cleanEmail } });
      if (!user || !(await bcrypt.compare(String(password || ''), user.passwordHash))) {
        return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
      }

      const token = signToken({ userId: user.id, email: user.email });
      return res.status(200).json({
        token,
        user: {
          id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified,
          hasAccess: user.hasAccess, hasBumpAgenda: user.hasBumpAgenda, hasAiAddon: user.hasAiAddon,
          progressState: user.progressState, avatarUrl: user.avatarUrl, phone: user.phone,
          niche: user.niche, bio: user.bio, city: user.city, socialUrl: user.socialUrl,
          objective: user.objective, followers: user.followers
        }
      });
    }

    if (req.method === 'GET' && action === 'me') {
      const decoded = verifyToken(req);
      if (!decoded) return res.status(401).json({ error: 'Não autenticado.' });
      const user = await prisma.user.findUnique({ where: { id: decoded.userId } });
      if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });

      return res.status(200).json({
        user: {
          id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified,
          hasAccess: user.hasAccess, hasBumpAgenda: user.hasBumpAgenda, hasAiAddon: user.hasAiAddon,
          progressState: user.progressState, avatarUrl: user.avatarUrl, phone: user.phone,
          niche: user.niche, bio: user.bio, city: user.city, socialUrl: user.socialUrl,
          objective: user.objective, followers: user.followers
        }
      });
    }

    return res.status(400).json({ error: 'Ação inválida.' });
  } catch (err) {
    console.error('[AUTH ERROR]', err);
    return res.status(500).json({ error: 'Erro interno no servidor de autenticação.' });
  }
};
