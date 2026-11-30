const { prisma } = require('../lib/db');
const { verifyToken } = require('../lib/auth');

const CAMPOS = ['name', 'phone', 'niche', 'bio', 'city', 'socialUrl', 'objective'];

function texto(valor, limite) {
  return String(valor == null ? '' : valor).trim().slice(0, limite);
}

function perfilPublico(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    hasAccess: user.hasAccess,
    hasAiAddon: user.hasAiAddon,
    avatarUrl: user.avatarUrl,
    phone: user.phone,
    niche: user.niche,
    bio: user.bio,
    city: user.city,
    socialUrl: user.socialUrl,
    objective: user.objective,
    followers: user.followers
  };
}

function validarAvatar(valor) {
  if (!valor) return '';
  const avatar = String(valor);
  if (avatar.length > 700000) throw new Error('Imagem grande demais. Escolha uma foto menor.');
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(avatar)) throw new Error('Formato de imagem inválido.');
  return avatar;
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const decoded = verifyToken(req);
  if (!decoded) return res.status(401).json({ error: 'Não autenticado.' });

  try {
    if (req.method === 'GET') {
      const user = await prisma.user.findUnique({ where: { id: decoded.userId } });
      if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });
      return res.status(200).json({ user: perfilPublico(user) });
    }

    if (req.method === 'PUT' || req.method === 'POST') {
      const corpo = req.body || {};
      const dados = {};
      for (const campo of CAMPOS) {
        if (Object.prototype.hasOwnProperty.call(corpo, campo)) dados[campo] = texto(corpo[campo], campo === 'bio' ? 300 : campo === 'name' ? 80 : 160);
      }
      if (Object.prototype.hasOwnProperty.call(dados, 'name') && dados.name.length < 3) {
        return res.status(400).json({ error: 'O nome precisa ter pelo menos 3 caracteres.' });
      }
      if (Object.prototype.hasOwnProperty.call(dados, 'socialUrl') && dados.socialUrl && !/^(https?:\/\/|@)/i.test(dados.socialUrl)) {
        dados.socialUrl = `https://${dados.socialUrl.replace(/^\/+/, '')}`;
      }

      if (Object.prototype.hasOwnProperty.call(corpo, 'followers')) {
        const seguidores = Number(corpo.followers);
        if (!Number.isFinite(seguidores) || seguidores < 0) return res.status(400).json({ error: 'Número de seguidores inválido.' });
        dados.followers = Math.floor(Math.min(seguidores, 1000000000));
      }
      if (Object.prototype.hasOwnProperty.call(corpo, 'avatarUrl')) {
        dados.avatarUrl = validarAvatar(corpo.avatarUrl);
      }

      const user = await prisma.user.update({ where: { id: decoded.userId }, data: dados });
      return res.status(200).json({ ok: true, user: perfilPublico(user) });
    }

    return res.status(405).json({ error: 'Método não permitido.' });
  } catch (err) {
    console.error('[PROFILE ERROR]', err);
    return res.status(500).json({ error: err.message || 'Erro ao salvar perfil.' });
  }
};
