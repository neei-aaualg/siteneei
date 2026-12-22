import crypto from 'node:crypto';
import { readJsonBody, readRawBody, sendJson } from './api.js';
import { verifyAdminToken, verifyAdminTokenString } from './auth.js';
import { getCanonicalAppUrl } from './security.js';
import {
  getActiveShopCampaign,
  getAllShopCampaigns,
  getActiveShopCampaigns,
  getShopCampaignById,
  createShopCampaign,
  deleteShopCampaign,
  updateShopCampaign,
  preparePendingShopOrder,
  getPendingShopOrder,
  recordPaidShopOrder,
  createShopOrder,
  getShopOrderById,
  getShopOrderByPaymentRef,
  updateShopOrderPaymentStatus,
  updateShopOrderEmailSent,
  updateShopOrderStatus,
  updateMultipleShopOrderStatus,
  appendShopOrderAdminNotes,
  calculatePaymentFee,
  getAllShopOrders,
  getShopSummaryStats,
  getFactoryExportData,
  isSweatsAvailableEnv,
  isShowTestShopEnv,
  pendingOrdersCache,
  isWebhookEventProcessed,
  markWebhookEventProcessed,
  unmarkWebhookEventProcessed,
  createAdminManualOrder,
  getShopProfitMargins,
  saveShopProfitMargins,
  resetShopProfitMargins,
  calculateShopProfitSummary,
} from './db.js';
import {
  sendOrderConfirmationEmail,
  isSmtpConfigured,
  verifySmtpConnection,
} from './services/emailService.js';
import {
  initiateMbWayPayment,
  createAutomaticPaymentIntent,
  createCheckoutSession,
  verifyStripeWebhook,
  isPaymentSandbox,
} from './services/paymentService.js';
import { getStripeClient, isStripeSandbox } from './services/stripeService.js';
import { confirmChurrascoOrderPayment } from './db.js';
import { sendChurrascoTicketEmail } from './churrascoApi.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_ITEM_NAME = 'Sweat Oficial Engenharia Informática';
const DEFAULT_PICKUP_LOCATION = 'Gabinete NEEI (Sala 0.18, Edifício 1, Campus de Gambelas)';

export function errorMessage(err, fallback) {
  return err?.message || fallback;
}

function wantsAdminPreview(searchParams) {
  const value = searchParams?.get('admin_preview');
  return value === '1' || value === 'true';
}

/** Pré-visualização de administrador (loja de teste) num pedido de checkout. */
function isAdminPreviewCheckout(req, body) {
  const isAdmin =
    verifyAdminToken(req) || Boolean(body.adminToken && verifyAdminTokenString(body.adminToken));
  return Boolean(isAdmin && body.adminPreview && isShowTestShopEnv());
}

/** Metadados comuns enviados à Stripe para reconstruir/validar a encomenda. */
export function buildPaymentMetadata(order, isAdminPreview) {
  return {
    order_id: order.id,
    student_name: order.student_name,
    student_email: order.student_email,
    phone_number: order.phone_number,
    nif: order.nif || '',
    size: order.size,
    color: order.color || 'Preto',
    delivery_type: order.delivery_type,
    shipping_address: order.shipping_address || '',
    shipping_postal_code: order.shipping_postal_code || '',
    shipping_city: order.shipping_city || '',
    item_price: String(order.item_price),
    shipping_fee: String(order.shipping_fee),
    payment_fee: String(order.payment_fee || 0),
    total_amount: String(order.total_amount),
    is_admin_preview: isAdminPreview ? '1' : '0',
  };
}

/** Envia o email de confirmação se ainda não foi enviado, sem nunca falhar o pedido. */
async function sendConfirmationOnce(order, tag) {
  if (!order || order.email_sent) return;
  try {
    const emailResult = await sendOrderConfirmationEmail(order);
    if (emailResult?.success) {
      updateShopOrderEmailSent(order.id);
    }
  } catch (mailErr) {
    console.error(`[${tag}] Falha no disparo do email:`, mailErr.message);
  }
}

/** Neutraliza fórmulas (CSV injection) e escapa aspas numa célula CSV. */
export function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

const toCents = (amount) => Math.round(Number(amount) * 100);
const nowIso = () => new Date().toISOString();

function isChurrascoPayment(orderId, metadata) {
  return orderId.startsWith('churr_') || metadata?.type === 'churrasco';
}

function confirmChurrascoFromStripe(res, orderId, paymentRef, via) {
  try {
    const confirmed = confirmChurrascoOrderPayment(orderId, paymentRef);
    if (!confirmed.email_sent) {
      sendChurrascoTicketEmail(confirmed).catch((err) => {
        console.warn('[STRIPE WEBHOOK] Falha no email do bilhete:', err.message);
      });
    }
    console.log(`[STRIPE WEBHOOK] Passe Churrasco ${orderId} pago com sucesso via ${via}`);
    return sendJson(res, 200, { received: true, churrasco: true });
  } catch (err) {
    console.error(`[STRIPE WEBHOOK ERROR] Churrasco ${orderId}:`, err.message);
    return sendJson(res, 400, { error: err.message });
  }
}

