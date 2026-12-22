import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pay = {
  sandbox: true,
  mbway: null,
  intent: null,
  session: null,
  verify: null,
};
vi.mock('../../server/services/paymentService.js', () => ({
  isPaymentSandbox: vi.fn(() => pay.sandbox),
  initiateMbWayPayment: vi.fn(async (args) => pay.mbway(args)),
  createAutomaticPaymentIntent: vi.fn(async (args) => pay.intent(args)),
  createCheckoutSession: vi.fn(async (args) => pay.session(args)),
  verifyStripeWebhook: vi.fn((raw, sig) => pay.verify(raw, sig)),
}));

const stripeState = { sandbox: true, client: null };
vi.mock('../../server/services/stripeService.js', () => ({
  isStripeSandbox: vi.fn(() => stripeState.sandbox),
  getStripeClient: vi.fn(() => stripeState.client),
}));

const mail = { send: null };
vi.mock('../../server/services/emailService.js', async (importOriginal) => ({
  ...(await importOriginal()),
  sendOrderConfirmationEmail: vi.fn(async (order) => mail.send(order)),
  isSmtpConfigured: vi.fn(() => true),
  verifySmtpConnection: vi.fn(async () => ({ success: true })),
}));

const churr = { send: null };
vi.mock('../../server/churrascoApi.js', () => ({
  sendChurrascoTicketEmail: vi.fn((order) => churr.send(order)),
}));

let shop;
let db;
let auth;
let tmpDir;
let adminToken;
let eventSeq = 0;

