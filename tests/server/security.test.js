// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest';
import { setSecurityHeaders, clientIp, getCanonicalAppUrl } from '../../server/security.js';

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  for (const key of ['TRUST_PROXY', 'TRUST_PROXY_HOPS', 'APP_URL']) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
});

describe('server/security - cabeçalhos e IP', () => {
  it('define os cabeçalhos de segurança', () => {
    const headers = {};
    const res = {
      setHeader: (key, value) => {
        headers[key] = value;
      },
    };
    setSecurityHeaders(res);
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    expect(headers['Permissions-Policy']).toContain('camera=()');
    expect(headers['Content-Security-Policy']).toContain("frame-ancestors 'none'");
    expect(headers['Content-Security-Policy']).toContain("object-src 'none'");
    expect(headers['Strict-Transport-Security']).toBe('max-age=31536000');
  });
});

describe('server/security - clientIp (IP real atrás de proxy)', () => {
  const req = (xff, remoteAddress = '10.0.0.2') => ({
    headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
    socket: { remoteAddress },
  });

  it('por omissão confia em 1 salto (Traefik) e usa o IP mais à direita do X-Forwarded-For', () => {
    delete process.env.TRUST_PROXY_HOPS;
    delete process.env.TRUST_PROXY;
    // O cliente tenta falsificar o primeiro IP; o Traefik acrescenta o IP real no fim
    expect(clientIp(req('6.6.6.6, 203.0.113.9'))).toBe('203.0.113.9');
  });

  it('com TRUST_PROXY_HOPS=2 ignora o último proxy e usa o penúltimo IP', () => {
    process.env.TRUST_PROXY_HOPS = '2';
    expect(clientIp(req('6.6.6.6, 203.0.113.9, 172.16.0.5'))).toBe('203.0.113.9');
  });

  it('com mais saltos configurados do que IPs usa o mais distante disponível', () => {
    process.env.TRUST_PROXY_HOPS = '3';
    expect(clientIp(req('203.0.113.9'))).toBe('203.0.113.9');
  });

  it('aceita X-Forwarded-For repetido (array de cabeçalhos)', () => {
    expect(clientIp(req(['6.6.6.6', '198.51.100.1']))).toBe('198.51.100.1');
  });

  it('com TRUST_PROXY_HOPS=0 ignora o X-Forwarded-For', () => {
    process.env.TRUST_PROXY_HOPS = '0';
    expect(clientIp(req('203.0.113.9', '192.0.2.1'))).toBe('192.0.2.1');
  });

  it('mantém compatibilidade com TRUST_PROXY=false/0', () => {
    process.env.TRUST_PROXY = 'false';
    expect(clientIp(req('203.0.113.9', '192.0.2.1'))).toBe('192.0.2.1');
    process.env.TRUST_PROXY = '0';
    expect(clientIp(req('203.0.113.9', '192.0.2.1'))).toBe('192.0.2.1');
  });

  it('ignora valores inválidos de TRUST_PROXY_HOPS e usa o valor por omissão', () => {
    process.env.TRUST_PROXY_HOPS = 'abc';
    expect(clientIp(req('6.6.6.6, 203.0.113.9'))).toBe('203.0.113.9');
    process.env.TRUST_PROXY_HOPS = '-4';
    expect(clientIp(req('6.6.6.6, 203.0.113.9'))).toBe('203.0.113.9');
  });

  it('recorre ao IP do socket quando o IP do cabeçalho não é válido', () => {
    expect(clientIp(req('<script>', '192.0.2.1'))).toBe('192.0.2.1');
    expect(clientIp(req('', '192.0.2.1'))).toBe('192.0.2.1');
    expect(clientIp(req(' , ', '192.0.2.1'))).toBe('192.0.2.1');
  });

  it('normaliza IPv4 mapeado em IPv6 e usa o socket sem cabeçalho', () => {
    expect(clientIp(req(undefined, '::ffff:192.0.2.1'))).toBe('192.0.2.1');
    expect(clientIp(req(undefined, '::1'))).toBe('::1');
  });

  it('devolve "unknown" sem cabeçalho nem socket válido', () => {
    expect(clientIp({ headers: {} })).toBe('unknown');
    expect(clientIp({ headers: {}, socket: { remoteAddress: 'lixo' } })).toBe('unknown');
    expect(clientIp(undefined)).toBe('unknown');
  });
});

describe('server/security - getCanonicalAppUrl', () => {
  it('usa APP_URL sem barras finais quando definido', () => {
    process.env.APP_URL = 'https://neei.example/// ';
    expect(getCanonicalAppUrl({ headers: { host: 'evil.com' } })).toBe('https://neei.example');
  });

  it('usa o Host validado e o protocolo do proxy quando não há APP_URL', () => {
    delete process.env.APP_URL;
    expect(
      getCanonicalAppUrl({ headers: { host: 'neei.online:8443', 'x-forwarded-proto': 'https' } })
    ).toBe('https://neei.online:8443');
    expect(getCanonicalAppUrl({ headers: { host: 'localhost:3000' } })).toBe(
      'http://localhost:3000'
    );
    expect(
      getCanonicalAppUrl({ headers: { host: 'localhost' }, connection: { encrypted: true } })
    ).toBe('https://localhost');
  });

  it('rejeita Host com caracteres inválidos (Host Header Injection)', () => {
    delete process.env.APP_URL;
    expect(getCanonicalAppUrl({ headers: { host: 'evil.com/<x>' } })).toBe('https://neei.online');
    expect(getCanonicalAppUrl({ headers: {} })).toBe('https://neei.online');
    expect(getCanonicalAppUrl()).toBe('https://neei.online');
  });
});
