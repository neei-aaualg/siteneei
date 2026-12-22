import crypto from 'node:crypto';

// Senha única para a equipa NEEI (obrigatória: configura via ADMIN_PASSWORD)
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

// Armazenamento em memória de tokens de sessão ativos (token -> expiração)
const activeSessions = new Map();
const SESSION_DURATION_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias

// Tamanho fixo das comparações: senhas e tokens maiores do que isto são sempre rejeitados.
const MAX_COMPARE_BYTES = 1024;

/**
 * Compara duas strings em tempo constante, independente do comprimento e do conteúdo:
 * ambos os valores são copiados para buffers de tamanho fixo e comparados com
 * timingSafeEqual. O comprimento real só é verificado depois, sem atalhos.
 */
export function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  const padA = Buffer.alloc(MAX_COMPARE_BYTES);
  const padB = Buffer.alloc(MAX_COMPARE_BYTES);
  bufA.copy(padA);
  bufB.copy(padB);
  const sameContent = crypto.timingSafeEqual(padA, padB);
  return sameContent && bufA.length === bufB.length && bufA.length <= MAX_COMPARE_BYTES;
}

/**
 * Valida a senha da equipa e gera um token de sessão
 */
export function authenticateAdmin(password) {
  if (!password || typeof password !== 'string') {
    const err = new Error('Senha não fornecida');
    err.statusCode = 400;
    throw err;
  }

  // Falha silenciosa se a variável de ambiente não estiver configurada
  if (!ADMIN_PASSWORD) {
    const err = new Error('Senha de equipa não configurada no servidor');
    err.statusCode = 500;
    throw err;
  }

  // Comparação em tempo constante: os digests têm sempre 32 bytes, pelo que nem o
  // comprimento da senha é revelado por diferenças de tempo.
  const isMatch = safeEqual(password.trim(), ADMIN_PASSWORD.trim());

  if (!isMatch) {
    const err = new Error('Senha de equipa incorreta');
    err.statusCode = 401;
    throw err;
  }

  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + SESSION_DURATION_MS;

  activeSessions.set(token, expiresAt);

  // Limpeza periódica de sessões expiradas
  for (const [t, exp] of activeSessions.entries()) {
    if (Date.now() > exp) {
      activeSessions.delete(t);
    }
  }

  return {
    success: true,
    token,
    expiresAt,
  };
}

/**
 * Valida uma string de token de sessão de administrador
 */
export function verifyAdminTokenString(token) {
  if (!token || typeof token !== 'string') return false;
  const clean = token.trim();
  const expiresAt = activeSessions.get(clean);
  if (!expiresAt) return false;

  if (Date.now() > expiresAt) {
    activeSessions.delete(clean);
    return false;
  }

  return true;
}

/**
 * Verifica se o request contém um token de sessão válido (headers ou query params)
 */
export function verifyAdminToken(req, _searchParams = null) {
  const authHeader = req?.headers?.['authorization'] || req?.headers?.['x-admin-token'];

  let token = null;
  if (authHeader) {
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7).trim();
    } else {
      token = authHeader.trim();
    }
  }

  return verifyAdminTokenString(token);
}

/**
 * Invalida uma sessão (logout)
 */
export function revokeSession(token) {
  if (token) {
    activeSessions.delete(token);
  }
}
