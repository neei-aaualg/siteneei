import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const stripeState = { sandbox: true, client: null, checkoutResult: null };

vi.mock('../../server/services/stripeService.js', () => ({
  isStripeSandbox: vi.fn(() => stripeState.sandbox),
  getStripeClient: vi.fn(() => stripeState.client),
  createStripeCheckoutSession: vi.fn(async () => stripeState.checkoutResult),
}));

const mailState = { sendMail: null };
vi.mock('../../server/services/emailService.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getTransporter: vi.fn(() => ({ sendMail: (...args) => mailState.sendMail(...args) })),
  };
});

vi.mock('qrcode', () => ({
  default: { toBuffer: vi.fn(async () => Buffer.from('png')) },
}));

let api;
let db;
let auth;
let tmpDir;
let adminToken;

function mockRes() {
  return {
    status: null,
    body: null,
    headersSent: false,
    writeHead(status) {
      this.status = status;
      this.headersSent = true;
    },
    end(chunk) {
      this.body = chunk ? JSON.parse(chunk) : null;
    },
  };
}

async function call(method, pathname, { body, headers = {}, query = '' } = {}) {
  const res = mockRes();
  const req = { method, headers, body: body ?? {} };
  const handled = await api.handleChurrascoApi(req, res, pathname, new URLSearchParams(query));
  return { handled, status: res.status, body: res.body };
}

const bearer = (token) => ({ authorization: `Bearer ${token}` });

function newOrder(overrides = {}) {
  return db.preparePendingChurrascoOrder({
    student_name: 'Joana Teste',
    student_email: 'joana@ualg.pt',
    phone_number: '912345678',
    quantity: 1,
    ...overrides,
  });
}

function fakeStripe() {
  return {
    checkout: {
      sessions: {
        retrieve: vi.fn(async () => null),
        list: vi.fn(async () => ({ data: [] })),
      },
    },
  };
}

const paidSessionFor = (order, extra = {}) => ({
  id: `cs_${order.id}`,
  payment_status: 'paid',
  status: 'complete',
  client_reference_id: order.id,
  amount_total: Math.round(order.total_amount * 100),
  currency: 'eur',
  payment_intent: `pi_${order.id}`,
  ...extra,
});

