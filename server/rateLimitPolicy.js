import { createRateLimiter, rateLimitKey } from './rateLimiter.js';
import { clientIp, setSecurityHeaders } from './security.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const isRead = (method) => method === 'GET' || method === 'HEAD';

const LOGIN_PATHS = new Set(['/api/admin/login', '/api/churrasco-admin/login']);
const WEBHOOK_PATHS = new Set([
  '/api/webhooks/stripe',
  '/api/webhooks/ifthenpay',
  '/api/shop/webhook',
]);
// Endpoints que criam recursos, sessões de pagamento ou enviam emails
const CREATE_PATHS = new Set([
  '/api/shop/checkout',
  '/api/shop/checkout-session',
  '/api/shop/create-payment-intent',
  '/api/churrasco/checkout',
  '/api/activities/register',
  '/api/collaborators/apply',
  '/api/jobs/submit',
]);
// Endpoints públicos sujeitos a enumeração de identificadores
const LOOKUP_PREFIXES = ['/api/shop/order-status/', '/api/shop/track/', '/api/churrasco/order/'];
const CONFIRM_PATHS = new Set(['/api/shop/confirm-payment', '/api/churrasco/confirm-payment']);
const STAFF_PATHS = new Set(['/api/churrasco-qr', '/api/churrasco/qr']);

/**
 * Regras avaliadas por ordem; a primeira que corresponder aplica-se.
 * Cada regra pode ter vários limites (ex.: por minuto e por hora).
 */
export const DEFAULT_RATE_LIMIT_RULES = [
  {
    name: 'login',
    match: (m, p) => m === 'POST' && LOGIN_PATHS.has(p),
    limits: [
      { windowMs: MINUTE, max: 5 },
      { windowMs: HOUR, max: 30 },
    ],
  },
  {
    // Autenticidade garantida por assinatura; limite largo apenas contra inundação
    name: 'webhook',
    match: (_m, p) => WEBHOOK_PATHS.has(p),
    limits: [{ windowMs: MINUTE, max: 300 }],
  },
  {
    name: 'analyze',
    match: (m, p) => m === 'POST' && p === '/api/analyze',
    limits: [{ windowMs: MINUTE, max: 30 }],
  },
  {
    name: 'create',
    match: (m, p) => m === 'POST' && CREATE_PATHS.has(p),
    limits: [
      { windowMs: MINUTE, max: 10 },
      { windowMs: HOUR, max: 100 },
    ],
  },
  {
    name: 'lookup',
    match: (m, p) =>
      (isRead(m) && LOOKUP_PREFIXES.some((prefix) => p.startsWith(prefix))) ||
      (m === 'POST' && CONFIRM_PATHS.has(p)),
    limits: [{ windowMs: MINUTE, max: 30 }],
  },
  {
    // Staff do balcão (autenticado); vários telemóveis podem partilhar o mesmo NAT
    name: 'staff',
    match: (_m, p) => p.startsWith('/api/churrasco-admin/') || STAFF_PATHS.has(p),
    limits: [{ windowMs: MINUTE, max: 300 }],
  },
  {
    name: 'admin',
    match: (_m, p) => p.startsWith('/api/admin/'),
    limits: [{ windowMs: MINUTE, max: 120 }],
  },
  {
    name: 'apiWrite',
    match: (m, p) => !isRead(m) && p.startsWith('/api/'),
    limits: [{ windowMs: MINUTE, max: 60 }],
  },
  {
    name: 'apiRead',
    match: (_m, p) => p.startsWith('/api/'),
    limits: [{ windowMs: MINUTE, max: 300 }],
  },
];

const EXEMPT_PATHS = new Set(['/health', '/api/health']);

export function matchRateLimitRule(method, pathname, rules = DEFAULT_RATE_LIMIT_RULES) {
  if (method === 'OPTIONS' || EXEMPT_PATHS.has(pathname)) return null;
  return rules.find((rule) => rule.match(method, pathname)) || null;
}

function sendTooManyRequests(res, retryAfterSec) {
  setSecurityHeaders(res);
  res.writeHead(429, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Retry-After': String(retryAfterSec),
  });
  res.end(JSON.stringify({ error: 'Demasiados pedidos. Tenta novamente dentro de pouco tempo.' }));
}

/**
 * Cria um guard `(req, res, pathname) => boolean` que devolve `true` quando o pedido
 * foi rejeitado (e a resposta 429 já foi enviada).
 */
export function createRateLimitGuard({ rules = DEFAULT_RATE_LIMIT_RULES, now } = {}) {
  const limiters = new Map(
    rules.map((rule) => [
      rule,
      rule.limits.map((limit) => createRateLimiter({ ...limit, ...(now ? { now } : {}) })),
    ])
  );

  function guard(req, res, pathname) {
    const rule = matchRateLimitRule(req.method, pathname, rules);
    if (!rule) return false;

    const key = rateLimitKey(clientIp(req));
    let tightest = null;
    for (const limiter of limiters.get(rule)) {
      const result = limiter.check(key);
      if (!result.ok) {
        sendTooManyRequests(res, result.retryAfterSec);
        return true;
      }
      if (!tightest || result.remaining < tightest.remaining) tightest = result;
    }

    res.setHeader('RateLimit-Limit', String(tightest.limit));
    res.setHeader('RateLimit-Remaining', String(tightest.remaining));
    res.setHeader('RateLimit-Reset', String(tightest.resetSec));
    return false;
  }

  guard.stop = () => {
    for (const list of limiters.values()) list.forEach((limiter) => limiter.stop());
  };

  return guard;
}