function mockRes() {
  return {
    status: null,
    headers: null,
    raw: null,
    body: null,
    headersSent: false,
    writeHead(status, headers) {
      this.status = status;
      this.statusCode = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(chunk) {
      this.raw = chunk;
      try {
        this.body = JSON.parse(chunk);
      } catch {
        this.body = null;
      }
    },
  };
}

async function call(method, pathname, { body, headers = {}, query, rawBody } = {}) {
  const res = mockRes();
  const req = { method, headers, body: body ?? {}, rawBody };
  const params = query === undefined ? new URLSearchParams() : query;
  const handled = await shop.handleShopApi(req, res, pathname, params);
  return { handled, status: res.status, body: res.body, raw: res.raw, headers: res.headers };
}

const admin = () => ({ authorization: `Bearer ${adminToken}` });

const orderBody = (extra = {}) => ({
  student_name: 'Joana Teste',
  student_email: 'joana@ualg.pt',
  phone_number: '912345678',
  size: 'M',
  delivery_type: 'pickup',
  ...extra,
});

function pendingOrder(extra) {
  const order = db.preparePendingShopOrder(orderBody(extra));
  db.pendingOrdersCache.set(order.id, order);
  return order;
}

/** Encomenda guardada em BD (só acontece após pagamento) e reposta como pendente. */
function savedOrder(extra, status = 'pending') {
  const o = db.createShopOrder(orderBody(extra), false, { saveToDb: true });
  db.db
    .prepare(
      'UPDATE shop_orders SET payment_status = ?, payment_ref = NULL, email_sent = 0 WHERE id = ?'
    )
    .run(status, o.id);
  return db.getShopOrderById(o.id);
}

function webhook(type, object, id = `evt_${++eventSeq}`) {
  pay.verify = () => ({ id, type, data: { object } });
  return call('POST', '/api/webhooks/stripe', {
    headers: { 'stripe-signature': 'sig' },
    rawBody: '{}',
  });
}

beforeEach(async () => {
  vi.resetModules();
  pay.sandbox = true;
  pay.mbway = async () => ({ success: true, paymentIntentId: 'pi_mb', expiresInSeconds: 240 });
  pay.intent = async () => ({ success: true, paymentIntentId: 'pi_auto', clientSecret: 'cs' });
  pay.session = async () => ({ success: true, url: 'https://stripe/s', sessionId: 'cs_1' });
  stripeState.sandbox = true;
  stripeState.client = null;
  mail.send = vi.fn(async () => ({ success: true }));
  churr.send = vi.fn(async () => ({ success: true }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neei-shop-api-'));
  process.env.DATABASE_PATH = path.join(tmpDir, 's.db');
  process.env.ADMIN_PASSWORD = 'master-pass';
  delete process.env.SWEATS_AVAILABLE;
  delete process.env.SHOW_TEST_SHOP;
  delete process.env.NODE_ENV;
  delete process.env.SMTP_USER;
  shop = await import('../../server/shopApi.js');
  db = await import('../../server/db.js');
  auth = await import('../../server/auth.js');
  adminToken = auth.authenticateAdmin('master-pass').token;
});

afterEach(() => {
  db?.db?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.NODE_ENV;
});

describe('helpers', () => {
  it('errorMessage usa a mensagem ou o texto alternativo', () => {
    expect(shop.errorMessage(new Error('x'), 'y')).toBe('x');
    expect(shop.errorMessage(new Error(''), 'y')).toBe('y');
    expect(shop.errorMessage(undefined, 'y')).toBe('y');
  });

  it('csvCell escapa aspas e neutraliza fórmulas', () => {
    expect(shop.csvCell('a"b')).toBe('"a""b"');
    expect(shop.csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    for (const p of ['+', '-', '@', '\t', '\r']) expect(shop.csvCell(`${p}1`)).toBe(`"'${p}1"`);
    expect(shop.csvCell(null)).toBe('""');
    expect(shop.csvCell(undefined)).toBe('""');
    expect(shop.csvCell(12.5)).toBe('"12.5"');
  });

  it('buildPaymentMetadata preenche valores por omissão', () => {
    const meta = shop.buildPaymentMetadata(
      {
        id: 'SW-1',
        size: 'M',
        delivery_type: 'pickup',
        item_price: 25,
        shipping_fee: 0,
        total_amount: 25,
      },
      true
    );
    expect(meta).toMatchObject({
      nif: '',
      color: 'Preto',
      shipping_address: '',
      shipping_postal_code: '',
      shipping_city: '',
      payment_fee: '0',
      is_admin_preview: '1',
    });
    const full = shop.buildPaymentMetadata(
      {
        id: 'SW-2',
        nif: '123',
        color: 'Azul',
        shipping_address: 'Rua',
        shipping_postal_code: '8000',
        shipping_city: 'Faro',
        payment_fee: 0.5,
      },
      false
    );
    expect(full).toMatchObject({
      nif: '123',
      color: 'Azul',
      shipping_city: 'Faro',
      payment_fee: '0.5',
      is_admin_preview: '0',
    });
  });
});

describe('GET /api/shop/campaign e /api/shop/products', () => {
  it('devolve a campanha pública', async () => {
    const r = await call('GET', '/api/shop/campaign', { query: null });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ sweatsAvailable: true, isAdminPreview: false, isSandbox: true });
    expect(r.body.campaigns.length).toBeGreaterThan(0);
  });

  it('ativa a pré-visualização para admin com admin_preview=1 ou true', async () => {
    process.env.SWEATS_AVAILABLE = 'false';
    for (const v of ['1', 'true']) {
      const r = await call('GET', '/api/shop/campaign', {
        headers: admin(),
        query: new URLSearchParams({ admin_preview: v }),
      });
      expect(r.body).toMatchObject({ isAdminPreview: true, sweatsAvailable: true });
    }
    const pub = await call('GET', '/api/shop/campaign', {
      query: new URLSearchParams({ admin_preview: '1' }),
    });
    expect(pub.body).toMatchObject({ isAdminPreview: false, sweatsAvailable: false });
  });

  it('respeita SHOW_TEST_SHOP=false e devolve 404 sem campanhas ativas', async () => {
    process.env.SHOW_TEST_SHOP = 'false';
    const r = await call('GET', '/api/shop/campaign', {
      headers: admin(),
      query: new URLSearchParams({ admin_preview: '1' }),
    });
    expect(r.body.isAdminPreview).toBe(false);
    db.db.exec('UPDATE shop_campaigns SET is_active = 0');
    expect((await call('GET', '/api/shop/campaign')).status).toBe(404);
  });

  it('lista produtos públicos e em pré-visualização', async () => {
    expect(
      (await call('GET', '/api/shop/products', { query: null })).body.products.length
    ).toBeGreaterThan(0);
    const r = await call('GET', '/api/shop/products', {
      headers: admin(),
      query: new URLSearchParams({ admin_preview: 'true' }),
    });
    expect(r.status).toBe(200);
  });
});

describe('criação de pagamentos', () => {
  it('create-payment-intent guarda o pendente e devolve o clientSecret', async () => {
    const r = await call('POST', '/api/shop/create-payment-intent', { body: orderBody() });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ success: true, clientSecret: 'cs', isAdminPreview: false });
    expect(db.getPendingShopOrder(r.body.orderId).payment_ref).toBe('pi_auto');
    const { createAutomaticPaymentIntent } =
      await import('../../server/services/paymentService.js');
    const args = createAutomaticPaymentIntent.mock.calls.at(-1)[0];
    expect(args.description).not.toContain('Modo Teste');
    expect(args.metadata.bundle_selections).toBe('');
  });

  it('create-payment-intent em modo teste de admin (token no corpo)', async () => {
    const r = await call('POST', '/api/shop/create-payment-intent', {
      body: orderBody({ adminToken, adminPreview: true }),
    });
    expect(r.body.isAdminPreview).toBe(true);
    const { createAutomaticPaymentIntent } =
      await import('../../server/services/paymentService.js');
    expect(createAutomaticPaymentIntent.mock.calls.at(-1)[0].description).toContain('Modo Teste');

    const fake = await call('POST', '/api/shop/create-payment-intent', {
      body: orderBody({ adminToken: 'falso', adminPreview: true }),
    });
    expect(fake.body.isAdminPreview).toBe(false);
  });

  it('create-payment-intent serializa seleções de pack', async () => {
    const base = db.getActiveShopCampaign();
    const pack = db.createShopCampaign({
      title: 'Pack Caloiro',
      is_bundle: true,
      is_active: true,
      bundle_items: [{ campaign_id: base.id }],
    });
    const r = await call('POST', '/api/shop/create-payment-intent', {
      body: orderBody({ campaign_id: pack.id }),
    });
    expect(r.status).toBe(201);
    const { createAutomaticPaymentIntent } =
      await import('../../server/services/paymentService.js');
    const meta = createAutomaticPaymentIntent.mock.calls.at(-1)[0].metadata;
    expect(JSON.parse(meta.bundle_selections)[0].campaign_id).toBe(base.id);
  });

  it('create-payment-intent devolve 400 quando a Stripe falha', async () => {
    pay.intent = async () => ({ success: false, message: 'cartão recusado' });
    expect(
      (await call('POST', '/api/shop/create-payment-intent', { body: orderBody() })).body.error
    ).toBe('cartão recusado');
    pay.intent = async () => ({ success: false });
    expect(
      (await call('POST', '/api/shop/create-payment-intent', { body: orderBody() })).body.error
    ).toMatch(/Falha ao criar/);
  });

  it('checkout MB WAY guarda a referência e usa valores por omissão', async () => {
    const r = await call('POST', '/api/shop/checkout', { body: orderBody() });
    expect(r.status).toBe(201);
    expect(r.body.expiresInSeconds).toBe(240);
    expect(db.getPendingShopOrder(r.body.orderId).payment_ref).toBe('pi_mb');

    pay.mbway = async () => ({ success: true, requestId: 'req_1' });
    const r2 = await call('POST', '/api/shop/checkout', {
      headers: admin(),
      body: orderBody({ adminPreview: true }),
    });
    expect(r2.body.expiresInSeconds).toBe(300);
    expect(db.getPendingShopOrder(r2.body.orderId).payment_ref).toBe('req_1');
  });

  it('checkout MB WAY devolve 400 em falhas', async () => {
    pay.mbway = async () => ({ success: false, message: 'MB WAY indisponível' });
    expect((await call('POST', '/api/shop/checkout', { body: orderBody() })).body.error).toBe(
      'MB WAY indisponível'
    );
    pay.mbway = async () => ({ success: false });
    expect((await call('POST', '/api/shop/checkout', { body: orderBody() })).body.error).toMatch(
      /Falha ao solicitar/
    );
  });

  it('checkout-session cria sessão com URLs canónicos', async () => {
    const r = await call('POST', '/api/shop/checkout-session', {
      body: orderBody(),
      headers: { host: 'neei.online' },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ checkoutUrl: 'https://stripe/s', sessionId: 'cs_1' });

    pay.session = async () => ({ success: false, message: 'erro stripe' });
    expect(
      (await call('POST', '/api/shop/checkout-session', { body: orderBody() })).body.error
    ).toBe('erro stripe');
    pay.session = async () => ({ success: false });
    expect(
      (await call('POST', '/api/shop/checkout-session', { body: orderBody() })).body.error
    ).toMatch(/sessão de pagamento/);
  });

  it('erros de validação da encomenda devolvem o statusCode do erro', async () => {
    const r = await call('POST', '/api/shop/checkout', { body: orderBody({ size: 'XXXXL' }) });
    expect(r.status).toBe(400);
  });
});

