const bcrypt = require('bcryptjs');
const { prisma } = require('../lib/db');
const { signToken, verifyToken, verifyPurpose } = require('../lib/auth');
const { sendAccessEmail } = require('../lib/email');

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

const publicUser = user => ({
  id: user.id, name: user.name, email: user.email, hasPassword: !!user.passwordHash,
  hasAccess: user.hasAccess, hasBumpAgenda: user.hasBumpAgenda, hasAiAddon: user.hasAiAddon,
  progressState: user.progressState, avatarUrl: user.avatarUrl, phone: user.phone,
  niche: user.niche, bio: user.bio, city: user.city, socialUrl: user.socialUrl,
  objective: user.objective, followers: user.followers
});

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const { action } = req.query;

  try {
    if (req.method === 'POST' && action === 'login') {
      const { email, password } = req.body || {};
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (isRateLimited('login:' + cleanEmail, 15)) return res.status(429).json({ error: 'Muitas tentativas. Tente novamente em alguns minutos.' });
      const user = await prisma.user.findUnique({ where: { email: cleanEmail } });
      if (user && !user.passwordHash) {
        return res.status(401).json({ error: 'Sua conta entra por link. Clique em "Receber link de acesso".', noPassword: true });
      }
      if (!user || !(await bcrypt.compare(String(password || ''), user.passwordHash))) {
        return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
      }
      const token = signToken({ userId: user.id, email: user.email });
      return res.status(200).json({ token, user: publicUser(user) });
    }

    // Link mágico enviado por e-mail depois do pagamento ou a pedido.
    if (req.method === 'POST' && action === 'magic') {
      const data = verifyPurpose('magic', (req.body || {}).token);
      if (!data) return res.status(401).json({ error: 'Link expirado ou inválido. Peça um novo na tela de login.' });
      const user = await prisma.user.findUnique({ where: { id: data.userId } });
      if (!user || user.email !== data.email) return res.status(401).json({ error: 'Link inválido.' });
      if (!user.emailVerified) await prisma.user.update({ where: { id: user.id }, data: { emailVerified: true } });
      return res.status(200).json({ token: signToken({ userId: user.id, email: user.email }), user: publicUser(user) });
    }

    // Sempre responde ok, para não revelar quais e-mails têm conta.
    if (req.method === 'POST' && action === 'send-link') {
      const cleanEmail = String((req.body || {}).email || '').trim().toLowerCase();
      if (isRateLimited('link:' + cleanEmail, 5)) return res.status(429).json({ error: 'Muitos pedidos. Tente novamente em alguns minutos.' });
      const user = cleanEmail ? await prisma.user.findUnique({ where: { email: cleanEmail } }) : null;
      if (user && user.hasAccess) await sendAccessEmail(user, req, { firstPurchase: false });
      return res.status(200).json({ ok: true });
    }

    if (req.method === 'POST' && action === 'set-password') {
      const decoded = verifyToken(req);
      if (!decoded) return res.status(401).json({ error: 'Não autenticado.' });
      const password = String((req.body || {}).password || '');
      if (password.length < 8) return res.status(400).json({ error: 'A senha precisa ter no mínimo 8 caracteres.' });
      await prisma.user.update({ where: { id: decoded.userId }, data: { passwordHash: await bcrypt.hash(password, 10) } });
      return res.status(200).json({ ok: true });
    }

    if (req.method === 'GET' && action === 'me') {
      const decoded = verifyToken(req);
      if (!decoded) return res.status(401).json({ error: 'Não autenticado.' });
      const user = await prisma.user.findUnique({ where: { id: decoded.userId } });
      if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });
      return res.status(200).json({ user: publicUser(user) });
    }

    return res.status(400).json({ error: 'Ação inválida.' });
  } catch (err) {
    console.error('[AUTH ERROR]', err);
    return res.status(500).json({ error: 'Erro interno no servidor de autenticação.' });
  }
};
