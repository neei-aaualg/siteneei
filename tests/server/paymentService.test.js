import { describe, it, expect, vi } from 'vitest';

vi.mock('../../server/services/stripeService.js', () => ({
  createStripeMbWayPaymentIntent: vi.fn(async (args) => ({ kind: 'mbway', args })),
  createStripePaymentIntentAutomatic: vi.fn(async (args) => ({ kind: 'auto', args })),
  createStripeCheckoutSession: vi.fn(async (args) => ({ kind: 'session', args })),
  constructStripeWebhookEvent: vi.fn((raw, sig) => ({ kind: 'event', raw, sig })),
  isStripeSandbox: vi.fn(() => true),
  isStripeTestMode: vi.fn(() => true),
}));

const payment = await import('../../server/services/paymentService.js');
const stripe = await import('../../server/services/stripeService.js');

describe('server/services/paymentService (fachada sobre a Stripe)', () => {
  it('isPaymentSandbox reflete o modo de testes da Stripe', () => {
    expect(payment.isPaymentSandbox()).toBe(true);
    stripe.isStripeTestMode.mockReturnValueOnce(false);
    expect(payment.isPaymentSandbox()).toBe(false);
  });

  it('initiateMbWayPayment delega com metadata vazia por omissão', async () => {
    const r = await payment.initiateMbWayPayment({ orderId: 'o1', amount: 10, mobileNumber: '9' });
    expect(r.kind).toBe('mbway');
    expect(stripe.createStripeMbWayPaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 'o1', amount: 10, mobileNumber: '9', metadata: {} })
    );
  });

  it('createAutomaticPaymentIntent delega todos os campos', async () => {
    const input = {
      orderId: 'o2',
      amount: 5,
      studentEmail: 'a@b.pt',
      studentName: 'A',
      phoneNumber: '9',
      shippingAddress: 'R',
      shippingPostalCode: '8000-000',
      shippingCity: 'Faro',
      description: 'd',
      metadata: { x: '1' },
    };
    const r = await payment.createAutomaticPaymentIntent(input);
    expect(r).toEqual({ kind: 'auto', args: input });
  });

  it('createCheckoutSession delega encomenda e URLs', async () => {
    const r = await payment.createCheckoutSession({
      order: { id: 1 },
      successUrl: 's',
      cancelUrl: 'c',
    });
    expect(r.args).toEqual({ order: { id: 1 }, successUrl: 's', cancelUrl: 'c' });
  });

  it('verifyStripeWebhook delega corpo e assinatura', () => {
    expect(payment.verifyStripeWebhook('raw', 'sig')).toEqual({
      kind: 'event',
      raw: 'raw',
      sig: 'sig',
    });
  });
});