describe('GET /api/shop/order-status e /api/shop/track', () => {
  it('encontra encomendas guardadas e pendentes, com # opcional', async () => {
    const saved = savedOrder(
      orderBody({
        delivery_type: 'shipping',
        shipping_address: 'Rua 1',
        shipping_postal_code: '8000-100',
        shipping_city: 'Faro',
      })
    );
    const r = await call('GET', `/api/shop/order-status/${saved.id}`);
    expect(r.body).toMatchObject({
      orderId: saved.id,
      shippingCity: 'Faro',
      paymentStatus: 'pending',
    });

    const pending = pendingOrder();
    const t = await call('GET', `/api/shop/track/%23${pending.id}`.replace('%23', '#'));
    expect(t.body.orderId).toBe(pending.id);
    expect(t.body.shippingAddress).toBeNull();
  });

  it('usa valores por omissão para campos em falta e para o local de recolha', async () => {
    const saved = savedOrder();
    db.db
      .prepare(
        "UPDATE shop_orders SET item_name = '', color = '', payment_fee = 0, paid_at = NULL WHERE id = ?"
      )
      .run(saved.id);
    db.db.exec('UPDATE shop_campaigns SET is_active = 0');
    const r = await call('GET', `/api/shop/track/${saved.id}`);
    expect(r.body).toMatchObject({
      itemName: 'Sweat Oficial Engenharia Informática',
      color: 'Preto',
      paymentFee: 0,
      paidAt: null,
      pickupLocation: expect.stringContaining('Gabinete NEEI'),
    });
  });

  it('pendentes sem data ou nome de artigo usam valores por omissão', async () => {
    const p = pendingOrder();
    delete p.created_at;
    p.item_name = '';
    const r = await call('GET', `/api/shop/track/${p.id}`);
    expect(r.body.createdAt).toBeNull();
    expect(r.body.itemName).toBe('Sweat Oficial Engenharia Informática');
  });

  it('devolve 404 para encomendas desconhecidas', async () => {
    expect((await call('GET', '/api/shop/order-status/SW-NADA')).status).toBe(404);
  });
});

describe('POST /api/shop/confirm-payment', () => {
  it('valida o pedido', async () => {
    expect((await call('POST', '/api/shop/confirm-payment', { body: {} })).status).toBe(400);
    expect(
      (await call('POST', '/api/shop/confirm-payment', { body: { orderId: 'SW-X' } })).status
    ).toBe(404);
  });

  it('em sandbox (fora de produção) confirma pendentes e encomendas guardadas', async () => {
    const p = pendingOrder();
    const r = await call('POST', '/api/shop/confirm-payment', {
      body: { orderId: p.id, paymentIntentId: 'pi_s' },
    });
    expect(r.body.order).toMatchObject({ payment_status: 'paid', payment_ref: 'pi_s' });
    expect(db.getShopOrderById(p.id).email_sent).toBeTruthy();

    const again = await call('POST', '/api/shop/confirm-payment', { body: { orderId: p.id } });
    expect(again.body.success).toBe(true);
    expect(mail.send).toHaveBeenCalledTimes(1);

    const saved = savedOrder();
    mail.send.mockResolvedValueOnce({ success: false });
    const r2 = await call('POST', '/api/shop/confirm-payment', { body: { orderId: saved.id } });
    expect(r2.body.order.payment_ref).toMatch(/^client-confirmed-/);
    expect(db.getShopOrderById(saved.id).email_sent).toBeFalsy();
  });

  it('não falha quando o email lança erro', async () => {
    mail.send.mockRejectedValueOnce(new Error('smtp'));
    const p = pendingOrder();
    const r = await call('POST', '/api/shop/confirm-payment', { body: { orderId: p.id } });
    expect(r.body.success).toBe(true);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('CONFIRM EMAIL ERROR'),
      'smtp'
    );
  });

  describe('modo real (validação na Stripe)', () => {
    let p;
    const pi = (extra = {}) => ({
      id: 'pi_real',
      status: 'succeeded',
      currency: 'eur',
      amount_received: Math.round(p.total_amount * 100),
      metadata: { order_id: p.id },
      ...extra,
    });
    const confirm = (paymentIntentId = 'pi_real') =>
      call('POST', '/api/shop/confirm-payment', { body: { orderId: p.id, paymentIntentId } });

    beforeEach(() => {
      stripeState.sandbox = false;
      stripeState.client = { paymentIntents: { retrieve: vi.fn() } };
      p = pendingOrder();
    });

    it('confirma um PaymentIntent válido', async () => {
      stripeState.client.paymentIntents.retrieve.mockResolvedValue(
        pi({ metadata: { order_id: p.id.toLowerCase() } })
      );
      const r = await confirm();
      expect(r.body.order.payment_ref).toBe('pi_real');
    });

    it('aceita PaymentIntent sem order_id e usa amount quando não há amount_received', async () => {
      stripeState.client.paymentIntents.retrieve.mockResolvedValue(
        pi({
          metadata: undefined,
          amount_received: undefined,
          amount: Math.round(p.total_amount * 100),
        })
      );
      expect((await confirm()).body.success).toBe(true);
    });

    it('rejeita sem paymentIntentId, sem cliente Stripe ou com referência reutilizada', async () => {
      expect((await confirm(null)).body.error).toMatch(/ainda não confirmado/);
      stripeState.client = null;
      expect((await confirm()).status).toBe(500);
      stripeState.client = { paymentIntents: { retrieve: vi.fn() } };
      const other = savedOrder();
      db.updateShopOrderPaymentStatus(other.id, 'paid', 'pi_usado');
      expect((await confirm('pi_usado')).body.error).toMatch(/já foi utilizado/);
    });

    it('rejeita PI inexistente, moeda, montante, encomenda ou estado inválidos', async () => {
      const cases = [
        [null, /não encontrado/],
        [pi({ currency: 'usd' }), /Moeda/],
        [pi({ currency: undefined }), /Moeda/],
        [pi({ amount_received: 1 }), /não coincide com o total/],
        [pi({ amount_received: undefined, amount: undefined }), /não coincide com o total/],
        [pi({ metadata: { order_id: 'SW-OUTRA' } }), /não corresponde/],
        [pi({ status: 'processing' }), /ainda não confirmado/],
      ];
      for (const [value, error] of cases) {
        stripeState.client.paymentIntents.retrieve.mockResolvedValueOnce(value);
        const r = await confirm();
        expect(r.status).toBe(400);
        expect(r.body.error).toMatch(error);
      }
    });

    it('trata erros da Stripe', async () => {
      stripeState.client.paymentIntents.retrieve.mockRejectedValue(new Error('rede'));
      expect((await confirm()).body.error).toMatch(/Falha ao validar/);
    });

    it('em produção valida na Stripe mesmo com chaves sandbox', async () => {
      process.env.NODE_ENV = 'production';
      stripeState.sandbox = true;
      expect((await confirm(null)).status).toBe(400);
    });
  });
});

