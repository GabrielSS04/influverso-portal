const { prisma } = require('../lib/db');
const { verifyToken } = require('../lib/auth');

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const decoded = verifyToken(req);
  if (!decoded) return res.status(401).json({ error: 'Não autenticado.' });

  try {
    if (req.method === 'GET') {
      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: { progressState: true, hasAccess: true, hasBumpAgenda: true, igConnected: true, igUsername: true, igSnapshot: true }
      });
      return res.status(200).json(user);
    }

    if (req.method === 'POST' || req.method === 'PUT') {
      const { progressState } = req.body || {};
      if (!progressState || typeof progressState !== 'object') return res.status(400).json({ error: 'Dados inválidos.' });
      const updated = await prisma.user.update({ where: { id: decoded.userId }, data: { progressState } });
      return res.status(200).json({ ok: true, progressState: updated.progressState });
    }

    return res.status(405).json({ error: 'Método não permitido.' });
  } catch (err) {
    console.error('[PROGRESS ERROR]', err);
    return res.status(500).json({ error: 'Erro ao salvar progresso.' });
  }
};