/**
 * Reconstrói uma encomenda a partir dos metadados quando não existe em BD nem em cache
 * (ex: reinício do servidor). Nunca confia no montante dos metadados: recalcula-o a partir
 * da campanha ativa e exige que coincida com o valor efetivamente pago.
 */
function reconstructOrderFromStripe(orderId, fields, paidAmount) {
  const campaign = getActiveShopCampaign();
  const studentEmail = fields.studentEmail.trim().toLowerCase();
  const studentName = fields.studentName.trim();
  const size = fields.size.toUpperCase().trim();
  const deliveryType = fields.deliveryType === 'shipping' ? 'shipping' : 'pickup';

  if (
    !campaign ||
    studentName.length < 3 ||
    !EMAIL_REGEX.test(studentEmail) ||
    !campaign.sizes_available.includes(size)
  ) {
    console.error('[STRIPE WEBHOOK SECURITY] Rejeitado fallback: metadados inválidos');
    return { error: 'Metadados inválidos para criação da encomenda' };
  }

  const itemPrice = campaign.item_price;
  const shippingFee = deliveryType === 'shipping' ? campaign.shipping_fee : 0;
  const paymentFee = calculatePaymentFee(itemPrice + shippingFee);
  const expectedTotal = Math.round((itemPrice + shippingFee + paymentFee) * 100) / 100;
  const expectedCents = toCents(expectedTotal);

  if (paidAmount !== expectedCents) {
    console.error(
      `[STRIPE WEBHOOK SECURITY] Rejeitado fallback: valor recebido ${paidAmount} != esperado ${expectedCents}`
    );
    return { error: 'Montante forjado ou inconsistente com a campanha' };
  }

  return {
    order: {
      id: orderId,
      campaign_id: campaign.id,
      item_name: campaign.item_name || DEFAULT_ITEM_NAME,
      student_name: studentName,
      student_email: studentEmail,
      phone_number: fields.phone,
      nif: fields.nif || 'Consumidor Final',
      size,
      color: fields.color || 'Preto',
      delivery_type: deliveryType,
      shipping_address: fields.shippingAddress || null,
      shipping_postal_code: fields.shippingPostalCode || null,
      shipping_city: fields.shippingCity || null,
      item_price: itemPrice,
      shipping_fee: shippingFee,
      payment_fee: paymentFee,
      total_amount: expectedTotal,
      isAdminPreview: fields.isAdminPreview,
    },
  };
}

function metadataFields(meta, overrides) {
  return {
    studentEmail: meta.student_email || '',
    studentName: meta.student_name || '',
    size: meta.size || '',
    deliveryType: meta.delivery_type,
    phone: meta.phone_number || '',
    nif: meta.nif,
    color: meta.color,
    shippingAddress: meta.shipping_address,
    shippingPostalCode: meta.shipping_postal_code,
    shippingCity: meta.shipping_city,
    isAdminPreview: meta.is_admin_preview === '1',
    ...overrides,
  };
}

/**
 * Regista o pagamento Stripe de uma encomenda da loja (PaymentIntent ou Checkout Session),
 * validando reutilização da referência e o montante pago.
 */
async function settleShopPayment(res, { orderId, paymentRef, paidAmount, fields }) {
  const existingWithRef = getShopOrderByPaymentRef(paymentRef);
  if (existingWithRef && existingWithRef.id !== orderId) {
    console.warn(
      `[STRIPE WEBHOOK SECURITY] Reutilização de ${paymentRef} na encomenda ${orderId} (já pertence a ${existingWithRef.id})`
    );
    return sendJson(res, 400, { error: 'Referência de pagamento já associada a outra encomenda' });
  }

  let order = getShopOrderById(orderId);
  const pendingOrder = getPendingShopOrder(orderId);
  const targetOrder = order || pendingOrder;

  if (targetOrder) {
    const expectedCents = toCents(targetOrder.total_amount);
    if (paidAmount !== expectedCents) {
      console.error(
        `[STRIPE WEBHOOK SECURITY] Discrepância de montante para ${orderId}: recebido ${paidAmount}, esperado ${expectedCents}`
      );
      return sendJson(res, 400, { error: 'Montante pago não coincide com a encomenda' });
    }
    if (!order) {
      order = recordPaidShopOrder(pendingOrder, paymentRef, nowIso());
    } else if (order.payment_status !== 'paid') {
      order = updateShopOrderPaymentStatus(order.id, 'paid', paymentRef, nowIso());
    }
  } else {
    const rebuilt = reconstructOrderFromStripe(orderId, fields, paidAmount);
    if (rebuilt.error) {
      return sendJson(res, 400, { error: rebuilt.error });
    }
    order = recordPaidShopOrder(rebuilt.order, paymentRef, nowIso());
  }

  await sendConfirmationOnce(order, 'WEBHOOK ERROR');
  return sendJson(res, 200, { received: true });
}