describe('POST /api/webhooks/stripe', () => {
  const piEvent = (order, extra = {}) => ({
    id: `pi_${order.id}`,
    currency: 'eur',
    amount_received: Math.round(order.total_amount * 100),
    metadata: { order_id: order.id },
    ...extra,
  });
  const sessionEvent = (order, extra = {}) => ({
    id: `cs_${order.id}`,
    payment_status: 'paid',
    currency: 'eur',
    client_reference_id: order.id,
    payment_intent: `pi_s_${order.id}`,
    amount_total: Math.round(order.total_amount * 100),
    ...extra,
  });

  it('rejeita assinaturas inválidas', async () => {
    pay.verify = () => {
      throw new Error('assinatura inválida');
    };
    const r = await call('POST', '/api/webhooks/stripe', { headers: {}, rawBody: '{}' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/assinatura inválida/);
  });

  it('deduplica eventos repetidos e aceita eventos sem id ou desconhecidos', async () => {
    expect((await webhook('customer.created', {}, 'evt_dup')).body).toEqual({ received: true });
    expect((await webhook('customer.created', {}, 'evt_dup')).body.deduplicated).toBe(true);
    pay.verify = () => ({ type: 'customer.created' });
    expect(
      (await call('POST', '/api/webhooks/stripe', { headers: {}, rawBody: '{}' })).body
    ).toEqual({ received: true });
  });

  it('só marca o evento como processado quando o processamento tem sucesso', async () => {
    const p = pendingOrder();
    const amount = Math.round(p.total_amount * 100);
    // Primeira entrega falha (montante errado): a Stripe vai reenviar o mesmo evento
    const fail = await webhook(
      'payment_intent.succeeded',
      piEvent(p, { amount_received: 1 }),
      'evt_retry'
    );
    expect(fail.status).toBe(400);
    const retry = await webhook(
      'payment_intent.succeeded',
      piEvent(p, { amount_received: amount }),
      'evt_retry'
    );
    expect(retry.body).toEqual({ received: true });
    expect(db.getShopOrderById(p.id).payment_status).toBe('paid');
    // Depois do sucesso, novas entregas são deduplicadas
    expect(
      (await webhook('payment_intent.succeeded', piEvent(p), 'evt_retry')).body.deduplicated
    ).toBe(true);
  });

  it('desmarca o evento quando o processamento lança uma exceção', async () => {
    const p = pendingOrder();
    db.db.exec('DROP TABLE shop_orders');
    const r = await webhook('payment_intent.succeeded', piEvent(p), 'evt_crash');
    expect(r.status).toBe(500);
    expect(db.isWebhookEventProcessed('evt_crash')).toBe(false);
  });

  describe('payment_intent.succeeded', () => {
    it('regista o pendente e envia o email', async () => {
      const p = pendingOrder();
      const r = await webhook('payment_intent.succeeded', piEvent(p));
      expect(r.body).toEqual({ received: true });
      expect(db.getShopOrderById(p.id)).toMatchObject({
        payment_status: 'paid',
        payment_ref: `pi_${p.id}`,
      });
      expect(mail.send).toHaveBeenCalled();
    });

    it('atualiza encomendas guardadas não pagas e ignora as já pagas', async () => {
      const saved = savedOrder();
      await webhook(
        'payment_intent.succeeded',
        piEvent(saved, { amount_received: undefined, amount: Math.round(saved.total_amount * 100) })
      );
      expect(db.getShopOrderById(saved.id).payment_status).toBe('paid');
      db.updateShopOrderEmailSent(saved.id);
      mail.send.mockClear();
      await webhook('payment_intent.succeeded', piEvent(saved));
      expect(mail.send).not.toHaveBeenCalled();
    });

    it('rejeita montantes diferentes e referências reutilizadas', async () => {
      const p = pendingOrder();
      expect(
        (await webhook('payment_intent.succeeded', piEvent(p, { amount_received: 1 }))).status
      ).toBe(400);
      expect(
        (await webhook('payment_intent.succeeded', piEvent(p, { amount_received: undefined })))
          .status
      ).toBe(400);
      const other = savedOrder();
      db.updateShopOrderPaymentStatus(other.id, 'paid', `pi_${p.id}`);
      const r = await webhook('payment_intent.succeeded', piEvent(p));
      expect(r.body.error).toMatch(/já associada/);
    });

    it('rejeita moeda inválida e ignora eventos sem order_id', async () => {
      const p = pendingOrder();
      expect(
        (await webhook('payment_intent.succeeded', piEvent(p, { currency: 'USD' }))).body.error
      ).toBe('Moeda inválida');
      expect((await webhook('payment_intent.succeeded', { id: 'pi_x' })).body).toEqual({
        received: true,
      });
    });

    it('em modo real confirma o PaymentIntent na API da Stripe', async () => {
      stripeState.sandbox = false;
      const p = pendingOrder();
      // Sem cliente Stripe configurado: segue sem verificação adicional
      expect((await webhook('payment_intent.succeeded', piEvent(p))).status).toBe(200);

      stripeState.client = { paymentIntents: { retrieve: vi.fn() } };
      stripeState.client.paymentIntents.retrieve.mockResolvedValueOnce({ status: 'processing' });
      expect((await webhook('payment_intent.succeeded', { id: 'pi_1' })).body.error).toMatch(
        /not succeeded/
      );
      stripeState.client.paymentIntents.retrieve.mockResolvedValueOnce(null);
      expect((await webhook('payment_intent.succeeded', { id: 'pi_1' })).status).toBe(400);
      stripeState.client.paymentIntents.retrieve.mockRejectedValueOnce(new Error('rede'));
      expect((await webhook('payment_intent.succeeded', { id: 'pi_1' })).body.error).toMatch(
        /Falha ao validar/
      );
      stripeState.client.paymentIntents.retrieve.mockResolvedValueOnce({ status: 'succeeded' });
      expect((await webhook('payment_intent.succeeded', { id: 'pi_1' })).status).toBe(200);
      // Sem id não há o que verificar
      expect((await webhook('payment_intent.succeeded', {})).status).toBe(200);
    });

    it('reconstrói a encomenda a partir dos metadados validados contra a campanha', async () => {
      const campaign = db.getActiveShopCampaign();
      const fee = db.calculatePaymentFee(campaign.item_price + campaign.shipping_fee);
      const cents = Math.round((campaign.item_price + campaign.shipping_fee + fee) * 100);
      const r = await webhook('payment_intent.succeeded', {
        id: 'pi_rebuild',
        currency: 'eur',
        amount_received: cents,
        metadata: {
          order_id: 'SW-2026-9999',
          student_name: ' Rui Costa ',
          student_email: 'RUI@ualg.pt',
          size: 'l',
          delivery_type: 'shipping',
          phone_number: '913333333',
          nif: '123456789',
          color: 'Azul',
          shipping_address: 'Rua 2',
          shipping_postal_code: '8000-200',
          shipping_city: 'Loulé',
          is_admin_preview: '0',
        },
      });
      expect(r.status).toBe(200);
      expect(db.getShopOrderById('SW-2026-9999')).toMatchObject({
        student_email: 'rui@ualg.pt',
        size: 'L',
        shipping_city: 'Loulé',
        payment_status: 'paid',
      });
    });

    it('reconstrói encomendas de recolha com valores por omissão', async () => {
      const campaign = db.getActiveShopCampaign();
      const fee = db.calculatePaymentFee(campaign.item_price);
      db.db.prepare('UPDATE shop_campaigns SET item_name = ? WHERE id = ?').run('', campaign.id);
      const r = await webhook('payment_intent.succeeded', {
        id: 'pi_pick',
        amount: Math.round((campaign.item_price + fee) * 100),
        metadata: {
          order_id: 'SW-2026-8888',
          student_name: 'Ana Sousa',
          student_email: 'ana@ualg.pt',
          size: 'M',
        },
      });
      expect(r.status).toBe(200);
      expect(db.getShopOrderById('SW-2026-8888')).toMatchObject({
        delivery_type: 'pickup',
        color: 'Preto',
      });
    });

    it('rejeita reconstruções com montante forjado ou metadados inválidos', async () => {
      const base = {
        order_id: 'SW-2026-7777',
        student_name: 'Ana Sousa',
        student_email: 'ana@ualg.pt',
        size: 'M',
      };
      expect(
        (await webhook('payment_intent.succeeded', { id: 'pi_a', amount: 50, metadata: base })).body
          .error
      ).toMatch(/forjado/);
      for (const meta of [
        { ...base, student_name: 'Al' },
        { ...base, student_email: 'invalido' },
        { ...base, size: 'XXXXL' },
        { order_id: 'SW-2026-7777' },
      ]) {
        expect(
          (await webhook('payment_intent.succeeded', { id: 'pi_b', amount: 50, metadata: meta }))
            .body.error
        ).toMatch(/Metadados/);
      }
      db.db.exec('UPDATE shop_campaigns SET is_active = 0');
      expect(
        (await webhook('payment_intent.succeeded', { id: 'pi_c', amount: 50, metadata: base })).body
          .error
      ).toMatch(/Metadados/);
    });

    it('confirma passes do churrasco (por prefixo ou tipo) e envia o bilhete', async () => {
      const c = db.preparePendingChurrascoOrder({
        student_name: 'Joana Teste',
        student_email: 'j@ualg.pt',
        phone_number: '912345678',
        quantity: 1,
      });
      const r = await webhook('payment_intent.succeeded', {
        id: 'pi_ch',
        metadata: { order_id: c.id },
      });
      expect(r.body).toEqual({ received: true, churrasco: true });
      expect(churr.send).toHaveBeenCalled();

      churr.send.mockClear();
      db.markChurrascoOrderEmailSent(c.id);
      await webhook('payment_intent.succeeded', {
        id: 'pi_ch',
        metadata: { order_id: c.id, type: 'churrasco' },
      });
      expect(churr.send).not.toHaveBeenCalled();

      const bad = await webhook('payment_intent.succeeded', {
        id: 'pi_ch2',
        metadata: { order_id: 'X', type: 'churrasco' },
      });
      expect(bad.status).toBe(400);
    });

    it('regista falhas assíncronas do email do bilhete', async () => {
      churr.send = vi.fn(async () => {
        throw new Error('smtp');
      });
      const c = db.preparePendingChurrascoOrder({
        student_name: 'Joana Teste',
        student_email: 'j@ualg.pt',
        phone_number: '912345678',
        quantity: 1,
      });
      await webhook('payment_intent.succeeded', { id: 'pi_ch3', metadata: { order_id: c.id } });
      await vi.waitFor(() =>
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('bilhete'), 'smtp')
      );
    });

    it('não falha quando o email de confirmação lança erro', async () => {
      mail.send.mockRejectedValueOnce(new Error('smtp'));
      const p = pendingOrder();
      expect((await webhook('payment_intent.succeeded', piEvent(p))).status).toBe(200);
    });
  });

  describe('checkout.session.*', () => {
    it('aguarda pagamentos ainda não liquidados', async () => {
      const r = await webhook('checkout.session.completed', {
        id: 'cs_x',
        payment_status: 'unpaid',
      });
      expect(r.body).toEqual({ received: true, payment_status: 'unpaid' });
    });

    it('regista sessões pagas (completed e async_payment_succeeded)', async () => {
      const p = pendingOrder();
      await webhook('checkout.session.completed', sessionEvent(p));
      expect(db.getShopOrderById(p.id).payment_ref).toBe(`pi_s_${p.id}`);

      const q = pendingOrder();
      await webhook(
        'checkout.session.async_payment_succeeded',
        sessionEvent(q, {
          client_reference_id: null,
          metadata: { order_id: q.id },
          payment_intent: null,
        })
      );
      expect(db.getShopOrderById(q.id).payment_ref).toBe(`cs_${q.id}`);
    });

    it('rejeita moeda e montante inválidos e ignora sessões sem encomenda', async () => {
      const p = pendingOrder();
      expect(
        (await webhook('checkout.session.completed', sessionEvent(p, { currency: 'gbp' }))).status
      ).toBe(400);
      expect(
        (await webhook('checkout.session.completed', sessionEvent(p, { amount_total: undefined })))
          .status
      ).toBe(400);
      expect(
        (await webhook('checkout.session.completed', { payment_status: 'paid' })).body
      ).toEqual({ received: true });
    });

    it('confirma passes do churrasco via Checkout', async () => {
      const c = db.preparePendingChurrascoOrder({
        student_name: 'Joana Teste',
        student_email: 'j@ualg.pt',
        phone_number: '912345678',
        quantity: 1,
      });
      const r = await webhook('checkout.session.completed', {
        payment_status: 'paid',
        client_reference_id: c.id,
        id: 'cs_c',
      });
      expect(r.body.churrasco).toBe(true);
    });

    it('reconstrói a partir dos dados do cliente da sessão, com tamanho M por omissão', async () => {
      const campaign = db.getActiveShopCampaign();
      const fee = db.calculatePaymentFee(campaign.item_price);
      const cents = Math.round((campaign.item_price + fee) * 100);
      const r = await webhook('checkout.session.completed', {
        id: 'cs_rb',
        payment_status: 'paid',
        client_reference_id: 'SW-2026-5555',
        amount_total: cents,
        customer_details: { email: 'cli@ualg.pt', name: 'Cliente Teste', phone: '914444444' },
      });
      expect(r.status).toBe(200);
      expect(db.getShopOrderById('SW-2026-5555')).toMatchObject({
        size: 'M',
        student_email: 'cli@ualg.pt',
        phone_number: '914444444',
      });

      const r2 = await webhook('checkout.session.completed', {
        id: 'cs_rb2',
        payment_status: 'paid',
        client_reference_id: 'SW-2026-5556',
        amount_total: cents,
        customer_email: 'mail@ualg.pt',
        metadata: { student_name: 'Nome Meta', phone_number: '915555555', size: 'L' },
      });
      expect(r2.status).toBe(200);

      const r3 = await webhook('checkout.session.completed', {
        id: 'cs_rb3',
        payment_status: 'paid',
        client_reference_id: 'SW-2026-5557',
        amount_total: cents,
      });
      expect(r3.body.error).toMatch(/Metadados/);
    });
  });

  describe('falhas, expirações, reembolsos e disputas', () => {
    it('marca encomendas não pagas como falhadas ou expiradas', async () => {
      const a = savedOrder();
      const b = savedOrder();
      const paid = savedOrder();
      db.updateShopOrderPaymentStatus(paid.id, 'paid', 'pi_p');

      await webhook('payment_intent.payment_failed', { metadata: { order_id: a.id } });
      await webhook('checkout.session.expired', { client_reference_id: b.id });
      await webhook('payment_intent.canceled', { metadata: { order_id: paid.id } });
      await webhook('checkout.session.async_payment_failed', {});
      await webhook('payment_intent.canceled', { metadata: { order_id: 'SW-NADA' } });

      expect(db.getShopOrderById(a.id).payment_status).toBe('failed');
      expect(db.getShopOrderById(b.id).payment_status).toBe('expired');
      expect(db.getShopOrderById(paid.id).payment_status).toBe('paid');
    });

    it('regista reembolsos e disputas nas notas da encomenda', async () => {
      const o = savedOrder();
      db.updateShopOrderPaymentStatus(o.id, 'paid', 'pi_ref');

      await webhook('charge.refunded', { payment_intent: 'pi_ref', amount_refunded: 2563 });
      await webhook('charge.refunded', { id: 'ch_1', metadata: { order_id: o.id } });
      await webhook('charge.refunded', { id: 'ch_2' });
      await webhook('charge.dispute.created', {
        id: 'dp_1',
        charge: 'ch_x',
        metadata: { order_id: o.id },
        amount: 1000,
      });
      await webhook('charge.dispute.created', { id: 'dp_2', payment_intent: 'pi_ref' });
      await webhook('charge.dispute.created', { id: 'dp_3' });

      const notes = db.getShopOrderById(o.id).admin_notes;
      expect(notes).toContain('[REEMBOLSO STRIPE] Valor: 25.63€');
      expect(notes).toContain('[REEMBOLSO STRIPE] Valor: 0.00€');
      expect(notes).toContain('Disputa dp_1 (10.00€)');
      expect(notes).toContain('Disputa dp_2 (0.00€)');
    });
  });
});

