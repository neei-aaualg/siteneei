import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const stripeInstances = [];

vi.mock('stripe', () => {
  class FakeStripe {
    constructor(key, options) {
      this.key = key;
      this.options = options;
      this.customers = {
        search: vi.fn(async () => ({ data: [] })),
        list: vi.fn(async () => ({ data: [] })),
        create: vi.fn(async () => ({ id: 'cus_new' })),
      };
      this.paymentIntents = {
        create: vi.fn(async (payload) => ({
          id: 'pi_123',
          status: 'requires_action',
          client_secret: 'pi_123_secret',
          payload,
        })),
      };
      this.checkout = {
        sessions: {
          create: vi.fn(async () => ({ id: 'cs_123', url: 'https://checkout.stripe.test/cs_123' })),
        },
      };
      this.webhooks = { constructEvent: vi.fn(() => ({ id: 'evt_signed' })) };
      stripeInstances.push(this);
    }
  }
  return { default: FakeStripe };
});

const ENV_KEYS = [
  'STRIPE_SECRET_KEY',
  'STRIPE_PUBLISHABLE_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'NODE_ENV',
  'APP_URL',
];
const ORIGINAL = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let s;

beforeEach(async () => {
  vi.resetModules();
  stripeInstances.length = 0;
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.NODE_ENV = 'test';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  s = await import('../../server/services/stripeService.js');
});