async function handlePaymentIntentSucceeded(res, paymentIntent) {
  const metadata = paymentIntent.metadata || {};
  const orderId = metadata.order_id;

  // Em modo real, confirma diretamente na API Stripe para prevenir spoofing
  if (!isStripeSandbox() && paymentIntent.id) {
    const stripe = getStripeClient();
    if (stripe) {
      try {
        const verifiedPi = await stripe.paymentIntents.retrieve(paymentIntent.id);
        if (verifiedPi?.status !== 'succeeded') {
          console.warn('[STRIPE WEBHOOK] PaymentIntent não confirmado:', paymentIntent.id);
          return sendJson(res, 400, { error: 'PaymentIntent status not succeeded' });
        }
      } catch (vErr) {
        console.error('[STRIPE WEBHOOK VERIFY ERROR]', vErr.message);
        return sendJson(res, 400, { error: 'Falha ao validar PaymentIntent na Stripe' });
      }
    }
  }

  if (paymentIntent.currency && paymentIntent.currency.toLowerCase() !== 'eur') {
    console.warn(`[STRIPE WEBHOOK] Moeda inválida: ${paymentIntent.currency}`);
    return sendJson(res, 400, { error: 'Moeda inválida' });
  }

  if (!orderId) return sendJson(res, 200, { received: true });

  if (isChurrascoPayment(orderId, metadata)) {
    return confirmChurrascoFromStripe(res, orderId, paymentIntent.id, 'PaymentIntent');
  }

  return settleShopPayment(res, {
    orderId,
    paymentRef: paymentIntent.id,
    paidAmount: paymentIntent.amount_received || paymentIntent.amount || 0,
    fields: metadataFields(metadata),
  });
}

async function handleCheckoutSessionPaid(res, session) {
  // Em pagamentos assíncronos, checkout.session.completed pode chegar ainda sem pagamento
  if (session.payment_status !== 'paid') {
    console.log(
      `[STRIPE WEBHOOK] Sessão ${session.id} ainda não paga (payment_status: ${session.payment_status})`
    );
    return sendJson(res, 200, { received: true, payment_status: session.payment_status });
  }

  const metadata = session.metadata || {};
  const customer = session.customer_details || {};
  const orderId = session.client_reference_id || metadata.order_id;
  const paymentRef = session.payment_intent || session.id;

  if (session.currency && session.currency.toLowerCase() !== 'eur') {
    console.warn(`[STRIPE WEBHOOK] Moeda inválida na sessão: ${session.currency}`);
    return sendJson(res, 400, { error: 'Moeda inválida' });
  }

  if (!orderId) return sendJson(res, 200, { received: true });

  if (isChurrascoPayment(orderId, metadata)) {
    return confirmChurrascoFromStripe(res, orderId, paymentRef, 'Checkout');
  }

  return settleShopPayment(res, {
    orderId,
    paymentRef,
    paidAmount: session.amount_total || 0,
    fields: metadataFields(metadata, {
      studentEmail: metadata.student_email || customer.email || session.customer_email || '',
      studentName: metadata.student_name || customer.name || '',
      size: metadata.size || 'M',
      phone: metadata.phone_number || customer.phone || '',
      isAdminPreview: false,
    }),
  });
}

function markUnpaidOrder(obj, status, eventType) {
  const orderId = obj.metadata?.order_id || obj.client_reference_id;
  const order = orderId ? getShopOrderById(orderId) : null;
  if (order && order.payment_status !== 'paid') {
    updateShopOrderPaymentStatus(orderId, status);
    console.log(`[STRIPE WEBHOOK] Encomenda ${orderId} marcada como ${status} (${eventType})`);
  }
}

function findOrderForCharge(paymentRef, metadata) {
  return (
    getShopOrderByPaymentRef(paymentRef) ||
    (metadata?.order_id ? getShopOrderById(metadata.order_id) : null)
  );
}

function recordChargeAudit(eventType, obj) {
  if (eventType === 'charge.refunded') {
    const order = findOrderForCharge(obj.payment_intent || obj.id, obj.metadata);
    if (order) {
      const refundAmount = ((obj.amount_refunded || 0) / 100).toFixed(2);
      console.log(`[STRIPE AUDIT] Reembolso registado para ${order.id}: ${refundAmount}€`);
      appendShopOrderAdminNotes(
        order.id,
        `[REEMBOLSO STRIPE] Valor: ${refundAmount}€ em ${nowIso()}`
      );
    }
    return;
  }

  const order = findOrderForCharge(obj.payment_intent || obj.charge, obj.metadata);
  if (order) {
    const disputeAmount = ((obj.amount || 0) / 100).toFixed(2);
    console.warn(`[STRIPE AUDIT WARNING] Disputa aberta para ${order.id}: ${obj.id}`);
    appendShopOrderAdminNotes(
      order.id,
      `[DISPUTA BANCÁRIA STRIPE] Disputa ${obj.id} (${disputeAmount}€) iniciada em ${nowIso()}`
    );
  }
}

const FAILED_PAYMENT_EVENTS = new Set([
  'payment_intent.payment_failed',
  'payment_intent.canceled',
  'checkout.session.async_payment_failed',
]);
const SESSION_PAID_EVENTS = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
]);
const CHARGE_AUDIT_EVENTS = new Set(['charge.refunded', 'charge.dispute.created']);

