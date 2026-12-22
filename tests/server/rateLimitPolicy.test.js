import { describe, it, expect, afterEach } from 'vitest';
import {
  DEFAULT_RATE_LIMIT_RULES,
  matchRateLimitRule,
  createRateLimitGuard,
} from '../../server/rateLimitPolicy.js';

function mockRes() {
  return {
    statusCode: null,
    headers: {},
    body: null,
    setHeader(key, value) {
      this.headers[key] = value;
    },
    writeHead(status, headers = {}) {
      this.statusCode = status;
      Object.assign(this.headers, headers);
    },
    end(body) {
      this.body = body;
    },
  };
}

const req = (method, ip = '203.0.113.10') => ({
  method,
  headers: { 'x-forwarded-for': ip },
  socket: { remoteAddress: '10.0.0.1' },
});

describe('matchRateLimitRule', () => {
  const cases = [
    ['POST', '/api/admin/login', 'login'],
    ['POST', '/api/churrasco-admin/login', 'login'],
    ['POST', '/api/webhooks/stripe', 'webhook'],
    ['POST', '/api/webhooks/ifthenpay', 'webhook'],
    ['GET', '/api/webhooks/ifthenpay', 'webhook'],
    ['POST', '/api/shop/webhook', 'webhook'],
    ['POST', '/api/analyze', 'analyze'],
    ['POST', '/api/shop/checkout', 'create'],
    ['POST', '/api/shop/checkout-session', 'create'],
    ['POST', '/api/shop/create-payment-intent', 'create'],
    ['POST', '/api/churrasco/checkout', 'create'],
    ['POST', '/api/activities/register', 'create'],
    ['POST', '/api/collaborators/apply', 'create'],
    ['POST', '/api/jobs/submit', 'create'],
    ['GET', '/api/shop/order-status/SW-1', 'lookup'],
    ['GET', '/api/shop/track/SW-1', 'lookup'],
    ['GET', '/api/churrasco/order/abc', 'lookup'],
    ['POST', '/api/shop/confirm-payment', 'lookup'],
    ['POST', '/api/churrasco/confirm-payment', 'lookup'],
    ['GET', '/api/churrasco-admin/verify-code', 'staff'],
    ['POST', '/api/churrasco-admin/serve', 'staff'],
    ['GET', '/api/churrasco-qr', 'staff'],
    ['GET', '/api/churrasco/qr', 'staff'],
    ['GET', '/api/admin/activities', 'admin'],
    ['DELETE', '/api/admin/jobs/1', 'admin'],
    ['PATCH', '/api/admin/shop/orders/1', 'admin'],
    ['POST', '/api/shop/simulate-payment', 'apiWrite'],
    ['PUT', '/api/whatever', 'apiWrite'],
    ['GET', '/api/activities', 'apiRead'],
    ['HEAD', '/api/config', 'apiRead'],
  ];

  it.each(cases)('%s %s -> %s', (method, pathname, expected) => {
    expect(matchRateLimitRule(method, pathname)?.name).toBe(expected);
  });

  it('não limita healthchecks, preflight CORS nem ficheiros estáticos', () => {
    expect(matchRateLimitRule('GET', '/health')).toBeNull();
    expect(matchRateLimitRule('GET', '/api/health')).toBeNull();
    expect(matchRateLimitRule('OPTIONS', '/api/admin/login')).toBeNull();
    expect(matchRateLimitRule('GET', '/assets/index.js')).toBeNull();
    expect(matchRateLimitRule('GET', '/')).toBeNull();
  });

  it('o login tem limite por minuto e por hora contra força bruta', () => {
    const login = DEFAULT_RATE_LIMIT_RULES.find((r) => r.name === 'login');
    expect(login.limits.map((l) => [l.windowMs, l.max])).toEqual([
      [60_000, 5],
      [3_600_000, 30],
    ]);
  });
});

describe('createRateLimitGuard', () => {
  let guard;

  afterEach(() => {
    guard?.stop();
  });

  it('deixa passar pedidos dentro do limite e acrescenta cabeçalhos RateLimit-*', () => {
    guard = createRateLimitGuard();
    const res = mockRes();
    expect(guard(req('POST'), res, '/api/admin/login')).toBe(false);
    expect(res.headers['RateLimit-Limit']).toBe('5');
    expect(res.headers['RateLimit-Remaining']).toBe('4');
    expect(Number(res.headers['RateLimit-Reset'])).toBeGreaterThan(0);
    expect(res.statusCode).toBeNull();
  });

  it('responde 429 com Retry-After e JSON quando o limite é excedido', () => {
    guard = createRateLimitGuard();
    for (let i = 0; i < 5; i++) guard(req('POST'), mockRes(), '/api/admin/login');

    const res = mockRes();
    expect(guard(req('POST'), res, '/api/admin/login')).toBe(true);
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers['Retry-After'])).toBeGreaterThan(0);
    expect(res.headers['Content-Type']).toMatch(/application\/json/);
    expect(res.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(JSON.parse(res.body).error).toMatch(/Demasiados pedidos/);
  });

  it('um IP falsificado no início do X-Forwarded-For não contorna o limite', () => {
    guard = createRateLimitGuard();
    for (let i = 0; i < 5; i++) {
      guard(req('POST', `6.6.6.${i}, 203.0.113.50`), mockRes(), '/api/admin/login');
    }
    expect(guard(req('POST', '7.7.7.7, 203.0.113.50'), mockRes(), '/api/admin/login')).toBe(true);
  });

  it('limites de regras diferentes são independentes', () => {
    guard = createRateLimitGuard();
    for (let i = 0; i < 6; i++) guard(req('POST'), mockRes(), '/api/admin/login');
    expect(guard(req('GET'), mockRes(), '/api/activities')).toBe(false);
  });

  it('a camada horária do login bloqueia mesmo com pedidos espaçados', () => {
    let t = 0;
    guard = createRateLimitGuard({ now: () => t });
    let blockedAt = null;
    for (let i = 0; i < 40; i++) {
      t += 61_000; // nunca excede o limite por minuto
      if (guard(req('POST'), mockRes(), '/api/admin/login')) {
        blockedAt = i;
        break;
      }
    }
    expect(blockedAt).not.toBeNull();
    expect(blockedAt).toBeLessThanOrEqual(30);
  });

  it('ignora pedidos sem regra aplicável', () => {
    guard = createRateLimitGuard();
    const res = mockRes();
    expect(guard(req('GET'), res, '/index.html')).toBe(false);
    expect(res.headers['RateLimit-Limit']).toBeUndefined();
  });

  it('aceita regras personalizadas', () => {
    guard = createRateLimitGuard({
      rules: [{ name: 'tudo', match: () => true, limits: [{ windowMs: 1000, max: 1 }] }],
    });
    expect(guard(req('GET'), mockRes(), '/x')).toBe(false);
    expect(guard(req('GET'), mockRes(), '/x')).toBe(true);
  });
});
