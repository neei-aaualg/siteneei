import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const transports = [];
vi.mock('nodemailer', () => ({
  default: {
    createTransport: vi.fn((options) => {
      const t = {
        options,
        verify: vi.fn(async () => true),
        sendMail: vi.fn(async () => ({ messageId: 'smtp-1' })),
      };
      transports.push(t);
      return t;
    }),
  },
}));

const ENV_KEYS = [
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'SMTP_TLS_INSECURE',
];
const ORIGINAL = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let email;

beforeEach(async () => {
  vi.resetModules();
  transports.length = 0;
  for (const k of ENV_KEYS) delete process.env[k];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  email = await import('../../server/services/emailService.js');
});

afterEach(() => {
  for (const [k, v] of Object.entries(ORIGINAL)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function configureSmtp(extra = {}) {
  Object.assign(process.env, {
    SMTP_HOST: '"smtp.office365.com"',
    SMTP_USER: "'neei@aaualg.pt'",
    SMTP_PASS: 'segredo',
    ...extra,
  });
}

const baseOrder = {
  id: 'SW-2026-0001',
  student_name: 'Ana Silva',
  student_email: ' Ana@UAlg.PT ',
  delivery_type: 'pickup',
  total_amount: 25,
  item_price: 25,
  size: 'L',
  color: 'Branco',
};

describe('escapeHtml', () => {
  it('escapa os caracteres especiais de HTML', () => {
    expect(email.escapeHtml(`<a href="x" onclick='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;'
    );
    expect(email.escapeHtml(undefined)).toBe('');
    expect(email.escapeHtml(42)).toBe('42');
  });
});

describe('getTransporter', () => {
  it('usa modo DRY-RUN sem credenciais e regista o email simulado', async () => {
    const t = email.getTransporter();
    const info = await t.sendMail({ to: 'a@b.pt', subject: 'S', from: 'F' });
    expect(info.messageId).toMatch(/^mock-/);
    expect(transports).toHaveLength(0);
    expect(email.isSmtpConfigured()).toBe(false);
  });

  it('cria um transporte SMTP com TLS verificado por omissão e reutiliza-o', () => {
    configureSmtp();
    const t = email.getTransporter();
    expect(t.options).toMatchObject({
      host: 'smtp.office365.com',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: 'neei@aaualg.pt', pass: 'segredo' },
      tls: { rejectUnauthorized: true },
    });
    expect(email.getTransporter()).toBe(t);
    expect(email.isSmtpConfigured()).toBe(true);
  });

  it('usa ligação segura na porta 465 e permite TLS inseguro apenas por opção explícita', () => {
    configureSmtp({ SMTP_PORT: '465', SMTP_TLS_INSECURE: 'true' });
    const t = email.getTransporter();
    expect(t.options.secure).toBe(true);
    expect(t.options.requireTLS).toBe(false);
    expect(t.options.tls.rejectUnauthorized).toBe(false);
  });

  it('recria o transporte quando a configuração muda', () => {
    configureSmtp();
    const a = email.getTransporter();
    process.env.SMTP_PASS = 'outra';
    expect(email.getTransporter()).not.toBe(a);
  });
});

describe('verifySmtpConnection', () => {
  it('indica que o SMTP não está configurado', async () => {
    expect(await email.verifySmtpConnection()).toMatchObject({ success: false, configured: false });
  });

  it('verifica a ligação com sucesso', async () => {
    configureSmtp();
    expect(await email.verifySmtpConnection()).toMatchObject({
      success: true,
      host: 'smtp.office365.com',
      user: 'neei@aaualg.pt',
    });
  });

  it('aceita transportes sem verify', async () => {
    configureSmtp();
    email.getTransporter().verify = undefined;
    expect((await email.verifySmtpConnection()).success).toBe(true);
  });

  it('reporta falhas de ligação', async () => {
    configureSmtp();
    email.getTransporter().verify.mockRejectedValue(new Error('auth failed'));
    expect(await email.verifySmtpConnection()).toMatchObject({
      success: false,
      configured: true,
      error: 'auth failed',
    });
  });
});

describe('sendOrderConfirmationEmail', () => {
  it('exige encomenda com email', async () => {
    await expect(email.sendOrderConfirmationEmail(null)).rejects.toThrow(/em falta/);
    await expect(email.sendOrderConfirmationEmail({ id: 'x' })).rejects.toThrow(/em falta/);
  });

  it('envia email de recolha com texto e HTML', async () => {
    configureSmtp({ SMTP_FROM: 'NEEI <neei@aaualg.pt>' });
    const r = await email.sendOrderConfirmationEmail(baseOrder);
    expect(r).toEqual({ success: true, messageId: 'smtp-1' });
    const mail = transports[0].sendMail.mock.calls[0][0];
    expect(mail.from).toBe('NEEI <neei@aaualg.pt>');
    expect(mail.to).toBe('"Ana Silva" <ana@ualg.pt>');
    expect(mail.text).toContain('Levantamento no Gabinete');
    expect(mail.text).toContain('Grátis');
    expect(mail.text).not.toContain('Taxa de Pagamento');
    expect(mail.html).toContain('Grátis (Gabinete)');
    expect(mail.html).toContain('track=SW-2026-0001');
  });

  it('inclui envio, taxa de pagamento e artigos do pack', async () => {
    configureSmtp();
    await email.sendOrderConfirmationEmail({
      ...baseOrder,
      delivery_type: 'shipping',
      shipping_address: 'Rua do Sol 1',
      shipping_postal_code: '8000-001',
      shipping_city: 'Faro',
      shipping_fee: 3.5,
      payment_fee: 0.6,
      item_name: 'Pack',
      bundle_selections: [{ item_name: 'Sweat', size: 'M', color: 'Preto' }],
    });
    const mail = transports[0].sendMail.mock.calls[0][0];
    expect(mail.text).toContain('Rua do Sol 1, 8000-001 Faro');
    expect(mail.text).toContain('Taxa de Pagamento:  0.60€');
    expect(mail.text).toContain('* Sweat: Tam M · Cor Preto');
    expect(mail.html).toContain('3.50€ (Envio CTT)');
    expect(mail.html).toContain('Taxa de Processamento');
    expect(mail.html).toContain('<strong>Sweat:</strong>');
  });

  it('usa valores por omissão para campos em falta', async () => {
    await email.sendOrderConfirmationEmail({
      id: 'SW-X',
      student_email: 'x@y.pt',
      delivery_type: 'shipping',
    });
    const [[logLine]] = console.log.mock.calls.filter(([l]) => String(l).includes('Para:'));
    expect(logLine).toContain('"Estudante" <x@y.pt>');
  });

  it('escapa dados do cliente no HTML (injeção de HTML no email)', async () => {
    configureSmtp();
    await email.sendOrderConfirmationEmail({
      ...baseOrder,
      student_name: 'Eu<img src=x onerror=alert(1)>"',
      delivery_type: 'shipping',
      shipping_address: '<a href="https://phish.example">Clica aqui</a>',
      size: '<b>L</b>',
      color: '<i>Azul</i>',
      item_name: '<script>x</script>',
      bundle_selections: [{ item_name: '<u>S</u>', size: '<s>', color: '"c"' }],
    });
    const mail = transports[0].sendMail.mock.calls[0][0];
    expect(mail.html).not.toMatch(/<img|<a href="https:\/\/phish|<b>L|<i>Azul|<script|<u>S|<s>/i);
    expect(mail.html).toContain('Eu&lt;img src=x onerror=alert(1)&gt;&quot;');
    expect(mail.html).toContain('&lt;a href=&quot;https://phish.example&quot;&gt;');
    expect(mail.to).toBe('"Eu<img src=x onerror=alert(1)>" <ana@ualg.pt>');
  });

  it('devolve erro quando o envio falha', async () => {
    configureSmtp();
    email.getTransporter().sendMail.mockRejectedValue(new Error('550'));
    expect(await email.sendOrderConfirmationEmail(baseOrder)).toEqual({
      success: false,
      error: '550',
    });
  });
});
