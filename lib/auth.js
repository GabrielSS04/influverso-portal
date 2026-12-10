const jwt = require('jsonwebtoken');

function getSecret() {
  if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET não configurado.');
  }
  return process.env.JWT_SECRET || 'dev-secret-change-in-production';
}

function signToken(payload) {
  return jwt.sign(payload, getSecret(), { expiresIn: '30d' });
}

function signState(payload) {
  return jwt.sign(payload, getSecret(), { expiresIn: '10m' });
}

function verifyState(token) {
  if (!token) return null;
  try {
    return jwt.verify(String(token), getSecret());
  } catch (err) {
    return null;
  }
}

// Tokens de uso específico: o campo "purpose" impede que um token de checkout
// seja usado como sessão (e vice-versa).
function signPurpose(purpose, payload, expiresIn) {
  return jwt.sign({ ...payload, purpose }, getSecret(), { expiresIn });
}

function verifyPurpose(purpose, token) {
  if (!token) return null;
  try {
    const data = jwt.verify(String(token), getSecret());
    return data.purpose === purpose ? data : null;
  } catch (err) {
    return null;
  }
}

function verifyToken(req) {
  const authHeader = String(req.headers.authorization || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return null;
  try {
    const data = jwt.verify(token, getSecret());
    if (data.purpose) return null;
    return data;
  } catch (err) {
    return null;
  }
}

module.exports = { signToken, verifyToken, signState, verifyState, signPurpose, verifyPurpose };