async function handleStripeWebhook(req, res) {
  const signature = req.headers['stripe-signature'];
  const rawBody = await readRawBody(req);
  let event;

  try {
    event = verifyStripeWebhook(rawBody, signature);
  } catch (err) {
    console.error('[STRIPE WEBHOOK SIGNATURE ERROR]', err.message);
    return sendJson(res, 400, { error: `Webhook Error: ${err.message}` });
  }

  console.log(`[STRIPE WEBHOOK] Evento recebido: ${event.type} (ID: ${event.id})`);

  // Deduplicação de eventos (prevenção contra replay). O evento é marcado antes do
  // processamento (bloqueia entregas concorrentes) e desmarcado se falhar, para que o
  // reenvio automático da Stripe possa voltar a processá-lo.
  if (event.id) {
    if (isWebhookEventProcessed(event.id)) {
      console.log(`[STRIPE WEBHOOK] Evento já processado (deduplicated): ${event.id}`);
      return sendJson(res, 200, { received: true, deduplicated: true });
    }
    markWebhookEventProcessed(event.id);
  }

  let succeeded = false;
  try {
    const result = await dispatchStripeEvent(res, event);
    succeeded = res.statusCode < 300;
    return result;
  } finally {
    if (event.id && !succeeded) unmarkWebhookEventProcessed(event.id);
  }
}

async function dispatchStripeEvent(res, event) {
  const obj = event.data?.object || {};

  if (event.type === 'payment_intent.succeeded') {
    return handlePaymentIntentSucceeded(res, obj);
  }
  if (SESSION_PAID_EVENTS.has(event.type)) {
    return handleCheckoutSessionPaid(res, obj);
  }
  if (FAILED_PAYMENT_EVENTS.has(event.type)) {
    markUnpaidOrder(obj, 'failed', event.type);
  } else if (event.type === 'checkout.session.expired') {
    markUnpaidOrder(obj, 'expired', event.type);
  } else if (CHARGE_AUDIT_EVENTS.has(event.type)) {
    recordChargeAudit(event.type, obj);
  }

  return sendJson(res, 200, { received: true });
}

/**
 * Confirma o pagamento após conclusão no widget/redirect, validando-o na Stripe.
 */
async function handleConfirmPayment(req, res) {
  const body = await readJsonBody(req);
  const { orderId, paymentIntentId } = body;

  if (!orderId) {
    return sendJson(res, 400, { error: 'orderId é obrigatório' });
  }

  let order = getShopOrderById(orderId);
  if (order && order.payment_status === 'paid') {
    return sendJson(res, 200, { success: true, order });
  }

  const pending = getPendingShopOrder(orderId);
  if (!pending && !order) {
    return sendJson(res, 404, { error: 'Encomenda não encontrada ou já expirada.' });
  }

  const targetOrder = order || pending;
  let isPaid = false;
  let confirmedRef = paymentIntentId;

  // Fail-closed: em produção NUNCA aceita pagamentos sem validação na Stripe
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd && isStripeSandbox()) {
    isPaid = true;
    confirmedRef = paymentIntentId || `client-confirmed-${Date.now()}`;
  } else if (paymentIntentId) {
    const stripe = getStripeClient();
    if (!stripe) {
      return sendJson(res, 500, { error: 'Serviço de pagamentos não configurado no servidor.' });
    }

    // Prevenção contra reutilização de PaymentIntent
    const existingWithRef = getShopOrderByPaymentRef(paymentIntentId);
    if (existingWithRef && existingWithRef.id !== targetOrder.id) {
      console.warn(
        `[CONFIRM PAYMENT WARNING] Reutilização do PaymentIntent ${paymentIntentId} na encomenda ${targetOrder.id} (já associado a ${existingWithRef.id})`
      );
      return sendJson(res, 400, { error: 'Este identificador de pagamento já foi utilizado.' });
    }

    let pi;
    try {
      pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    } catch (e) {
      console.error('[CONFIRM PAYMENT ERROR]', e.message);
      return sendJson(res, 400, { error: 'Falha ao validar estado do pagamento na Stripe.' });
    }
    if (!pi) {
      return sendJson(res, 400, { error: 'PaymentIntent não encontrado na Stripe.' });
    }
    if ((pi.currency || '').toLowerCase() !== 'eur') {
      console.warn(`[CONFIRM PAYMENT] Moeda inválida: ${pi.currency} (esperado: eur)`);
      return sendJson(res, 400, { error: 'Moeda de pagamento inválida.' });
    }

    const expectedAmountInCents = toCents(targetOrder.total_amount);
    const receivedAmount = pi.amount_received || pi.amount || 0;
    if (receivedAmount !== expectedAmountInCents) {
      console.warn(
        `[CONFIRM PAYMENT] Valor incorreto: recebido ${receivedAmount}, esperado ${expectedAmountInCents} para ${targetOrder.id}`
      );
      return sendJson(res, 400, { error: 'O valor pago não coincide com o total da encomenda.' });
    }

    const piOrderId = pi.metadata?.order_id;
    if (piOrderId && piOrderId.toUpperCase() !== targetOrder.id.toUpperCase()) {
      console.warn(
        `[CONFIRM PAYMENT] Encomenda no PI (${piOrderId}) não coincide com o pedido (${targetOrder.id})`
      );
      return sendJson(res, 400, {
        error: 'Identificador de encomenda não corresponde a este pagamento.',
      });
    }

    if (pi.status === 'succeeded') {
      isPaid = true;
      confirmedRef = pi.id;
    }
  }

  if (!isPaid) {
    return sendJson(res, 400, { error: 'Pagamento ainda não confirmado pela rede.' });
  }

  order = order
    ? updateShopOrderPaymentStatus(order.id, 'paid', confirmedRef)
    : recordPaidShopOrder(pending, confirmedRef);
  await sendConfirmationOnce(order, 'CONFIRM EMAIL ERROR');
  return sendJson(res, 200, { success: true, order });
}