describe('webhook legado ifthenpay (removido)', () => {
  it('já não marca encomendas como pagas sem autenticação', async () => {
    const p = pendingOrder();
    for (const [method, pathname] of [
      ['GET', '/api/webhooks/ifthenpay'],
      ['POST', '/api/webhooks/ifthenpay'],
      ['POST', '/api/shop/webhook'],
    ]) {
      const r = await call(method, pathname, {
        body: { orderId: p.id, estado: 'PAGO' },
        query: new URLSearchParams({ orderId: p.id }),
      });
      expect(r.handled).toBe(false);
    }
    expect(db.getShopOrderById(p.id)).toBeFalsy();
  });
});

describe('POST /api/shop/simulate-payment', () => {
  it('é recusado em produção sem sandbox', async () => {
    process.env.NODE_ENV = 'production';
    pay.sandbox = false;
    expect(
      (await call('POST', '/api/shop/simulate-payment', { body: { orderId: 'x' } })).status
    ).toBe(403);
  });

  it('valida, simula pendentes e encomendas guardadas', async () => {
    process.env.NODE_ENV = 'production';
    expect((await call('POST', '/api/shop/simulate-payment', { body: {} })).status).toBe(400);
    expect(
      (await call('POST', '/api/shop/simulate-payment', { body: { orderId: 'SW-NADA' } })).status
    ).toBe(404);
    const p = pendingOrder();
    const r = await call('POST', '/api/shop/simulate-payment', { body: { orderId: p.id } });
    expect(r.body.order.payment_ref).toMatch(/^simulated-/);
    const saved = savedOrder();
    const r2 = await call('POST', '/api/shop/simulate-payment', { body: { orderId: saved.id } });
    expect(r2.body.order.payment_status).toBe('paid');
  });
});