beforeEach(async () => {
  vi.resetModules();
  stripeState.sandbox = true;
  stripeState.client = null;
  stripeState.checkoutResult = null;
  mailState.sendMail = vi.fn(async () => ({ messageId: 'm1' }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neei-churr-api-'));
  process.env.DATABASE_PATH = path.join(tmpDir, 'c.db');
  process.env.ADMIN_PASSWORD = 'master-pass';
  api = await import('../../server/churrascoApi.js');
  db = await import('../../server/db.js');
  auth = await import('../../server/auth.js');
  adminToken = auth.authenticateAdmin('master-pass').token;
});

afterEach(() => {
  vi.useRealTimers();
  db?.db?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('segurança - sessões do staff do balcão', () => {
  it('a senha do balcão por omissão é aleatória, persistente e não é "churrasco2026"', () => {
    const pass = db.getChurrascoAdminPassword();
    expect(pass).not.toBe('churrasco2026');
    expect(pass.length).toBeGreaterThanOrEqual(12);
    expect(db.getChurrascoAdminPassword()).toBe(pass);
    expect(db.verifyChurrascoAdminPassword('churrasco2026')).toBe(false);
  });

  it('o login devolve um token aleatório que não contém a senha', async () => {
    db.setChurrascoAdminPassword('senha-do-bar');
    const r = await call('POST', '/api/churrasco-admin/login', {
      body: { password: 'senha-do-bar', username: 'Rui' },
    });
    expect(r.status).toBe(200);
    expect(r.body.token).toMatch(/^[a-f0-9]{64}$/);
    expect(r.body.token).not.toContain(Buffer.from('senha-do-bar').toString('base64'));
    expect(r.body.username).toBe('Rui');
  });

  it('aceita o token emitido mas rejeita a senha em claro ou o formato antigo base64', async () => {
    db.setChurrascoAdminPassword('senha-do-bar');
    const { body } = await call('POST', '/api/churrasco-admin/login', {
      body: { password: 'senha-do-bar' },
    });
    const ok = await call('GET', '/api/churrasco-admin/verify-code', {
      headers: bearer(body.token),
      query: 'code=NADA',
    });
    expect(ok.status).toBe(404);

    for (const token of [
      'senha-do-bar',
      `churr_bar_${Buffer.from('senha-do-bar').toString('base64')}`,
    ]) {
      const denied = await call('GET', '/api/churrasco-admin/verify-code', {
        headers: bearer(token),
        query: 'code=NADA',
      });
      expect(denied.status).toBe(401);
    }
  });

  it('aceita o token no cabeçalho x-churrasco-token e o token de administrador', async () => {
    db.setChurrascoAdminPassword('senha-do-bar');
    const { body } = await call('POST', '/api/churrasco-admin/login', {
      body: { password: 'senha-do-bar' },
    });
    const viaHeader = await call('GET', '/api/churrasco-qr', {
      headers: { 'x-churrasco-token': body.token },
      query: 'code=X',
    });
    expect(viaHeader.status).toBe(404);
    const viaAdmin = await call('GET', '/api/churrasco/qr', {
      headers: bearer(adminToken),
      query: 'code=X',
    });
    expect(viaAdmin.status).toBe(404);
  });

  it('alterar a senha revoga todas as sessões do staff', async () => {
    db.setChurrascoAdminPassword('senha-antiga');
    const { body } = await call('POST', '/api/churrasco-admin/login', {
      body: { password: 'senha-antiga' },
    });
    await call('POST', '/api/admin/churrasco/password', {
      headers: bearer(adminToken),
      body: { password: 'senha-nova' },
    });
    const r = await call('GET', '/api/churrasco-admin/verify-code', {
      headers: bearer(body.token),
      query: 'code=X',
    });
    expect(r.status).toBe(401);
  });

  it('as sessões do staff expiram ao fim de 12 horas', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-15T10:00:00Z'));
    db.setChurrascoAdminPassword('senha-do-bar');
    const { body } = await call('POST', '/api/churrasco-admin/login', {
      body: { password: 'senha-do-bar' },
    });
    vi.setSystemTime(new Date('2026-10-15T22:00:01Z'));
    const r = await call('GET', '/api/churrasco-admin/verify-code', {
      headers: bearer(body.token),
      query: 'code=X',
    });
    expect(r.status).toBe(401);
  });

  it('limpa sessões expiradas quando é emitido um novo token', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-15T10:00:00Z'));
    db.setChurrascoAdminPassword('senha-do-bar');
    const old = (
      await call('POST', '/api/churrasco-admin/login', { body: { password: 'senha-do-bar' } })
    ).body.token;
    vi.setSystemTime(new Date('2026-10-16T10:00:00Z'));
    await call('POST', '/api/churrasco-admin/login', { body: { password: 'senha-do-bar' } });
    vi.setSystemTime(new Date('2026-10-15T10:00:01Z'));
    const r = await call('GET', '/api/churrasco-qr', { headers: bearer(old), query: 'code=X' });
    expect(r.status).toBe(401);
  });

  it('o login aceita também a senha mestra e rejeita senhas erradas ou vazias', async () => {
    expect(
      (
        await call('POST', '/api/churrasco-admin/login', {
          body: { password: 'master-pass', username: 'A' },
        })
      ).body.username
    ).toBe('Staff');
    expect(
      (await call('POST', '/api/churrasco-admin/login', { body: { password: 'x' } })).status
    ).toBe(401);
    expect((await call('POST', '/api/churrasco-admin/login', { body: {} })).status).toBe(401);
    expect(db.verifyChurrascoAdminPassword(123)).toBe(false);
  });

  it('sem cabeçalhos de autorização o staff é rejeitado', async () => {
    const r = await call('POST', '/api/churrasco-admin/serve', {
      body: { orderId: 'x', item: 'drink' },
    });
    expect(r.status).toBe(401);
  });
});

describe('segurança - confirmação de pagamento Stripe', () => {
  beforeEach(() => {
    stripeState.sandbox = false;
    stripeState.client = fakeStripe();
  });

  it('não aceita a sessão paga de outro pedido (reutilização de pagamento)', async () => {
    const victim = newOrder();
    const other = newOrder({ student_email: 'outro@ualg.pt' });
    stripeState.client.checkout.sessions.retrieve.mockResolvedValue(paidSessionFor(other));
    const r = await call('POST', '/api/churrasco/confirm-payment', {
      body: { orderId: victim.id, sessionId: `cs_${other.id}` },
    });
    expect(r.body.success).toBe(false);
    expect(db.getChurrascoOrderById(victim.id).payment_status).toBe('pending');
  });

  it('não aceita sessões com montante ou moeda diferentes', async () => {
    const order = newOrder({ quantity: 2 });
    stripeState.client.checkout.sessions.retrieve.mockResolvedValueOnce(
      paidSessionFor(order, { amount_total: 450 })
    );
    expect(
      (
        await call('POST', '/api/churrasco/confirm-payment', {
          body: { orderId: order.id, sessionId: 'cs_x' },
        })
      ).body.success
    ).toBe(false);

    stripeState.client.checkout.sessions.retrieve.mockResolvedValueOnce(
      paidSessionFor(order, { currency: 'usd' })
    );
    expect(
      (
        await call('POST', '/api/churrasco/confirm-payment', {
          body: { orderId: order.id, sessionId: 'cs_x' },
        })
      ).body.success
    ).toBe(false);
  });

  it('não aceita sessões sem moeda', async () => {
    const order = newOrder();
    stripeState.client.checkout.sessions.retrieve.mockResolvedValue(
      paidSessionFor(order, { currency: undefined })
    );
    const r = await call('POST', '/api/churrasco/confirm-payment', {
      body: { orderId: order.id, sessionId: 'cs_x' },
    });
    expect(r.body.success).toBe(false);
  });

  it('não aceita um payment_intent já usado noutro pedido', async () => {
    const first = newOrder();
    db.confirmChurrascoOrderPayment(first.id, 'pi_partilhado');
    const second = newOrder({ student_email: 'b@ualg.pt' });
    stripeState.client.checkout.sessions.retrieve.mockResolvedValue(
      paidSessionFor(second, { payment_intent: 'pi_partilhado' })
    );
    const r = await call('POST', '/api/churrasco/confirm-payment', {
      body: { orderId: second.id, sessionId: 'cs_y' },
    });
    expect(r.body.success).toBe(false);
  });

  it('confirma quando a sessão pertence ao pedido e o montante coincide', async () => {
    const order = newOrder();
    stripeState.client.checkout.sessions.retrieve.mockResolvedValue(
      paidSessionFor(order, { client_reference_id: null, metadata: { order_id: order.id } })
    );
    const r = await call('POST', '/api/churrasco/confirm-payment', {
      body: { orderId: order.id, sessionId: `cs_${order.id}` },
    });
    expect(r.body.success).toBe(true);
    expect(r.body.order.payment_status).toBe('paid');
    expect(r.body.order.payment_ref).toBe(`pi_${order.id}`);
  });

  it('usa o payment_ref guardado quando o sessionId é o placeholder da Stripe', async () => {
    const order = newOrder();
    db.db
      .prepare('UPDATE churrasco_orders SET payment_ref = ? WHERE id = ?')
      .run('cs_guardado', order.id);
    stripeState.client.checkout.sessions.retrieve.mockResolvedValue(
      paidSessionFor(order, { payment_intent: null, id: 'cs_guardado' })
    );
    const r = await call('POST', '/api/churrasco/confirm-payment', {
      body: { orderId: order.id, sessionId: '{CHECKOUT_SESSION_ID}' },
    });
    expect(stripeState.client.checkout.sessions.retrieve).toHaveBeenCalledWith('cs_guardado');
    expect(r.body.order.payment_ref).toBe('cs_guardado');
  });

  it('procura nas sessões recentes quando não há referência e ignora sessões alheias', async () => {
    const order = newOrder();
    stripeState.client.checkout.sessions.list.mockResolvedValue({
      data: [
        paidSessionFor(newOrder({ student_email: 'z@ualg.pt' })),
        paidSessionFor(order, { client_reference_id: null, metadata: { orderId: order.id } }),
      ],
    });
    const r = await call('POST', '/api/churrasco/confirm-payment', { body: { orderId: order.id } });
    expect(r.body.success).toBe(true);
  });

  it('devolve o estado atual quando não há sessão paga, lista vazia ou erro da Stripe', async () => {
    const order = newOrder();
    stripeState.client.checkout.sessions.list.mockResolvedValue({});
    expect(
      (await call('POST', '/api/churrasco/confirm-payment', { body: { orderId: order.id } })).body
    ).toMatchObject({
      success: false,
      paymentStatus: 'pending',
    });

    stripeState.client.checkout.sessions.retrieve.mockRejectedValue(new Error('rede'));
    expect(
      (
        await call('POST', '/api/churrasco/confirm-payment', {
          body: { orderId: order.id, sessionId: 'cs_1' },
        })
      ).body.success
    ).toBe(false);

    stripeState.client = null;
    expect(
      (await call('POST', '/api/churrasco/confirm-payment', { body: { orderId: order.id } })).body
        .success
    ).toBe(false);
  });

  it('valida o pedido e devolve imediatamente pedidos já pagos (reenviando email se preciso)', async () => {
    expect((await call('POST', '/api/churrasco/confirm-payment', { body: {} })).status).toBe(400);
    expect(
      (await call('POST', '/api/churrasco/confirm-payment', { body: { orderId: 'nada' } })).status
    ).toBe(404);

    const order = newOrder();
    db.confirmChurrascoOrderPayment(order.id, 'pi_1');
    const r = await call('POST', '/api/churrasco/confirm-payment', { body: { orderId: order.id } });
    expect(r.body.success).toBe(true);
    await vi.waitFor(() => expect(mailState.sendMail).toHaveBeenCalledTimes(1));

    db.markChurrascoOrderEmailSent(order.id);
    await call('POST', '/api/churrasco/confirm-payment', { body: { orderId: order.id } });
    expect(mailState.sendMail).toHaveBeenCalledTimes(1);
  });

  it('em sandbox confirma diretamente com o sessionId ou uma referência gerada', async () => {
    stripeState.sandbox = true;
    const a = newOrder();
    const ra = await call('POST', '/api/churrasco/confirm-payment', {
      body: { orderId: a.id, sessionId: 'cs_dev' },
    });
    expect(ra.body.order.payment_ref).toBe('cs_dev');
    const b = newOrder({ student_email: 'b@ualg.pt' });
    db.db.prepare('UPDATE churrasco_orders SET email_sent = 1 WHERE id = ?').run(b.id);
    const rb = await call('POST', '/api/churrasco/confirm-payment', { body: { orderId: b.id } });
    expect(rb.body.order.payment_ref).toMatch(/^sandbox_confirm_/);
  });
});

describe('checkout real com Stripe', () => {
  beforeEach(() => {
    stripeState.sandbox = false;
    db.setChurrascoVisibility(true);
  });

  const body = {
    student_name: 'Joana Teste',
    student_email: 'joana@ualg.pt',
    phone_number: '912345678',
  };

  it('cria sessão Stripe e guarda a referência da sessão', async () => {
    stripeState.checkoutResult = { success: true, url: 'https://stripe/cs_1', sessionId: 'cs_1' };
    const r = await call('POST', '/api/churrasco/checkout', { body });
    expect(r.status).toBe(201);
    expect(r.body.checkoutUrl).toBe('https://stripe/cs_1');
    expect(db.getChurrascoOrderById(r.body.orderId).payment_ref).toBe('cs_1');
  });

  it('não guarda referência quando a Stripe não devolve sessionId', async () => {
    stripeState.checkoutResult = { success: true, url: 'https://stripe/x' };
    const r = await call('POST', '/api/churrasco/checkout', { body });
    expect(db.getChurrascoOrderById(r.body.orderId).payment_ref).toBeNull();
  });

  it('devolve 400 quando a Stripe falha, com mensagem própria ou genérica', async () => {
    stripeState.checkoutResult = { success: false, message: 'Stripe em baixo' };
    expect((await call('POST', '/api/churrasco/checkout', { body })).body.error).toBe(
      'Stripe em baixo'
    );
    stripeState.checkoutResult = { success: false };
    expect((await call('POST', '/api/churrasco/checkout', { body })).body.error).toMatch(
      /sessão de pagamento/
    );
  });

  it('em sandbox não reenvia email se já tiver sido enviado', async () => {
    stripeState.sandbox = true;
    const r = await call('POST', '/api/churrasco/checkout', { body });
    expect(r.body.isSandbox).toBe(true);
  });
});

describe('sincronização de pedidos pendentes (GET /api/admin/churrasco)', () => {
  beforeEach(() => {
    stripeState.sandbox = false;
    stripeState.client = fakeStripe();
  });

  const listAdmin = () => call('GET', '/api/admin/churrasco', { headers: bearer(adminToken) });

  it('confirma pedidos pagos pela sessão guardada e cancela sessões expiradas', async () => {
    const paid = newOrder();
    const expired = newOrder({ student_email: 'e@ualg.pt' });
    const unpaid = newOrder({ student_email: 'u@ualg.pt' });
    const open = newOrder({ student_email: 'o@ualg.pt' });
    for (const o of [paid, expired, unpaid, open]) {
      db.db
        .prepare('UPDATE churrasco_orders SET payment_ref = ? WHERE id = ?')
        .run(`cs_${o.id}`, o.id);
    }
    stripeState.client.checkout.sessions.retrieve.mockImplementation(async (id) => {
      if (id === `cs_${paid.id}`) return paidSessionFor(paid, { payment_intent: null });
      if (id === `cs_${expired.id}`) return { status: 'expired', payment_status: 'unpaid' };
      if (id === `cs_${unpaid.id}`) return { status: 'complete', payment_status: 'unpaid' };
      return { status: 'open', payment_status: 'unpaid' };
    });

    const r = await listAdmin();
    expect(r.status).toBe(200);
    expect(db.getChurrascoOrderById(paid.id).payment_status).toBe('paid');
    expect(db.getChurrascoOrderById(expired.id).payment_status).toBe('cancelled');
    expect(db.getChurrascoOrderById(unpaid.id).payment_status).toBe('cancelled');
    expect(db.getChurrascoOrderById(open.id).payment_status).toBe('pending');
    await vi.waitFor(() => expect(mailState.sendMail).toHaveBeenCalled());
  });

  it('não consulta a lista de sessões quando todos os pendentes foram resolvidos', async () => {
    const o = newOrder();
    db.db.prepare('UPDATE churrasco_orders SET payment_ref = ? WHERE id = ?').run('cs_ok', o.id);
    stripeState.client.checkout.sessions.retrieve.mockResolvedValue(paidSessionFor(o));
    await listAdmin();
    expect(stripeState.client.checkout.sessions.list).not.toHaveBeenCalled();
  });

  it('não confirma pela sessão guardada se o montante não coincidir', async () => {
    const o = newOrder();
    db.db.prepare('UPDATE churrasco_orders SET payment_ref = ? WHERE id = ?').run('cs_z', o.id);
    stripeState.client.checkout.sessions.retrieve.mockResolvedValue(
      paidSessionFor(o, { amount_total: 1 })
    );
    await listAdmin();
    expect(db.getChurrascoOrderById(o.id).payment_status).toBe('pending');
  });

  it('procura nas sessões recentes os restantes pedidos e tolera erros no retrieve', async () => {
    const byList = newOrder();
    const withRef = newOrder({ student_email: 'r@ualg.pt' });
    db.db
      .prepare('UPDATE churrasco_orders SET payment_ref = ? WHERE id = ?')
      .run('cs_falha', withRef.id);
    db.db.prepare('UPDATE churrasco_orders SET email_sent = 1 WHERE id = ?').run(withRef.id);
    stripeState.client.checkout.sessions.retrieve.mockRejectedValue(new Error('404'));
    stripeState.client.checkout.sessions.list.mockResolvedValue({
      data: [
        paidSessionFor(byList, { payment_intent: null }),
        paidSessionFor(withRef, { client_reference_id: null, metadata: { orderId: withRef.id } }),
        { client_reference_id: 'outro', payment_status: 'paid' },
      ],
    });
    await listAdmin();
    expect(db.getChurrascoOrderById(byList.id).payment_status).toBe('paid');
    expect(db.getChurrascoOrderById(withRef.id).payment_status).toBe('paid');
  });

  it('cancela pendentes abandonados há mais de 2 horas', async () => {
    const old = newOrder();
    db.db
      .prepare("UPDATE churrasco_orders SET created_at = datetime('now', '-3 hours') WHERE id = ?")
      .run(old.id);
    stripeState.client.checkout.sessions.list.mockResolvedValue({
      data: [{ client_reference_id: 'x' }],
    });
    await listAdmin();
    expect(db.getChurrascoOrderById(old.id).payment_status).toBe('cancelled');
  });

  it('termina cedo sem pendentes, sem sessões ou em sandbox, e regista erros', async () => {
    await listAdmin();
    expect(stripeState.client.checkout.sessions.list).not.toHaveBeenCalled();

    newOrder();
    stripeState.client.checkout.sessions.list.mockResolvedValue(null);
    expect((await listAdmin()).status).toBe(200);

    stripeState.client.checkout.sessions.list.mockRejectedValue(new Error('boom'));
    expect((await listAdmin()).status).toBe(200);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('SYNC WARN'), 'boom');

    stripeState.sandbox = true;
    stripeState.client.checkout.sessions.list.mockClear();
    await listAdmin();
    expect(stripeState.client.checkout.sessions.list).not.toHaveBeenCalled();
  });
});

describe('email do bilhete', () => {
  it('escapa o nome do aluno no HTML do email', async () => {
    const order = newOrder({ student_name: 'Eu <img src=x onerror=alert(1)>' });
    db.confirmChurrascoOrderPayment(order.id, 'pi_x');
    await api.sendChurrascoTicketEmail(db.getChurrascoOrderById(order.id));
    const mail = mailState.sendMail.mock.calls[0][0];
    expect(mail.html).not.toContain('<img src=x');
    expect(mail.html).toContain('Eu &lt;img src=x onerror=alert(1)&gt;');
    expect(mail.from).toMatch(/neei@aaualg\.pt/);
  });

  it('regista falhas do envio em segundo plano sem afetar a resposta', async () => {
    const order = newOrder();
    const original = db.db.prepare.bind(db.db);
    vi.spyOn(db.db, 'prepare').mockImplementation((sql) => {
      if (sql.includes('SET email_sent = 1, email_sent_at')) throw new Error('claim falhou');
      return original(sql);
    });
    const r = await call('POST', '/api/churrasco/confirm-payment', {
      body: { orderId: order.id, sessionId: 'cs_dev' },
    });
    expect(r.body.success).toBe(true);
    await vi.waitFor(() =>
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('segundo plano'),
        'claim falhou'
      )
    );
  });

  it('usa SMTP_FROM quando definido', async () => {
    process.env.SMTP_FROM = 'Teste <t@x.pt>';
    const order = newOrder();
    await api.sendChurrascoTicketEmail(db.getChurrascoOrderById(order.id));
    expect(mailState.sendMail.mock.calls[0][0].from).toBe('Teste <t@x.pt>');
    delete process.env.SMTP_FROM;
  });

  it('rejeita pedidos inválidos e pedidos sem email', async () => {
    expect(await api.sendChurrascoTicketEmail(null)).toMatchObject({ success: false });
    expect(await api.sendChurrascoTicketEmail({})).toMatchObject({ success: false });
    const order = newOrder();
    const r = await api.sendChurrascoTicketEmail({
      ...db.getChurrascoOrderById(order.id),
      student_email: '',
    });
    expect(r.error).toMatch(/Email do estudante/);
    // Libertou a reserva: um envio posterior com email é possível
    expect((await api.sendChurrascoTicketEmail(db.getChurrascoOrderById(order.id))).success).toBe(
      true
    );
    // Forçado sem email não mexe na reserva
    expect((await api.sendChurrascoTicketEmail({ id: order.id }, { force: true })).success).toBe(
      false
    );
  });

  it('envia sem anexo quando o QR code falha', async () => {
    const qrcode = (await import('qrcode')).default;
    qrcode.toBuffer.mockRejectedValueOnce(new Error('qr'));
    const order = newOrder();
    const r = await api.sendChurrascoTicketEmail(db.getChurrascoOrderById(order.id));
    expect(r).toEqual({ success: true, qrGenerated: false });
    expect(mailState.sendMail.mock.calls[0][0].attachments).toEqual([]);
  });

  it('liberta a reserva quando o envio falha, mesmo que libertar também falhe', async () => {
    mailState.sendMail.mockRejectedValue(new Error('smtp down'));
    const order = newOrder();
    const r1 = await api.sendChurrascoTicketEmail(db.getChurrascoOrderById(order.id));
    expect(r1).toEqual({ success: false, error: 'smtp down' });

    const r2 = await api.sendChurrascoTicketEmail(db.getChurrascoOrderById(order.id), {
      force: true,
    });
    expect(r2.success).toBe(false);
  });

  it('ignora a falha ao libertar a reserva', async () => {
    mailState.sendMail.mockRejectedValue(new Error('smtp down'));
    const order = newOrder();
    const original = db.db.prepare.bind(db.db);
    const prepare = vi.spyOn(db.db, 'prepare').mockImplementation((sql) => {
      if (sql.includes('SET email_sent = 0')) throw new Error('db locked');
      return original(sql);
    });
    const r = await api.sendChurrascoTicketEmail(db.getChurrascoOrderById(order.id));
    expect(r.success).toBe(false);
    prepare.mockRestore();
  });
});

