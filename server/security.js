import net from 'node:net';

// Cabeçalhos de segurança aplicados a todas as respostas HTTP.
export function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=*');
  // HSTS sem includeSubDomains para não afetar subdomínios ainda servidos por HTTP
  res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  // CSP sem 'unsafe-eval'
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://cdn.tailwindcss.com https://js.stripe.com 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: https://*.stripe.com",
      "connect-src 'self' https://emkc.org https://api.stripe.com https://maps.googleapis.com",
      "frame-src 'self' https://js.stripe.com https://hooks.stripe.com",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; ')
  );
}

const DEFAULT_TRUST_PROXY_HOPS = 1;

/**
 * Número de proxies de confiança à frente da aplicação (Coolify/Traefik = 1).
 * TRUST_PROXY=false|0 (legado) desativa a confiança no X-Forwarded-For.
 */
function trustedProxyHops() {
  const legacy = process.env.TRUST_PROXY;
  if (legacy === 'false' || legacy === '0') return 0;
  const hops = Number.parseInt(process.env.TRUST_PROXY_HOPS ?? '', 10);
  return Number.isInteger(hops) && hops >= 0 ? hops : DEFAULT_TRUST_PROXY_HOPS;
}

function normalizeIp(value) {
  const ip = String(value || '').trim();
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped && net.isIPv4(mapped[1])) return mapped[1];
  return net.isIP(ip) ? ip : null;
}

/**
 * IP real do cliente. Cada proxy de confiança ACRESCENTA ao fim do X-Forwarded-For o IP
 * de quem lhe ligou, pelo que só as últimas `hops` entradas são fiáveis; as primeiras
 * podem ter sido falsificadas pelo cliente.
 */
export function clientIp(req) {
  const socketIp = normalizeIp(req?.socket?.remoteAddress);
  const hops = trustedProxyHops();
  const header = req?.headers?.['x-forwarded-for'];

  if (hops > 0 && header) {
    const chain = (Array.isArray(header) ? header.join(',') : String(header))
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const candidate = normalizeIp(chain[Math.max(0, chain.length - hops)]);
    if (candidate) return candidate;
  }

  return socketIp || 'unknown';
}

/**
 * Obtém o URL base canónico da aplicação validando o host para evitar Host Header Injection
 */
export function getCanonicalAppUrl(req = null) {
  const envUrl = (process.env.APP_URL || '').trim();
  if (envUrl) {
    return envUrl.replace(/\/+$/, '');
  }

  if (req && req.headers && req.headers.host) {
    const rawHost = String(req.headers.host).trim();
    // Validação estrita: apenas domínios/hostnames válidos com porta opcional
    const hostMatch = rawHost.match(/^[a-zA-Z0-9.-]+(?::[0-9]{1,5})?$/);
    if (hostMatch) {
      const proto =
        req.headers['x-forwarded-proto'] === 'https' || req.connection?.encrypted
          ? 'https'
          : 'http';
      return `${proto}://${hostMatch[0]}`;
    }
  }

  return 'https://neei.online';
}