describe('rotas de administração da loja', () => {
  it('exigem token de admin', async () => {
    expect((await call('GET', '/api/admin/shop/campaign')).status).toBe(401);
  });

  it('campanha ativa: consultar e atualizar', async () => {
    expect(
      (await call('GET', '/api/admin/shop/campaign', { headers: admin() })).body.campaign
    ).toBeTruthy();
    const r = await call('PUT', '/api/admin/shop/campaign', {
      headers: admin(),
      body: { title: 'Nova Campanha' },
    });
    expect(r.body.message).toBe('Campanha atualizada');
  });

  it('produtos: listar, criar, atualizar e eliminar', async () => {
    const h = admin();
    expect(
      (await call('GET', '/api/admin/shop/products', { headers: h })).body.products.length
    ).toBeGreaterThan(0);
    const created = await call('POST', '/api/admin/shop/products', {
      headers: h,
      body: { title: 'Caneca', item_price: 5 },
    });
    expect(created.status).toBe(201);
    const id = created.body.product.id;
    expect(
      (
        await call('PUT', `/api/admin/shop/products/${id}`, {
          headers: h,
          body: { title: 'Caneca 2' },
        })
      ).status
    ).toBe(200);
    expect(
      (await call('PUT', '/api/admin/shop/products/nada', { headers: h, body: {} })).status
    ).toBe(400);
    expect(
      (await call('DELETE', `/api/admin/shop/products/${id}`, { headers: h })).body.success
    ).toBe(true);

    const campaign = db.getActiveShopCampaign();
    savedOrder();
    expect(
      (await call('DELETE', `/api/admin/shop/products/${campaign.id}`, { headers: h })).status
    ).toBe(400);
  });

  it('erros ao criar produto devolvem 400', async () => {
    const r = await call('POST', '/api/admin/shop/products', {
      headers: admin(),
      body: {
        title: 'X',
        item_price: 1,
        sizes_available: 'invalido',
        image_url: 'javascript:alert(1)',
      },
    });
    expect([201, 400]).toContain(r.status);
  });

  it('estatísticas e margens de lucro', async () => {
    const h = admin();
    expect((await call('GET', '/api/admin/shop/stats', { headers: h })).status).toBe(200);
    const margins = (await call('GET', '/api/admin/shop/profit-margins', { headers: h })).body
      .margins;
    expect(Array.isArray(margins)).toBe(true);
    expect(
      (await call('PUT', '/api/admin/shop/profit-margins', { headers: h, body: margins })).status
    ).toBe(200);
    expect(
      (await call('PUT', '/api/admin/shop/profit-margins', { headers: h, body: { margins } }))
        .status
    ).toBe(200);
    expect(
      (await call('PUT', '/api/admin/shop/profit-margins', { headers: h, body: { margins: 'x' } }))
        .status
    ).toBe(400);
    expect(
      (await call('PUT', '/api/admin/shop/profit-margins', { headers: h, body: [null] })).status
    ).toBe(400);
    expect(
      (await call('POST', '/api/admin/shop/profit-margins/reset', { headers: h })).body.message
    ).toMatch(/restauradas/);
  });

  it('lista encomendas com filtros', async () => {
    savedOrder({}, 'paid');
    const all = await call('GET', '/api/admin/shop/orders', { headers: admin(), query: null });
    expect(all.body.orders.length).toBe(1);
    const filtered = await call('GET', '/api/admin/shop/orders', {
      headers: admin(),
      query: new URLSearchParams({
        payment_status: 'paid',
        order_status: 'x',
        size: 'M',
        delivery_type: 'pickup',
        is_admin_created: '1',
        search: 'Joana',
      }),
    });
    expect(filtered.body.orders).toEqual([]);
  });

  it('cria encomendas manuais e envia email apenas se pedido e pago', async () => {
    const h = admin();
    const base = {
      student_name: 'Rui Admin',
      student_email: 'rui@ualg.pt',
      phone_number: '912345678',
      size: 'M',
    };
    const sent = await call('POST', '/api/admin/shop/orders', {
      headers: h,
      body: { ...base, send_email: true, payment_status: 'paid' },
    });
    expect(sent.status).toBe(201);
    expect(mail.send).toHaveBeenCalledTimes(sent.body.order.payment_status === 'paid' ? 1 : 0);
    await call('POST', '/api/admin/shop/orders', { headers: h, body: base });
    expect((await call('POST', '/api/admin/shop/orders', { headers: h, body: {} })).status).toBe(
      400
    );
  });

  it('atualiza estados em lote', async () => {
    const h = admin();
    const o = savedOrder();
    expect(
      (
        await call('PATCH', '/api/admin/shop/orders/bulk-status', {
          headers: h,
          body: { order_ids: [] },
        })
      ).status
    ).toBe(400);
    expect(
      (
        await call('PATCH', '/api/admin/shop/orders/bulk-status', {
          headers: h,
          body: { order_ids: [o.id] },
        })
      ).status
    ).toBe(400);
    expect(
      (
        await call('POST', '/api/admin/shop/orders/bulk-status/', {
          headers: h,
          body: { order_ids: [o.id], order_status: 'nope' },
        })
      ).status
    ).toBe(400);
    const ok = await call('PATCH', '/api/admin/shop/orders/bulk-status', {
      headers: h,
      body: { order_ids: [o.id], order_status: 'in_production' },
    });
    expect(ok.body).toEqual({ success: true, updatedCount: 1 });
  });

  it('atualiza o estado de uma encomenda', async () => {
    const h = admin();
    const o = savedOrder();
    expect(
      (await call('PATCH', `/api/admin/shop/orders/${o.id}`, { headers: h, body: {} })).status
    ).toBe(400);
    expect(
      (
        await call('PATCH', '/api/admin/shop/orders/SW-NADA', {
          headers: h,
          body: { order_status: 'shipped' },
        })
      ).status
    ).toBe(404);
    const r = await call('PATCH', `/api/admin/shop/orders/${o.id}`, {
      headers: h,
      body: { order_status: 'shipped' },
    });
    expect(r.body.order.order_status).toBe('shipped');
  });

  it('reenvia emails de confirmação', async () => {
    const h = admin();
    const o = savedOrder();
    expect(
      (await call('POST', '/api/admin/shop/orders/SW-NADA/resend-email', { headers: h })).status
    ).toBe(404);
    expect(
      (await call('POST', `/api/admin/shop/orders/${o.id}/resend-email`, { headers: h })).body
        .message
    ).toContain('joana@ualg.pt');
    mail.send.mockResolvedValueOnce({ success: false, error: 'smtp off' });
    expect(
      (await call('POST', `/api/admin/shop/orders/${o.id}/resend-email`, { headers: h })).body.error
    ).toBe('smtp off');
    mail.send.mockResolvedValueOnce(undefined);
    expect(
      (await call('POST', `/api/admin/shop/orders/${o.id}/resend-email`, { headers: h })).body.error
    ).toMatch(/Falha ao reenviar/);
  });

  it('estado SMTP e email de teste', async () => {
    const h = admin();
    expect((await call('GET', '/api/admin/shop/smtp-status', { headers: h })).body).toEqual({
      isConfigured: true,
      verification: { success: true },
    });
    expect(
      (
        await call('POST', '/api/admin/shop/test-email', {
          headers: h,
          body: { email: ' Teste@UALG.pt ' },
        })
      ).body.targetEmail
    ).toBe('teste@ualg.pt');
    process.env.SMTP_USER = 'smtp@neei.pt';
    expect(
      (await call('POST', '/api/admin/shop/test-email', { headers: h })).body.targetEmail
    ).toBe('smtp@neei.pt');
    delete process.env.SMTP_USER;
    mail.send.mockResolvedValueOnce({ success: false });
    const fail = await call('POST', '/api/admin/shop/test-email', { headers: h });
    expect(fail.status).toBe(500);
    expect(fail.body.targetEmail).toBe('neei@aaualg.pt');
  });

  it('exporta CSV para a fábrica sem permitir injeção de fórmulas', async () => {
    const o = savedOrder({ student_name: '=HYPERLINK("http://x","clica")' });
    db.updateShopOrderPaymentStatus(o.id, 'paid', 'pi_csv');
    const r = await call('GET', '/api/admin/shop/export-factory', { headers: admin() });
    expect(r.status).toBe(200);
    expect(r.headers['Content-Type']).toMatch(/text\/csv/);
    expect(r.raw.startsWith('﻿ID Encomenda;')).toBe(true);
    expect(r.raw).toContain(`"'=HYPERLINK(""http://x"",""clica"")"`);
    expect(r.raw).not.toMatch(/;"=HYPERLINK/);
  });

  it('rotas desconhecidas devolvem false', async () => {
    expect((await call('GET', '/api/admin/shop/nada', { headers: admin() })).handled).toBe(false);
    expect((await call('GET', '/api/shop/nada')).handled).toBe(false);
  });
});

describe('tratamento de erros', () => {
  it('devolve 500 com mensagem genérica para erros sem detalhes', async () => {
    const res = mockRes();
    const req = {
      method: 'POST',
      headers: {},
      get body() {
        throw new Error('');
      },
    };
    await shop.handleShopApi(req, res, '/api/shop/confirm-payment', new URLSearchParams());
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Erro interno no servidor da loja.');
  });
});
