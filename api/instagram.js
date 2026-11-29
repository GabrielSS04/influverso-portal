const { prisma } = require('../lib/db');
const { verifyToken, signState, verifyState } = require('../lib/auth');

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const { action } = req.query;

  try {
    if (req.method === 'GET' && action === 'connect-url') {
      const decoded = verifyToken(req);
      if (!decoded) return res.status(401).json({ error: 'Faça login para conectar seu Instagram.' });

      const appId = process.env.META_APP_ID;
      const appUrl = process.env.APP_URL || `https://${req.headers.host}`;
      const redirectUri = process.env.INSTAGRAM_REDIRECT_URI || `${appUrl}/api/instagram?action=callback`;
      if (!appId) return res.status(500).json({ error: 'META_APP_ID não configurado.' });

      const scopes = ['instagram_business_basic', 'instagram_business_manage_insights'].join(',');
      const authUrl = `https://www.instagram.com/oauth/authorize?enable_fb_login=0&force_authentication=1&client_id=${encodeURIComponent(appId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent(scopes)}&state=${encodeURIComponent(signState({ userId: decoded.userId }))}`;

      return res.status(200).json({ url: authUrl });
    }

    if (req.method === 'GET' && action === 'callback') {
      const { code, state, error_description } = req.query;
      const appUrl = process.env.APP_URL || `https://${req.headers.host}`;
      const stateData = verifyState(state);
      const userId = stateData && stateData.userId;
      if (error_description || !code || !userId) return res.redirect(`${appUrl}/#ferramenta-insta?ig_error=1`);

      const redirectUri = process.env.INSTAGRAM_REDIRECT_URI || `${appUrl}/api/instagram?action=callback`;
      const form = new URLSearchParams();
      form.append('client_id', process.env.META_APP_ID);
      form.append('client_secret', process.env.META_APP_SECRET);
      form.append('grant_type', 'authorization_code');
      form.append('redirect_uri', redirectUri);
      form.append('code', String(code));

      const tokenRes = await fetch('https://api.instagram.com/oauth/access_token', { method: 'POST', body: form });
      const tokenData = await tokenRes.json();
      if (!tokenData.access_token) return res.redirect(`${appUrl}/#ferramenta-insta?ig_error=token`);

      const longRes = await fetch(`https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${process.env.META_APP_SECRET}&access_token=${tokenData.access_token}`);
      const longData = await longRes.json();
      const accessToken = longData.access_token || tokenData.access_token;
      const expiresIn = longData.expires_in || 5184000;

      const profileRes = await fetch(`https://graph.instagram.com/v21.0/me?fields=id,username,name,biography,followers_count,follows_count,media_count&access_token=${accessToken}`);
      const profile = await profileRes.json();
      if (profile.error) return res.redirect(`${appUrl}/#ferramenta-insta?ig_error=profile`);

      const mediaRes = await fetch(`https://graph.instagram.com/v21.0/me/media?fields=id,media_type,like_count,comments_count,timestamp&limit=12&access_token=${accessToken}`);
      const mediaJson = await mediaRes.json();
      const posts = Array.isArray(mediaJson.data) ? mediaJson.data : [];

      const avgLikes = posts.length ? Math.round(posts.reduce((a, p) => a + (p.like_count || 0), 0) / posts.length) : 0;
      const avgComments = posts.length ? Math.round(posts.reduce((a, p) => a + (p.comments_count || 0), 0) / posts.length) : 0;
      const reelsCount = posts.filter(p => p.media_type === 'VIDEO' || p.media_type === 'REELS').length;

      let postsPerWeek = posts.length ? 1 : 0;
      let reelsPerWeek = reelsCount;
      if (posts.length >= 2) {
        const weeks = Math.max(1, (new Date(posts[0].timestamp).getTime() - new Date(posts[posts.length - 1].timestamp).getTime()) / (7 * 24 * 60 * 60 * 1000));
        postsPerWeek = Math.max(1, Math.round(posts.length / weeks));
        reelsPerWeek = Math.round(reelsCount / weeks);
      }

      const snapshot = {
        bio: profile.biography || '',
        f: profile.followers_count || 0,
        g: profile.follows_count || 0,
        p: postsPerWeek,
        r: reelsPerWeek,
        l: avgLikes,
        c: avgComments,
        d: 'Sim',
        a: 'Sempre',
        syncedAt: new Date().toISOString()
      };

      await prisma.user.update({
        where: { id: String(userId) },
        data: {
          igConnected: true,
          igUserId: String(profile.id || tokenData.user_id || ''),
          igUsername: profile.username || '',
          igAccessToken: accessToken,
          igTokenExpiresAt: new Date(Date.now() + expiresIn * 1000),
          igSnapshot: snapshot
        }
      });

      return res.redirect(`${appUrl}/#ferramenta-insta`);
    }

    if (req.method === 'POST' && action === 'sync') {
      const decoded = verifyToken(req);
      if (!decoded) return res.status(401).json({ error: 'Não autenticado.' });
      const user = await prisma.user.findUnique({ where: { id: decoded.userId } });
      if (!user || !user.igAccessToken) return res.status(400).json({ error: 'Instagram não conectado.' });

      const profileRes = await fetch(`https://graph.instagram.com/v21.0/me?fields=username,biography,followers_count,follows_count&access_token=${user.igAccessToken}`);
      const profile = await profileRes.json();
      if (profile.error) return res.status(400).json({ error: 'Token expirado. Reconecte.' });

      const mediaRes = await fetch(`https://graph.instagram.com/v21.0/me/media?fields=media_type,like_count,comments_count,timestamp&limit=12&access_token=${user.igAccessToken}`);
      const mediaJson = await mediaRes.json();
      const posts = Array.isArray(mediaJson.data) ? mediaJson.data : [];

      const avgLikes = posts.length ? Math.round(posts.reduce((a, p) => a + (p.like_count || 0), 0) / posts.length) : 0;
      const avgComments = posts.length ? Math.round(posts.reduce((a, p) => a + (p.comments_count || 0), 0) / posts.length) : 0;

      const updatedSnapshot = { ...(user.igSnapshot || {}), bio: profile.biography || '', f: profile.followers_count || 0, g: profile.follows_count || 0, l: avgLikes, c: avgComments, syncedAt: new Date().toISOString() };
      await prisma.user.update({ where: { id: user.id }, data: { igUsername: profile.username || user.igUsername, igSnapshot: updatedSnapshot } });

      return res.status(200).json({ ok: true, igUsername: profile.username, igSnapshot: updatedSnapshot });
    }

    if (req.method === 'POST' && action === 'disconnect') {
      const decoded = verifyToken(req);
      if (!decoded) return res.status(401).json({ error: 'Não autenticado.' });
      await prisma.user.update({ where: { id: decoded.userId }, data: { igConnected: false, igAccessToken: null, igTokenExpiresAt: null } });
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Ação inválida.' });
  } catch (err) {
    console.error('[INSTAGRAM ERROR]', err);
    return res.status(500).json({ error: 'Erro Instagram.' });
  }
};