afterEach(() => {
  for (const [k, v] of Object.entries(ORIGINAL)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const live = () => {
  process.env.STRIPE_SECRET_KEY = 'sk_live_abc';
  return s.getStripeClient();
};

describe('configuração e modos', () => {
  it('lê e limpa as chaves do ambiente', () => {
    process.env.STRIPE_SECRET_KEY = ' sk_test_1 ';
    process.env.STRIPE_PUBLISHABLE_KEY = ' pk_test_1 ';
    process.env.STRIPE_WEBHOOK_SECRET = ' whsec_1 ';
    expect(s.getStripeSecretKey()).toBe('sk_test_1');
    expect(s.getStripePublishableKey()).toBe('pk_test_1');
    expect(s.getStripeWebhookSecret()).toBe('whsec_1');
  });

  it('sandbox em desenvolvimento sem chave ou com chaves fictícias', () => {
    expect(s.isStripeSandbox()).toBe(true);
    process.env.STRIPE_SECRET_KEY = 'sandbox';
    expect(s.isStripeSandbox()).toBe(true);
    process.env.STRIPE_SECRET_KEY = 'test';
    expect(s.isStripeSandbox()).toBe(true);
    process.env.STRIPE_SECRET_KEY = 'sk_test_1';
    expect(s.isStripeSandbox()).toBe(false);
  });

  it('nunca entra em sandbox em produção (fail-closed)', () => {
    process.env.NODE_ENV = 'production';
    expect(s.isStripeSandbox()).toBe(false);
  });

  it('isStripeTestMode distingue sk_test_ de sk_live_', () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_1';
    expect(s.isStripeTestMode()).toBe(true);
    process.env.STRIPE_SECRET_KEY = 'sk_live_1';
    expect(s.isStripeTestMode()).toBe(false);
  });
});

describe('sanitizeStripeError', () => {
  it.each([
    ['card_declined', /recusado/],
    ['expired_card', /expirou/],
    ['incorrect_cvc', /CVC/],
    ['insufficient_funds', /Saldo insuficiente/],
  ])('traduz StripeCardError %s', (code, msg) => {
    expect(s.sanitizeStripeError({ type: 'StripeCardError', code, message: 'x' })).toMatch(msg);
  });

  it('usa a mensagem do cartão ou a predefinida em outros códigos', () => {
    expect(s.sanitizeStripeError({ type: 'StripeCardError', code: 'other', message: 'M' })).toBe(
      'M'
    );
    expect(s.sanitizeStripeError({ type: 'StripeCardError', code: 'other' }, 'D')).toBe('D');
  });

  it('não expõe detalhes internos de outros erros', () => {
    expect(s.sanitizeStripeError({ code: 'amount_too_small' })).toMatch(/mínimo/);
    expect(s.sanitizeStripeError({ message: 'secret internals' }, 'D')).toBe('D');
    expect(s.sanitizeStripeError(null, 'D')).toBe('D');
    expect(s.sanitizeStripeError(undefined)).toMatch(/Erro ao processar/);
  });
});

describe('getStripeClient', () => {
  it('devolve null em sandbox', () => {
    expect(s.getStripeClient()).toBeNull();
  });

  it('devolve null em produção sem chave configurada', () => {
    process.env.NODE_ENV = 'production';
    expect(s.getStripeClient()).toBeNull();
    expect(console.error).toHaveBeenCalled();
  });

  it('cria o cliente com versão de API fixa e reutiliza-o enquanto a chave não muda', () => {
    const a = live();
    expect(a.options.apiVersion).toBe('2026-08-26.dahlia');
    expect(s.getStripeClient()).toBe(a);
    process.env.STRIPE_SECRET_KEY = 'sk_test_outra';
    const b = s.getStripeClient();
    expect(b).not.toBe(a);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('TEST (sk_test_)'));
  });
});

describe('getOrCreateStripeCustomer', () => {
  it('devolve null sem cliente Stripe', async () => {
    expect(await s.getOrCreateStripeCustomer(null, {})).toBeNull();
  });

  it('reutiliza cliente encontrado via search sem alterar os dados', async () => {
    const stripe = live();
    stripe.customers.search.mockResolvedValue({ data: [{ id: 'cus_found' }] });
    const id = await s.getOrCreateStripeCustomer(stripe, { email: ' A@B.PT ', name: 'X' });
    expect(id).toBe('cus_found');
    expect(stripe.customers.search).toHaveBeenCalledWith({ query: "email:'a@b.pt'", limit: 1 });
    expect(stripe.customers.create).not.toHaveBeenCalled();
  });

  it('escapa aspas e barras na query de pesquisa (injeção na Search API)', async () => {
    const stripe = live();
    await s.getOrCreateStripeCustomer(stripe, { email: "x' OR email:'*\\@b.pt" });
    expect(stripe.customers.search.mock.calls[0][0].query).toBe(
      "email:'x\\' or email:\\'*\\\\@b.pt'"
    );
  });

  it('recorre a list quando o search falha ou não existe', async () => {
    const stripe = live();
    stripe.customers.search.mockRejectedValue(new Error('search off'));
    stripe.customers.list.mockResolvedValue({ data: [{ id: 'cus_listed' }] });
    expect(await s.getOrCreateStripeCustomer(stripe, { email: 'a@b.pt' })).toBe('cus_listed');

    stripe.customers.search = undefined;
    stripe.customers.list.mockResolvedValue({});
    expect(await s.getOrCreateStripeCustomer(stripe, { email: 'a@b.pt' })).toBe('cus_new');
  });

  it('cria cliente quando search devolve vazio, formatando o telefone', async () => {
    const stripe = live();
    stripe.customers.search.mockResolvedValue({});
    await s.getOrCreateStripeCustomer(stripe, {
      email: 'a@b.pt',
      name: ' Ana ',
      phoneNumber: '912 345 678',
      orderId: 'SW-1',
    });
    expect(stripe.customers.create).toHaveBeenCalledWith({
      email: 'a@b.pt',
      name: 'Ana',
      phone: '+351912345678',
      metadata: { source: 'neei_portal', last_order_id: 'SW-1' },
    });
  });

  it('mantém telefones internacionais e omite campos vazios', async () => {
    const stripe = live();
    await s.getOrCreateStripeCustomer(stripe, { phoneNumber: '+44 7700' });
    expect(stripe.customers.create).toHaveBeenLastCalledWith({
      email: undefined,
      name: undefined,
      phone: '+447700',
      metadata: { source: 'neei_portal', last_order_id: '' },
    });
    await s.getOrCreateStripeCustomer(stripe, {});
    expect(stripe.customers.create.mock.calls[1][0].phone).toBeUndefined();
  });

  it('devolve null quando a Stripe falha', async () => {
    const stripe = live();
    stripe.customers.create.mockRejectedValue(new Error('down'));
    expect(await s.getOrCreateStripeCustomer(stripe, {})).toBeNull();
  });
});

describe('createStripeMbWayPaymentIntent', () => {
  const base = {
    orderId: 'SW-9',
    amount: 25.5,
    mobileNumber: '+351 912 345 678',
    studentEmail: 'a@b.pt',
    studentName: 'Ana',
  };

  it('simula o pedido em sandbox', async () => {
    const r = await s.createStripeMbWayPaymentIntent({ ...base, description: 'D' });
    expect(r).toMatchObject({ success: true, provider: 'stripe_sandbox' });
    expect(r.paymentIntentId).toMatch(/^pi_sandbox_.*_SW-9$/);
    await s.createStripeMbWayPaymentIntent({ orderId: 'x', amount: 1 });
  });

  it('falha de forma controlada sem cliente Stripe em produção', async () => {
    process.env.NODE_ENV = 'production';
    const r = await s.createStripeMbWayPaymentIntent(base);
    expect(r.success).toBe(false);
  });

  it('cria o PaymentIntent MB WAY com idempotência e morada por omissão', async () => {
    const stripe = live();
    process.env.APP_URL = 'https://neei.online';
    stripe.paymentIntents.create.mockResolvedValue({
      id: 'pi_1',
      status: 'requires_action',
      client_secret: 'sec',
      next_action: { verify_with_mb_way: { url: 'https://mbway' } },
    });
    const r = await s.createStripeMbWayPaymentIntent({ ...base, metadata: { extra: '1' } });
    expect(r).toMatchObject({
      success: true,
      nextActionUrl: 'https://mbway',
      status: 'requires_action',
    });

    const [payload, opts] = stripe.paymentIntents.create.mock.calls[0];
    expect(payload.amount).toBe(2550);
    expect(payload.payment_method_data.billing_details.phone).toBe('+351912345678');
    expect(payload.customer).toBe('cus_new');
    expect(payload.shipping.address).toMatchObject({ city: 'Faro', country: 'PT' });
    expect(payload.metadata.extra).toBe('1');
    expect(payload.return_url).toBe('https://neei.online/merch?payment_intent_done=1&orderId=SW-9');
    expect(opts).toEqual({ idempotencyKey: 'mbway-SW-9-2550' });
  });

  it('usa a morada dos metadados, sem cliente nem envio quando não há dados do aluno', async () => {
    const stripe = live();
    stripe.paymentIntents.create.mockResolvedValue({
      id: 'pi_2',
      status: 'processing',
      next_action: { redirect_to_url: { url: 'https://redir' } },
    });
    const withMeta = await s.createStripeMbWayPaymentIntent({
      ...base,
      metadata: {
        shipping_address: ' Rua 1 ',
        shipping_postal_code: '8000',
        shipping_city: 'Loulé',
      },
    });
    expect(withMeta.nextActionUrl).toBe('https://redir');
    expect(stripe.paymentIntents.create.mock.calls[0][0].shipping.address.city).toBe('Loulé');

    stripe.customers.create.mockResolvedValue({ id: null });
    stripe.paymentIntents.create.mockResolvedValue({
      id: 'pi_3',
      next_action: { use_stripe_sdk: { stripe_js: 'https://sdk' } },
    });
    const anon = await s.createStripeMbWayPaymentIntent({
      orderId: 'A',
      amount: 1,
      mobileNumber: '9',
    });
    const payload = stripe.paymentIntents.create.mock.calls[1][0];
    expect(payload.customer).toBeUndefined();
    expect(payload.shipping).toBeUndefined();
    expect(payload.payment_method_data.billing_details.name).toBe('Estudante UAlg');
    expect(payload.description).toBe('NEEI Merch - Encomenda A');
    expect(anon.nextActionUrl).toBe('https://sdk');

    stripe.paymentIntents.create.mockResolvedValue({ id: 'pi_4' });
    expect((await s.createStripeMbWayPaymentIntent(base)).nextActionUrl).toBeNull();
  });

  it('sanitiza erros da Stripe', async () => {
    const stripe = live();
    stripe.paymentIntents.create.mockRejectedValue({
      type: 'StripeCardError',
      code: 'card_declined',
    });
    const r = await s.createStripeMbWayPaymentIntent(base);
    expect(r).toMatchObject({ success: false });
    expect(r.message).toMatch(/recusado/);
  });
});

describe('createStripePaymentIntentAutomatic', () => {
  const base = { orderId: 'SW-7', amount: 10, studentEmail: 'a@b.pt', studentName: 'Ana' };

  it('devolve segredo fictício em sandbox, com ou sem chave publicável', async () => {
    expect((await s.createStripePaymentIntentAutomatic(base)).publishableKey).toBe(
      'pk_test_sandbox'
    );
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_x';
    expect((await s.createStripePaymentIntentAutomatic(base)).publishableKey).toBe('pk_test_x');
  });

  it('falha de forma controlada sem cliente Stripe', async () => {
    process.env.NODE_ENV = 'production';
    expect((await s.createStripePaymentIntentAutomatic(base)).success).toBe(false);
  });

  it('cria PaymentIntent automático com morada explícita', async () => {
    const stripe = live();
    const r = await s.createStripePaymentIntentAutomatic({
      ...base,
      phoneNumber: '912345678',
      shippingAddress: 'Rua A',
      shippingPostalCode: '8000-001',
      shippingCity: 'Faro',
      description: 'Desc',
    });
    expect(r).toMatchObject({
      success: true,
      paymentIntentId: 'pi_123',
      clientSecret: 'pi_123_secret',
    });
    const [payload, opts] = stripe.paymentIntents.create.mock.calls[0];
    expect(payload.automatic_payment_methods).toEqual({ enabled: true });
    expect(payload.shipping.address.line1).toBe('Rua A');
    expect(payload.customer).toBe('cus_new');
    expect(opts.idempotencyKey).toBe('pi-SW-7-1000');
  });

  it('usa metadados ou valores por omissão para a morada e telefone', async () => {
    const stripe = live();
    await s.createStripePaymentIntentAutomatic({
      ...base,
      metadata: {
        phone_number: '9',
        shipping_address: 'M',
        shipping_postal_code: 'P',
        shipping_city: 'C',
      },
    });
    expect(stripe.paymentIntents.create.mock.calls[0][0].shipping.address).toMatchObject({
      line1: 'M',
      postal_code: 'P',
      city: 'C',
    });
    await s.createStripePaymentIntentAutomatic(base);
    expect(stripe.paymentIntents.create.mock.calls[1][0].shipping.address.line1).toBe(
      'Recolha Campus de Gambelas'
    );

    stripe.customers.create.mockResolvedValue({ id: null });
    await s.createStripePaymentIntentAutomatic({ orderId: 'Z', amount: 1 });
    const anon = stripe.paymentIntents.create.mock.calls[2][0];
    expect(anon.customer).toBeUndefined();
    expect(anon.shipping).toBeUndefined();
    expect(anon.metadata.student_name).toBe('');
  });

  it('sanitiza erros', async () => {
    const stripe = live();
    stripe.paymentIntents.create.mockRejectedValue(new Error('x'));
    expect((await s.createStripePaymentIntentAutomatic(base)).message).toMatch(
      /pedido de pagamento/
    );
  });
});

describe('createStripeCheckoutSession', () => {
  const order = {
    id: 'SW-1',
    total_amount: 28.5,
    student_email: 'a@b.pt',
    student_name: 'Ana',
    phone_number: '912345678',
    size: 'M',
    color: 'Branco',
    delivery_type: 'shipping',
    item_price: 25,
    shipping_fee: 3.5,
  };

  it('devolve sessão simulada em sandbox', async () => {
    const r = await s.createStripeCheckoutSession({ order, successUrl: '/ok' });
    expect(r.url).toBe('/ok?session_id=mock-session-SW-1&orderId=SW-1');
    const noUrl = await s.createStripeCheckoutSession({ order });
    expect(noUrl.url.startsWith('/merch?')).toBe(true);
  });

  it('falha de forma controlada sem cliente Stripe', async () => {
    process.env.NODE_ENV = 'production';
    expect((await s.createStripeCheckoutSession({ order })).success).toBe(false);
  });

  it('cria sessão da loja com cliente associado', async () => {
    const stripe = live();
    const r = await s.createStripeCheckoutSession({ order, successUrl: 'S', cancelUrl: 'C' });
    expect(r).toEqual({
      success: true,
      url: 'https://checkout.stripe.test/cs_123',
      sessionId: 'cs_123',
    });
    const [payload, opts] = stripe.checkout.sessions.create.mock.calls[0];
    expect(payload.line_items[0].price_data.unit_amount).toBe(2850);
    expect(payload.line_items[0].price_data.product_data.description).toContain('Envio CTT');
    expect(payload.metadata).toMatchObject({ type: 'shop', size: 'M', shipping_fee: '3.5' });
    expect(payload.customer).toBe('cus_new');
    expect(payload.customer_update).toEqual({ name: 'auto', address: 'auto' });
    expect(payload.client_reference_id).toBe('SW-1');
    expect(opts.idempotencyKey).toBe('checkout-SW-1-2850');
  });

  it('cria sessão de churrasco e usa customer_email quando não há cliente', async () => {
    const stripe = live();
    stripe.customers.create.mockResolvedValue({ id: null });
    await s.createStripeCheckoutSession({
      order: {
        id: 'churr_1',
        total_amount: 9,
        student_email: 'c@d.pt',
        quantity: 2,
        ticket_code: 'T-1',
      },
    });
    const payload = stripe.checkout.sessions.create.mock.calls[0][0];
    expect(payload.metadata.type).toBe('churrasco');
    expect(payload.payment_intent_data.description).toBe('Passe Churrasco NEEI (2x) - T-1');
    expect(payload.customer_email).toBe('c@d.pt');
    expect(payload.line_items[0].price_data.product_data.name).toContain('(Único)');
    expect(payload.line_items[0].price_data.product_data.description).toContain('Recolha Gambelas');
  });

  it('usa tipo, descrição e nome explícitos e omite email quando inexistente', async () => {
    const stripe = live();
    await s.createStripeCheckoutSession({
      order: {
        id: 'X-1',
        type: 'churrasco',
        total_amount: 4.5,
        item_name: 'Passe',
        description: 'Desc própria',
      },
    });
    const payload = stripe.checkout.sessions.create.mock.calls[0][0];
    expect(payload.payment_intent_data.description).toBe('Passe Churrasco NEEI (1x) - X-1');
    expect(payload.line_items[0].price_data.product_data).toEqual({
      name: 'Passe',
      description: 'Desc própria',
    });
    expect(payload.customer).toBeUndefined();
    expect(payload.customer_email).toBeUndefined();
    expect(payload.metadata).toMatchObject({
      item_price: '4.5',
      shipping_fee: '0',
      color: 'Preto',
    });
  });

  it('sanitiza erros', async () => {
    const stripe = live();
    stripe.checkout.sessions.create.mockRejectedValue(new Error('x'));
    expect((await s.createStripeCheckoutSession({ order })).message).toMatch(/sessão de pagamento/);
  });
});

describe('constructStripeWebhookEvent', () => {
  it('em produção exige segredo e assinatura', () => {
    process.env.NODE_ENV = 'production';
    expect(() => s.constructStripeWebhookEvent('{}', 'sig')).toThrow(/STRIPE_WEBHOOK_SECRET/);
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec';
    expect(() => s.constructStripeWebhookEvent('{}', '')).toThrow(/stripe-signature/);
  });

  it('em produção sem cliente Stripe falha', () => {
    process.env.NODE_ENV = 'production';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec';
    expect(() => s.constructStripeWebhookEvent('{}', 'sig')).toThrow(/não inicializado/);
  });

  it('valida a assinatura com o SDK quando há segredo', () => {
    process.env.NODE_ENV = 'production';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec';
    const stripe = live();
    expect(s.constructStripeWebhookEvent('raw', 'sig')).toEqual({ id: 'evt_signed' });
    expect(stripe.webhooks.constructEvent).toHaveBeenCalledWith('raw', 'sig', 'whsec');
  });

  it('em desenvolvimento sem segredo interpreta o payload diretamente', () => {
    expect(s.constructStripeWebhookEvent('{"id":"evt_1"}')).toEqual({ id: 'evt_1' });
    expect(s.constructStripeWebhookEvent({ id: 'evt_2' })).toEqual({ id: 'evt_2' });
    expect(() => s.constructStripeWebhookEvent('{mau')).toThrow(/inválido/);
  });
});
