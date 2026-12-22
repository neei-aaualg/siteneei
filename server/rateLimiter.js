import net from 'node:net';

/**
 * Rate limiter em memória com janela deslizante aproximada (sliding window counter).
 *
 * Cada chave guarda apenas dois contadores (janela atual e anterior), pelo que o
 * consumo de memória é O(chaves). O peso da janela anterior decresce linearmente,
 * o que impede rajadas de 2x `max` na fronteira entre janelas fixas.
 *
 * O número de chaves é limitado (`maxKeys`): quando cheio, removem-se primeiro as
 * entradas expiradas e depois a menos usada recentemente (LRU).
 */
export function createRateLimiter({
  windowMs = 60_000,
  max = 60,
  maxKeys = 10_000,
  now = Date.now,
} = {}) {
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError('windowMs tem de ser um número positivo');
  }
  if (!Number.isInteger(max) || max <= 0) {
    throw new RangeError('max tem de ser um inteiro positivo');
  }
  if (!Number.isInteger(maxKeys) || maxKeys <= 0) {
    throw new RangeError('maxKeys tem de ser um inteiro positivo');
  }

  // key -> { windowStart, current, previous } (ordem de inserção = ordem LRU)
  const hits = new Map();

  const isExpired = (record, t) => t - record.windowStart >= 2 * windowMs;

  const pruneExpired = (t) => {
    for (const [key, record] of hits) {
      if (isExpired(record, t)) hits.delete(key);
    }
  };

  const cleanup = setInterval(() => pruneExpired(now()), windowMs);
  cleanup.unref();

  function roll(record, windowStart) {
    if (record.windowStart === windowStart) return;
    record.previous = record.windowStart === windowStart - windowMs ? record.current : 0;
    record.current = 0;
    record.windowStart = windowStart;
  }

  function retryAfterMs(record, t) {
    const elapsed = t - record.windowStart;
    if (record.current + 1 > max) {
      // Só na próxima janela, quando o peso da atual (como "anterior") baixar o suficiente
      const untilNextWindow = windowMs - elapsed;
      const fraction = 1 - (max - 1) / record.current;
      return untilNextWindow + windowMs * fraction;
    }
    // Esperar que o peso da janela anterior decaia o suficiente nesta janela
    const allowedPrevious = max - 1 - record.current;
    const neededWeight = allowedPrevious / record.previous;
    return windowMs * (1 - neededWeight) - elapsed;
  }

  return {
    check(key) {
      const t = now();
      const windowStart = Math.floor(t / windowMs) * windowMs;

      let record = hits.get(key);
      if (record) {
        hits.delete(key); // reinsere no fim (mais recente)
      } else {
        if (hits.size >= maxKeys) {
          pruneExpired(t);
          if (hits.size >= maxKeys) hits.delete(hits.keys().next().value);
        }
        record = { windowStart, current: 0, previous: 0 };
      }
      hits.set(key, record);
      roll(record, windowStart);

      const elapsed = t - windowStart;
      const weight = 1 - elapsed / windowMs;
      const estimated = record.previous * weight + record.current;
      const resetSec = Math.ceil((windowMs - elapsed) / 1000);

      if (estimated + 1 > max) {
        return {
          ok: false,
          limit: max,
          remaining: 0,
          resetSec,
          retryAfterSec: Math.max(1, Math.ceil(retryAfterMs(record, t) / 1000)),
        };
      }

      record.current += 1;
      return {
        ok: true,
        limit: max,
        remaining: Math.max(0, Math.floor(max - (estimated + 1))),
        resetSec,
        retryAfterSec: null,
      };
    },
    reset(key) {
      hits.delete(key);
    },
    size() {
      return hits.size;
    },
    stop() {
      clearInterval(cleanup);
    },
  };
}

function expandIpv6(ip) {
  const [head, tail = ''] = ip.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const missing = 8 - headParts.length - tailParts.length;
  return [...headParts, ...Array(Math.max(0, missing)).fill('0'), ...tailParts].map((g) =>
    parseInt(g, 16).toString(16)
  );
}

/**
 * Normaliza um IP para chave de rate limiting.
 * IPv6 é agrupado pelo prefixo /64 (normalmente atribuído a um único cliente),
 * para que a rotação de endereços dentro da mesma sub-rede não contorne o limite.
 */
export function rateLimitKey(ip) {
  const value = String(ip || '');
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped && net.isIPv4(mapped[1])) return mapped[1];
  if (net.isIPv4(value)) return value;
  if (net.isIPv6(value)) return `${expandIpv6(value).slice(0, 4).join(':')}::/64`;
  return 'unknown';
}
