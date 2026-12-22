import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRateLimiter, rateLimitKey } from '../../server/rateLimiter.js';

function fakeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
}

describe('createRateLimiter (janela deslizante)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('permite até max pedidos na janela e informa os restantes', () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({ windowMs: 60_000, max: 3, now: clock.now });

    expect(limiter.check('1.1.1.1')).toMatchObject({ ok: true, limit: 3, remaining: 2 });
    expect(limiter.check('1.1.1.1')).toMatchObject({ ok: true, remaining: 1 });
    expect(limiter.check('1.1.1.1')).toMatchObject({ ok: true, remaining: 0 });
    limiter.stop();
  });

  it('bloqueia o pedido max+1 com Retry-After positivo e não conta pedidos bloqueados', () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({ windowMs: 60_000, max: 2, now: clock.now });
    limiter.check('k');
    limiter.check('k');

    const blocked = limiter.check('k');
    expect(blocked.ok).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(blocked.retryAfterSec).toBeLessThanOrEqual(60);

    // Pedidos rejeitados não prolongam o bloqueio indefinidamente
    clock.advance(120_000);
    expect(limiter.check('k').ok).toBe(true);
    limiter.stop();
  });

  it('isola chaves diferentes', () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({ windowMs: 60_000, max: 1, now: clock.now });
    expect(limiter.check('a').ok).toBe(true);
    expect(limiter.check('a').ok).toBe(false);
    expect(limiter.check('b').ok).toBe(true);
    limiter.stop();
  });

  it('não permite rajadas de 2x max na fronteira entre janelas (deslizante, não fixa)', () => {
    const clock = fakeClock(0);
    const limiter = createRateLimiter({ windowMs: 60_000, max: 10, now: clock.now });

    clock.advance(59_000);
    for (let i = 0; i < 10; i++) expect(limiter.check('ip').ok).toBe(true);

    // Logo a seguir à fronteira da janela fixa, o contador anterior ainda pesa
    clock.advance(2_000);
    let allowed = 0;
    for (let i = 0; i < 10; i++) if (limiter.check('ip').ok) allowed++;
    expect(allowed).toBeLessThan(10);
    limiter.stop();
  });

  it('recupera totalmente depois de duas janelas sem pedidos', () => {
    const clock = fakeClock(0);
    const limiter = createRateLimiter({ windowMs: 1_000, max: 2, now: clock.now });
    limiter.check('x');
    limiter.check('x');
    expect(limiter.check('x').ok).toBe(false);
    clock.advance(2_000);
    expect(limiter.check('x')).toMatchObject({ ok: true, remaining: 1 });
    limiter.stop();
  });

  it('calcula resetSec como os segundos até ao fim da janela atual', () => {
    const clock = fakeClock(0);
    const limiter = createRateLimiter({ windowMs: 60_000, max: 5, now: clock.now });
    clock.advance(15_000);
    expect(limiter.check('r').resetSec).toBe(45);
    limiter.stop();
  });

  it('limita a memória: remove primeiro entradas expiradas e depois a menos recente', () => {
    const clock = fakeClock(0);
    const limiter = createRateLimiter({ windowMs: 1_000, max: 1, maxKeys: 2, now: clock.now });

    limiter.check('old');
    clock.advance(5_000);
    limiter.check('a');
    limiter.check('b'); // 'old' expirada é removida para dar lugar a 'b'
    expect(limiter.size()).toBe(2);

    limiter.check('a'); // 'a' passa a ser a mais recente (bloqueada)
    limiter.check('c'); // sem expiradas: remove a menos recente ('b')
    expect(limiter.size()).toBe(2);
    expect(limiter.check('a').ok).toBe(false); // 'a' manteve o contador
    limiter.stop();
  });

  it('reset(key) limpa o contador de uma chave', () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({ windowMs: 60_000, max: 1, now: clock.now });
    limiter.check('z');
    expect(limiter.check('z').ok).toBe(false);
    limiter.reset('z');
    expect(limiter.check('z').ok).toBe(true);
    limiter.stop();
  });

  it('limpa periodicamente entradas expiradas com um temporizador que não prende o processo', () => {
    vi.useFakeTimers();
    const limiter = createRateLimiter({ windowMs: 1_000, max: 5 });
    limiter.check('p');
    expect(limiter.size()).toBe(1);
    vi.advanceTimersByTime(2_500);
    expect(limiter.size()).toBe(0);
    limiter.stop();
  });

  it('usa valores por omissão sensatos e Date.now', () => {
    const limiter = createRateLimiter();
    const result = limiter.check('default');
    expect(result).toMatchObject({ ok: true, limit: 60, remaining: 59 });
    limiter.stop();
  });

  it('rejeita configurações inválidas', () => {
    expect(() => createRateLimiter({ windowMs: 0, max: 1 })).toThrow(/windowMs/);
    expect(() => createRateLimiter({ windowMs: 1000, max: 0 })).toThrow(/max/);
    expect(() => createRateLimiter({ windowMs: 1000, max: 1, maxKeys: 0 })).toThrow(/maxKeys/);
  });
});

describe('rateLimitKey', () => {
  it('mantém endereços IPv4 tal como estão', () => {
    expect(rateLimitKey('203.0.113.7')).toBe('203.0.113.7');
  });

  it('agrupa IPv6 pelo prefixo /64 para impedir rotação de endereços', () => {
    expect(rateLimitKey('2001:db8:abcd:12:1::1')).toBe('2001:db8:abcd:12::/64');
    expect(rateLimitKey('2001:db8:abcd:12:ffff::9')).toBe('2001:db8:abcd:12::/64');
    expect(rateLimitKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(rateLimitKey('::1')).toBe('0:0:0:0::/64');
    expect(rateLimitKey('2001:0db8:0001:0002:0003:0004:0005:0006')).toBe('2001:db8:1:2::/64');
  });

  it('converte IPv4 mapeado em IPv6 para IPv4', () => {
    expect(rateLimitKey('::ffff:198.51.100.4')).toBe('198.51.100.4');
  });

  it('devolve "unknown" para valores que não são IPs', () => {
    expect(rateLimitKey('')).toBe('unknown');
    expect(rateLimitKey(undefined)).toBe('unknown');
    expect(rateLimitKey('not-an-ip')).toBe('unknown');
  });
});