/**
 * Roteador de endpoints da Loja e Encomendas de Sweats
 * Devolve true se o pedido foi tratado, ou false se a rota não corresponder
 */
export async function handleShopApi(req, res, pathname, searchParams) {
  try {
    /* =========================================================================
       ROTAS PÚBLICAS DA LOJA
       ========================================================================= */

    // 1. GET /api/shop/campaign - Obter dados da campanha ativa
    if (pathname === '/api/shop/campaign' && req.method === 'GET') {
      const isTestShopAllowed = isShowTestShopEnv();
      const isAdminPreview = Boolean(
        verifyAdminToken(req) && wantsAdminPreview(searchParams) && isTestShopAllowed
      );

      const campaign = getActiveShopCampaign(isAdminPreview);
      if (!campaign) {
        return sendJson(res, 404, { error: 'Nenhuma campanha ativa no momento.' });
      }

      return sendJson(res, 200, {
        campaign,
        campaigns: getActiveShopCampaigns(isAdminPreview),
        sweatsAvailable:
          isAdminPreview || (Boolean(campaign.is_available) && isSweatsAvailableEnv()),
        isSandbox: isPaymentSandbox(),
        isAdminPreview,
        showTestShop: isTestShopAllowed,
      });
    }

    // 1b. GET /api/shop/products - Obter todos os produtos/artigos ativos
    if (pathname === '/api/shop/products' && req.method === 'GET') {
      const isAdminPreview = Boolean(
        verifyAdminToken(req) && wantsAdminPreview(searchParams) && isShowTestShopEnv()
      );
      return sendJson(res, 200, { products: getActiveShopCampaigns(isAdminPreview) });
    }

    // 2. POST /api/shop/create-payment-intent - Preparar encomenda em memória + criar PaymentIntent
    // NUNCA grava na tabela da BD a menos que esteja já pago e confirmado
    if (pathname === '/api/shop/create-payment-intent' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const isAdminPreview = isAdminPreviewCheckout(req, body);
      const order = preparePendingShopOrder(body, isAdminPreview);

      const paymentResult = await createAutomaticPaymentIntent({
        orderId: order.id,
        amount: order.total_amount,
        studentEmail: order.student_email,
        studentName: order.student_name,
        phoneNumber: order.phone_number,
        shippingAddress: order.shipping_address,
        shippingPostalCode: order.shipping_postal_code,
        shippingCity: order.shipping_city,
        description: `NEEI - ${order.item_name} ${order.size}${isAdminPreview ? ' (Modo Teste 50c)' : ''}`,
        metadata: {
          ...buildPaymentMetadata(order, isAdminPreview),
          campaign_id: order.campaign_id,
          item_name: order.item_name,
          bundle_selections: order.bundle_selections
            ? JSON.stringify(order.bundle_selections).slice(0, 500)
            : '',
        },
      });

      if (!paymentResult.success) {
        return sendJson(res, 400, {
          error: errorMessage(paymentResult, 'Falha ao criar pedido de pagamento.'),
        });
      }

      order.payment_ref = paymentResult.paymentIntentId;
      pendingOrdersCache.set(order.id, order);

      return sendJson(res, 201, {
        success: true,
        orderId: order.id,
        itemName: order.item_name,
        itemPrice: order.item_price,
        shippingFee: order.shipping_fee,
        paymentFee: order.payment_fee,
        totalAmount: order.total_amount,
        clientSecret: paymentResult.clientSecret,
        publishableKey: paymentResult.publishableKey,
        provider: paymentResult.provider,
        isSandbox: isPaymentSandbox(),
        isAdminPreview,
        bundleSelections: order.bundle_selections,
      });
    }

    // 3. POST /api/shop/checkout - Iniciar pagamento direto MB WAY
    if (pathname === '/api/shop/checkout' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const isAdminPreview = isAdminPreviewCheckout(req, body);
      const order = preparePendingShopOrder(body, isAdminPreview);

      const paymentResult = await initiateMbWayPayment({
        orderId: order.id,
        amount: order.total_amount,
        mobileNumber: order.phone_number,
        studentEmail: order.student_email,
        studentName: order.student_name,
        description: `NEEI - Sweat ${order.size}`,
        metadata: buildPaymentMetadata(order, isAdminPreview),
      });

      if (!paymentResult.success) {
        return sendJson(res, 400, {
          error: errorMessage(paymentResult, 'Falha ao solicitar pagamento.'),
        });
      }

      order.payment_ref = paymentResult.paymentIntentId || paymentResult.requestId;
      pendingOrdersCache.set(order.id, order);

      return sendJson(res, 201, {
        success: true,
        orderId: order.id,
        itemName: order.item_name,
        itemPrice: order.item_price,
        shippingFee: order.shipping_fee,
        paymentFee: order.payment_fee,
        totalAmount: order.total_amount,
        phoneNumber: order.phone_number,
        expiresInSeconds: paymentResult.expiresInSeconds || 300,
        message: paymentResult.message,
        clientSecret: paymentResult.clientSecret,
        provider: paymentResult.provider,
        isSandbox: isPaymentSandbox(),
      });
    }

    // 4. POST /api/shop/checkout-session - Criar sessão Stripe Checkout
    if (pathname === '/api/shop/checkout-session' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const order = preparePendingShopOrder(body);

      const baseUrl = getCanonicalAppUrl(req);
      const sessionResult = await createCheckoutSession({
        order,
        successUrl: `${baseUrl}/merch?payment_intent_done=1&orderId=${order.id}`,
        cancelUrl: `${baseUrl}/merch?canceled=true&orderId=${order.id}`,
      });

      if (!sessionResult.success) {
        return sendJson(res, 400, {
          error: errorMessage(sessionResult, 'Erro ao gerar sessão de pagamento Stripe.'),
        });
      }

      order.payment_ref = sessionResult.sessionId;
      pendingOrdersCache.set(order.id, order);

      return sendJson(res, 201, {
        success: true,
        orderId: order.id,
        checkoutUrl: sessionResult.url,
        sessionId: sessionResult.sessionId,
      });
    }

    // 5. GET /api/shop/order-status/:id ou /api/shop/track/:id - Consultar estado da encomenda
    const trackMatch = /^\/api\/shop\/(?:order-status|track)\/(.*)$/.exec(pathname);
    if (trackMatch && req.method === 'GET') {
      const orderId = trackMatch[1].trim().replace(/^#/, '');
      const order = getShopOrderById(orderId) || getPendingShopOrder(orderId);

      if (!order) {
        return sendJson(res, 404, { error: 'Encomenda não encontrada.' });
      }

      const campaign = getActiveShopCampaign();
      return sendJson(res, 200, {
        orderId: order.id,
        paymentStatus: order.payment_status,
        orderStatus: order.order_status,
        paidAt: order.paid_at || null,
        createdAt: order.created_at || null,
        studentName: order.student_name,
        itemName: order.item_name || DEFAULT_ITEM_NAME,
        size: order.size,
        color: order.color || 'Preto',
        itemPrice: order.item_price,
        shippingFee: order.shipping_fee,
        paymentFee: order.payment_fee || 0,
        totalAmount: order.total_amount,
        deliveryType: order.delivery_type,
        shippingAddress: order.shipping_address || null,
        shippingPostalCode: order.shipping_postal_code || null,
        shippingCity: order.shipping_city || null,
        pickupLocation: campaign?.pickup_location || DEFAULT_PICKUP_LOCATION,
        bundle_selections: order.bundle_selections,
      });
    }

    // 6. POST /api/shop/confirm-payment
    if (pathname === '/api/shop/confirm-payment' && req.method === 'POST') {
      return await handleConfirmPayment(req, res);
    }

    // 7. POST /api/webhooks/stripe - Callback oficial da Stripe (PaymentIntent & Checkout Sessions)
    if (pathname === '/api/webhooks/stripe' && req.method === 'POST') {
      return await handleStripeWebhook(req, res);
    }

    // 8. POST /api/shop/simulate-payment - Simulação manual para testes em Sandbox
    if (pathname === '/api/shop/simulate-payment' && req.method === 'POST') {
      if (process.env.NODE_ENV === 'production' && !isPaymentSandbox()) {
        return sendJson(res, 403, { error: 'Simulação desativada em ambiente de produção.' });
      }

      const { orderId } = await readJsonBody(req);
      if (!orderId) {
        return sendJson(res, 400, { error: 'orderId é obrigatório' });
      }

      const existing = getShopOrderById(orderId);
      const pending = existing ? null : getPendingShopOrder(orderId);
      if (!existing && !pending) {
        return sendJson(res, 404, { error: 'Encomenda não encontrada' });
      }

      const ref = `simulated-${crypto.randomUUID()}`;
      const order = existing
        ? updateShopOrderPaymentStatus(existing.id, 'paid', ref, nowIso())
        : recordPaidShopOrder(pending, ref);
      await sendConfirmationOnce(order, 'SIMULATE EMAIL ERROR');

      return sendJson(res, 200, {
        success: true,
        message: 'Pagamento simulado com sucesso e email de confirmação despachado.',
        order,
      });
    }

    /* =========================================================================
       ROTAS ADMINISTRATIVAS DA LOJA (REQUEREM TOKEN ADMIN)
       ========================================================================= */
    if (pathname.startsWith('/api/admin/shop/')) {
      if (!verifyAdminToken(req)) {
        return sendJson(res, 401, { error: 'Acesso não autorizado. Sessão expirada ou inválida.' });
      }

      // GET /api/admin/shop/campaign
      if (pathname === '/api/admin/shop/campaign' && req.method === 'GET') {
        const campaign = getActiveShopCampaign();
        return sendJson(res, 200, { campaign });
      }

      // PUT /api/admin/shop/campaign
      if (pathname === '/api/admin/shop/campaign' && req.method === 'PUT') {
        const body = await readJsonBody(req);
        const active = getActiveShopCampaign();
        const updated = updateShopCampaign(active.id, body);
        return sendJson(res, 200, { campaign: updated, message: 'Campanha atualizada' });
      }

      // GET /api/admin/shop/products - Listar todos os produtos/campanhas
      if (pathname === '/api/admin/shop/products' && req.method === 'GET') {
        const products = getAllShopCampaigns();
        return sendJson(res, 200, { products });
      }

      // POST /api/admin/shop/products - Criar novo produto
      if (pathname === '/api/admin/shop/products' && req.method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const product = createShopCampaign(body);
          return sendJson(res, 201, { product, message: 'Produto criado com sucesso' });
        } catch (err) {
          return sendJson(res, 400, { error: errorMessage(err, 'Erro ao criar produto') });
        }
      }

      // PUT /api/admin/shop/products/:id - Atualizar produto existente
      if (pathname.startsWith('/api/admin/shop/products/') && req.method === 'PUT') {
        const productId = pathname.replace('/api/admin/shop/products/', '').trim();
        const body = await readJsonBody(req);
        try {
          const updated = updateShopCampaign(productId, body);
          return sendJson(res, 200, {
            product: updated,
            message: 'Produto atualizado com sucesso',
          });
        } catch (err) {
          return sendJson(res, 400, { error: errorMessage(err, 'Erro ao atualizar produto') });
        }
      }

      // DELETE /api/admin/shop/products/:id - Eliminar produto
      if (pathname.startsWith('/api/admin/shop/products/') && req.method === 'DELETE') {
        const productId = pathname.replace('/api/admin/shop/products/', '').trim();
        try {
          deleteShopCampaign(productId);
          return sendJson(res, 200, { success: true, message: 'Produto eliminado com sucesso' });
        } catch (err) {
          return sendJson(res, 400, { error: errorMessage(err, 'Erro ao eliminar produto') });
        }
      }

      // GET /api/admin/shop/stats
      if (pathname === '/api/admin/shop/stats' && req.method === 'GET') {
        const stats = getShopSummaryStats();
        return sendJson(res, 200, stats);
      }

      // GET /api/admin/shop/profit-margins - Consultar margens e resumo de lucro
      if (pathname === '/api/admin/shop/profit-margins' && req.method === 'GET') {
        const margins = getShopProfitMargins();
        const stats = getShopSummaryStats();
        return sendJson(res, 200, {
          margins,
          profitSummary: stats.profitSummary,
        });
      }

      // PUT /api/admin/shop/profit-margins - Atualizar margens de lucro
      if (pathname === '/api/admin/shop/profit-margins' && req.method === 'PUT') {
        const body = await readJsonBody(req);
        try {
          const marginsList = Array.isArray(body) ? body : body.margins;
          if (!Array.isArray(marginsList)) {
            return sendJson(res, 400, {
              error: 'O corpo do pedido deve conter um array de margens.',
            });
          }
          const updated = saveShopProfitMargins(marginsList);
          const stats = getShopSummaryStats();
          return sendJson(res, 200, {
            margins: updated,
            profitSummary: stats.profitSummary,
            message: 'Margens de lucro atualizadas com sucesso.',
          });
        } catch (err) {
          return sendJson(res, 400, {
            error: errorMessage(err, 'Erro ao guardar margens de lucro'),
          });
        }
      }

      // POST /api/admin/shop/profit-margins/reset - Restaurar valores originais da tabela
      if (pathname === '/api/admin/shop/profit-margins/reset' && req.method === 'POST') {
        const resetMargins = resetShopProfitMargins();
        const stats = getShopSummaryStats();
        return sendJson(res, 200, {
          margins: resetMargins,
          profitSummary: stats.profitSummary,
          message: 'Margens restauradas para os valores predefinidos da tabela.',
        });
      }

      // GET /api/admin/shop/orders
      if (pathname === '/api/admin/shop/orders' && req.method === 'GET') {
        const filters = {
          payment_status: searchParams?.get('payment_status') || undefined,
          order_status: searchParams?.get('order_status') || undefined,
          size: searchParams?.get('size') || undefined,
          delivery_type: searchParams?.get('delivery_type') || undefined,
          is_admin_created: searchParams?.get('is_admin_created') || undefined,
          search: searchParams?.get('search') || undefined,
        };

        const orders = getAllShopOrders(filters);
        return sendJson(res, 200, { orders });
      }

      // POST /api/admin/shop/orders - Criar encomenda manualmente por administrador
      if (pathname === '/api/admin/shop/orders' && req.method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const newOrder = createAdminManualOrder(body);
          if (body.send_email && newOrder.payment_status === 'paid') {
            await sendConfirmationOnce(newOrder, 'ADMIN MANUAL ORDER EMAIL ERROR');
          }
          return sendJson(res, 201, { success: true, order: newOrder });
        } catch (err) {
          return sendJson(res, 400, { error: errorMessage(err, 'Erro ao criar encomenda manual') });
        }
      }

      // PATCH /api/admin/shop/orders/bulk-status - Atualizar estado de múltiplas encomendas de uma só vez
      if (
        (pathname === '/api/admin/shop/orders/bulk-status' ||
          pathname === '/api/admin/shop/orders/bulk-status/') &&
        (req.method === 'PATCH' || req.method === 'POST')
      ) {
        const body = await readJsonBody(req);
        const { order_ids, order_status } = body;

        if (!Array.isArray(order_ids) || order_ids.length === 0) {
          return sendJson(res, 400, {
            error: 'order_ids deve ser uma lista não vazia de identificadores de encomenda',
          });
        }

        if (!order_status) {
          return sendJson(res, 400, { error: 'order_status é obrigatório' });
        }

        try {
          const updatedCount = updateMultipleShopOrderStatus(order_ids, order_status);
          return sendJson(res, 200, { success: true, updatedCount });
        } catch (err) {
          return sendJson(res, 400, { error: errorMessage(err, 'Erro ao atualizar encomendas') });
        }
      }

      // PATCH /api/admin/shop/orders/:id - Atualizar estado da encomenda (produção, envio, etc.)
      if (pathname.startsWith('/api/admin/shop/orders/') && req.method === 'PATCH') {
        const orderId = pathname.replace('/api/admin/shop/orders/', '').trim();
        const body = await readJsonBody(req);
        const { order_status } = body;

        if (!order_status) {
          return sendJson(res, 400, { error: 'order_status é obrigatório' });
        }

        const success = updateShopOrderStatus(orderId, order_status);
        if (!success) {
          return sendJson(res, 404, { error: 'Encomenda não encontrada' });
        }

        const order = getShopOrderById(orderId);
        return sendJson(res, 200, { success: true, order });
      }

      // POST /api/admin/shop/orders/:id/resend-email - Reenviar email de confirmação
      if (pathname.includes('/resend-email') && req.method === 'POST') {
        const orderId = pathname
          .replace('/api/admin/shop/orders/', '')
          .replace('/resend-email', '')
          .trim();
        const order = getShopOrderById(orderId);

        if (!order) {
          return sendJson(res, 404, { error: 'Encomenda não encontrada' });
        }

        const emailResult = await sendOrderConfirmationEmail(order);
        if (!emailResult?.success) {
          return sendJson(res, 500, {
            error: emailResult?.error || 'Falha ao reenviar email',
          });
        }
        updateShopOrderEmailSent(order.id);
        return sendJson(res, 200, {
          success: true,
          message: `Email reenviado para ${order.student_email}`,
        });
      }

      // GET /api/admin/shop/smtp-status - Verificar estado da ligação SMTP
      if (pathname === '/api/admin/shop/smtp-status' && req.method === 'GET') {
        const verification = await verifySmtpConnection();
        return sendJson(res, 200, {
          isConfigured: isSmtpConfigured(),
          verification,
        });
      }

      // POST /api/admin/shop/test-email - Testar envio de email via painel admin
      if (pathname === '/api/admin/shop/test-email' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const targetEmail = (body.email || process.env.SMTP_USER || 'neei@aaualg.pt')
          .trim()
          .toLowerCase();

        const testOrder = {
          id: 'SW-TEST-EMAIL',
          student_name: 'Administrador NEEI (Teste)',
          student_email: targetEmail,
          phone_number: '912345678',
          delivery_type: 'pickup',
          item_price: 25.0,
          shipping_fee: 0,
          payment_fee: 0.63,
          total_amount: 25.63,
          size: 'M',
          color: 'Preto',
        };

        const result = await sendOrderConfirmationEmail(testOrder);
        return sendJson(res, result.success ? 200 : 500, {
          ...result,
          targetEmail,
          isSmtpConfigured: isSmtpConfigured(),
        });
      }

      // GET /api/admin/shop/export-factory - Descarregar CSV de produção
      if (pathname === '/api/admin/shop/export-factory' && req.method === 'GET') {
        const rows = getFactoryExportData();

        // Cabeçalhos CSV em UTF-8 com BOM para abrir perfeitamente no Microsoft Excel
        const headers = [
          'ID Encomenda',
          'Nome do Aluno',
          'Email',
          'Telemóvel',
          'Tamanho',
          'Cor',
          'Modalidade de Entrega',
          'Morada de Envio',
          'NIF',
          'Total Pago',
          'Data de Pagamento',
        ];

        let csv = '\uFEFF' + headers.join(';') + '\n';
        for (const r of rows) {
          const line = [
            r.id,
            r.aluno,
            r.email,
            r.telemovel,
            r.tamanho,
            r.cor,
            r.entrega,
            r.morada_completa,
            r.nif,
            r.total_pago,
            r.data_pagamento,
          ].map(csvCell);
          csv += line.join(';') + '\n';
        }

        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="encomendas_sweats_fabrica.csv"',
          'Cache-Control': 'no-store',
        });
        res.end(csv);
        return true;
      }
    }

    return false;
  } catch (err) {
    console.error('[SHOP API ERROR]', err);
    return sendJson(res, err.statusCode || 500, {
      error: errorMessage(err, 'Erro interno no servidor da loja.'),
    });
  }
}