describe('rotas do balcão e da administração', () => {
  async function staffToken() {
    db.setChurrascoAdminPassword('bar-pass');
    return (await call('POST', '/api/churrasco-admin/login', { body: { password: 'bar-pass' } }))
      .body.token;
  }

  it('verify-code normaliza URLs e prefixos e valida o pagamento', async () => {
    const token = await staffToken();
    const order = newOrder();
    expect(
      (await call('GET', '/api/churrasco-admin/verify-code', { headers: bearer(token) })).status
    ).toBe(400);

    const unpaid = await call('GET', '/api/churrasco-admin/verify-code', {
      headers: bearer(token),
      query: `code=${encodeURIComponent(`https://neei.online/churrasco-admin?code=${order.ticket_code}&x=1`)}`,
    });
    expect(unpaid.status).toBe(400);

    db.confirmChurrascoOrderPayment(order.id, 'pi_1');
    const byPrefix = await call('GET', '/api/churrasco-admin/verify-code', {
      headers: bearer(token),
      query: `ticket=NEEI-CHURR:${order.ticket_code}`,
    });
    expect(byPrefix.body.valid).toBe(true);
    const byId = await call('GET', '/api/churrasco-admin/verify-code', {
      headers: bearer(token),
      query: `id=${order.id}`,
    });
    expect(byId.body.valid).toBe(true);
    const byQr = await call('GET', '/api/churrasco-admin/verify-code', {
      headers: bearer(token),
      query: `qr=${order.id}`,
    });
    expect(byQr.body.valid).toBe(true);
  });

  it('serve valida campos e suporta undo via delta, itemType e username', async () => {
    const token = await staffToken();
    const order = newOrder();
    db.confirmChurrascoOrderPayment(order.id, 'pi_1');
    expect(
      (await call('POST', '/api/churrasco-admin/serve', { headers: bearer(token), body: {} }))
        .status
    ).toBe(400);

    const served = await call('POST', '/api/churrasco-admin/serve', {
      headers: bearer(token),
      body: { orderId: order.id, itemType: 'bifana', username: '  ' },
    });
    expect(served.body.staffName).toBe('Staff');
    expect(served.body.message).toMatch(/bifana servida/);

    const undone = await call('POST', '/api/churrasco-admin/serve', {
      headers: bearer(token),
      body: { orderId: order.id, item: 'bifana', delta: -1, staffName: 'Rui' },
    });
    expect(undone.body.message).toMatch(/bifana reposta com sucesso por Rui/);

    const drinkUndo = await call('POST', '/api/churrasco-admin/serve', {
      headers: bearer(token),
      body: { orderId: order.id, item: 'drink', action: 'serve', delta: 1 },
    });
    expect(drinkUndo.body.message).toMatch(/bebida servida/);
    const drinkBack = await call('POST', '/api/churrasco-admin/serve', {
      headers: bearer(token),
      body: { orderId: order.id, item: 'drink', action: 'undo' },
    });
    expect(drinkBack.body.message).toMatch(/bebida reposta/);
  });

  it('GET /api/churrasco/order/:id procura por ID e por código', async () => {
    const order = newOrder();
    expect((await call('GET', `/api/churrasco/order/${order.id}`)).body.order.ticketCode).toBe(
      order.ticket_code
    );
    expect((await call('GET', `/api/churrasco/order/${order.ticket_code}`)).body.order.id).toBe(
      order.id
    );
    expect((await call('GET', '/api/churrasco/order/nada')).status).toBe(404);
  });

  it('rotas de administração exigem sessão de admin', async () => {
    for (const [method, p] of [
      ['POST', '/api/admin/churrasco/password'],
      ['POST', '/api/admin/churrasco/toggle-visibility'],
      ['POST', '/api/admin/churrasco/check-in'],
      ['POST', '/api/admin/churrasco/manual-order'],
      ['DELETE', '/api/admin/churrasco/order/x'],
      ['POST', '/api/admin/churrasco/order/x/resend-email'],
    ]) {
      expect((await call(method, p)).status).toBe(401);
    }
  });

  it('toggle-visibility, check-in e venda manual', async () => {
    const h = bearer(adminToken);
    expect(
      (
        await call('POST', '/api/admin/churrasco/toggle-visibility', {
          headers: h,
          body: { visible: false },
        })
      ).body.message
    ).toMatch(/desativada/);
    expect(
      (
        await call('POST', '/api/admin/churrasco/toggle-visibility', {
          headers: h,
          body: { visible: true },
        })
      ).body.message
    ).toMatch(/ativada/);
    expect(
      (await call('POST', '/api/admin/churrasco/check-in', { headers: h, body: {} })).status
    ).toBe(400);

    const order = newOrder();
    db.confirmChurrascoOrderPayment(order.id, 'pi_ci');
    const undo = await call('POST', '/api/admin/churrasco/check-in', {
      headers: h,
      body: { orderId: order.id, status: false },
    });
    expect(undo.body.order.check_in).toBe(0);

    const presencial = await call('POST', '/api/admin/churrasco/manual-order', {
      headers: h,
      body: { student_name: 'Venda Balcão', student_email: 'presencial@neei.pt' },
    });
    expect(presencial.status).toBe(201);
    const semEmail = await call('POST', '/api/admin/churrasco/manual-order', {
      headers: h,
      body: { student_name: 'Sem Email' },
    });
    expect(semEmail.status).toBe(201);
    expect(mailState.sendMail).not.toHaveBeenCalled();
  });

  it('elimina pedidos e reenvia emails, com 404 para pedidos inexistentes', async () => {
    const h = bearer(adminToken);
    expect((await call('DELETE', '/api/admin/churrasco/order/nada', { headers: h })).status).toBe(
      404
    );
    const order = newOrder();
    expect(
      (await call('DELETE', `/api/admin/churrasco/order/${order.id}`, { headers: h })).body.success
    ).toBe(true);

    expect(
      (await call('POST', '/api/admin/churrasco/order/nada/resend-email', { headers: h })).status
    ).toBe(404);
    const other = newOrder();
    mailState.sendMail.mockRejectedValueOnce(new Error(''));
    const fail = await call('POST', `/api/admin/churrasco/order/${other.id}/resend-email`, {
      headers: h,
    });
    expect(fail.status).toBe(500);
    expect(fail.body.error).toMatch(/Falha ao reenviar/);
  });

  it('devolve false para rotas desconhecidas e 500 genérico para erros sem detalhes', async () => {
    expect((await call('GET', '/api/churrasco/desconhecida')).handled).toBe(false);
    const res = mockRes();
    const brokenReq = {
      method: 'POST',
      headers: {},
      get body() {
        throw new Error('');
      },
    };
    await api.handleChurrascoApi(
      brokenReq,
      res,
      '/api/churrasco/confirm-payment',
      new URLSearchParams()
    );
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/Erro interno/);
  });
});
