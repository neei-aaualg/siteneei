import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let db;
let tmpDir;

const student = (extra = {}) => ({
  student_name: 'Joana Teste',
  student_email: 'joana@ualg.pt',
  phone_number: '912345678',
  size: 'M',
  delivery_type: 'pickup',
  ...extra,
});

const baseCampaign = () => db.getActiveShopCampaign();

function paidOrder(extra = {}, ref) {
  const pending = db.preparePendingShopOrder(student(extra));
  return db.recordPaidShopOrder({ ...pending, ...extra }, ref);
}

beforeEach(async () => {
  vi.resetModules();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neei-db-shop-'));
  process.env.DATABASE_PATH = path.join(tmpDir, 'shop.db');
  delete process.env.SWEATS_AVAILABLE;
  delete process.env.SHOW_TEST_SHOP;
  db = await import('../../server/db.js');
});

afterEach(() => {
  db?.db?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('tamanhos e formatação de produtos', () => {
  it('sortShopSizes ordena tamanhos canónicos e põe os restantes no fim', () => {
    expect(db.sortShopSizes('x')).toEqual(db.CANONICAL_SHOP_SIZES);
    expect(db.sortShopSizes(['XL', 'Único', 'S', 'ABC', 'M'])).toEqual([
      'S',
      'M',
      'XL',
      'ABC',
      'Único',
    ]);
  });

  it('formatShopCampaignRow aceita valores já interpretados', () => {
    const row = db.formatShopCampaignRow({
      id: 'p1',
      item_price: '10',
      shipping_fee: '2',
      is_active: 1,
      sizes_available: ['L', 'S'],
      colors_available: [' Azul ', ''],
      color_images: { Azul: '/a.png' },
      size_guide: { M: {} },
      features: ['  A  '],
      bundle_items: [{ campaign_id: 'x' }],
      category: null,
      display_order: 'abc',
    });
    expect(row).toMatchObject({
      sizes_available: ['S', 'L'],
      colors_available: ['Azul'],
      color_images: { Azul: '/a.png' },
      size_guide: { M: {} },
      features: ['A'],
      category: 'Pack',
      is_bundle: true,
      display_order: 0,
    });
  });

  it('formatShopCampaignRow usa valores por omissão para JSON inválido ou em falta', () => {
    const row = db.formatShopCampaignRow({
      id: 'p2',
      sizes_available: '{x',
      colors_available: '[]',
      color_images: '[1]',
      size_guide: '"texto"',
      features: '[]',
      bundle_items: '{x',
      category: 'Acessórios',
      allow_shipping: 0,
    });
    expect(row.sizes_available).toEqual(db.CANONICAL_SHOP_SIZES);
    expect(row.colors_available).toEqual(['Preto']);
    expect(row.color_images).toEqual({});
    expect(row.size_guide).toBeNull();
    expect(row.features.at(-1)).toBe('Recolha no Campus de Gambelas');
    expect(row.bundle_items).toEqual([]);
    expect(row.category).toBe('Acessórios');
    expect(db.formatShopCampaignRow({ id: 'p3', category: '' }).size_guide).toEqual(
      db.DEFAULT_SHOP_SIZE_GUIDE
    );
    expect(db.formatShopCampaignRow(null)).toBeNull();
    expect(db.formatShopCampaignRow({ id: 'p4' }).category).toBe('Vestuário');
  });

  it('em pré-visualização de admin o preço é 0.50€ e sem stock a imagem fica oculta', () => {
    expect(
      db.formatShopCampaignRow({ id: 'p', item_price: 25, is_active: 1 }, true).item_price
    ).toBe(0.5);
    process.env.SWEATS_AVAILABLE = 'false';
    const row = db.formatShopCampaignRow({ id: 'p', image_url: '/x.png', is_active: 1 });
    expect(row).toMatchObject({ image_url: null, raw_image_url: '/x.png', is_available: false });
  });

  it('getShopCampaignById sem id devolve null', () => {
    expect(db.getShopCampaignById('')).toBeNull();
  });
});

describe('createShopCampaign', () => {
  it('aplica valores por omissão', () => {
    const p = db.createShopCampaign({});
    expect(p).toMatchObject({
      title: 'Novo Artigo',
      item_name: 'Novo Artigo',
      item_price: 25,
      shipping_fee: 3.5,
      is_active: true,
      allow_pickup: true,
      allow_shipping: true,
      category: 'Vestuário',
      colors_available: ['Preto'],
      is_bundle: false,
    });
    expect(p.size_guide).toEqual(db.DEFAULT_SHOP_SIZE_GUIDE);
    expect(p.features.at(-1)).toMatch(/Envio CTT/);
  });

  it('normaliza imagens, cores, guia de tamanhos, funcionalidades e packs', () => {
    const p = db.createShopCampaign({
      id: 'prod-x',
      title: ' Caneca ',
      image_url: 'assets/caneca.png',
      is_active: false,
      allow_pickup: false,
      allow_shipping: false,
      sizes_available: '["L","S"]',
      colors_available: '["Azul"]',
      color_images: { Azul: 'assets/a.png', Verde: 'https://cdn/v.png', Vazio: '  ', Num: 3 },
      size_guide: '{"U":{}}',
      category: 'Acessórios',
      features: 'Lavável',
      bundle_items: [{ campaign_id: 'camp-sweat-ei-2026' }],
      priority: 4,
    });
    expect(p).toMatchObject({
      title: 'Caneca',
      raw_image_url: '/assets/caneca.png',
      is_active: false,
      allow_shipping: false,
      sizes_available: ['S', 'L'],
      colors_available: ['Azul'],
      color_images: { Azul: '/assets/a.png', Verde: 'https://cdn/v.png' },
      size_guide: { U: {} },
      is_bundle: true,
      display_order: 4,
    });
    const raw = db.db.prepare('SELECT features FROM shop_campaigns WHERE id = ?').get('prod-x');
    expect(raw.features).toBe('Lavável');
  });

  it('chaves como __proto__ nas imagens por cor não alteram o protótipo', () => {
    const p = db.createShopCampaign({ color_images: '{"__proto__":"x.png","Azul":"a.png"}' });
    expect(Object.getPrototypeOf(p.color_images)).toBe(Object.prototype);
    expect(p.color_images.Azul).toBe('/a.png');
    expect({}.polluted).toBeUndefined();
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });

  it('ignora mapas de imagens que não são objetos', () => {
    expect(db.createShopCampaign({ color_images: 5 }).color_images).toEqual({});
    expect(db.createShopCampaign({ color_images: 'null' }).color_images).toEqual({});
  });

  it('aceita guia de tamanhos como objeto, JSON de imagens inválido e is_bundle explícito', () => {
    const p = db.createShopCampaign({
      category: 'Acessórios',
      size_guide: { U: { chest: 1 } },
      color_images: '{x',
      is_bundle: true,
      display_order: 2,
    });
    expect(p.size_guide).toEqual({ U: { chest: 1 } });
    expect(p.color_images).toEqual({});
    expect(p.is_bundle).toBe(true);
    const semGuia = db.createShopCampaign({ category: 'Acessórios' });
    expect(semGuia.size_guide).toBeNull();
  });
});

describe('updateShopCampaign', () => {
  it('falha para produtos inexistentes', () => {
    expect(() => db.updateShopCampaign('nada', {})).toThrow(/não encontrado/);
  });

  it('mantém os valores atuais quando nada é enviado', () => {
    const before = baseCampaign();
    const after = db.updateShopCampaign(before.id, {});
    expect(after).toMatchObject({
      title: before.title,
      sizes_available: before.sizes_available,
      is_bundle: false,
      category: 'Vestuário',
    });
  });

  it('atualiza cada campo com normalização', () => {
    const { id } = baseCampaign();
    const p = db.updateShopCampaign(id, {
      title: 'Novo',
      description: 'D',
      item_name: 'Item',
      item_price: '12',
      shipping_fee: '1',
      image_url: 'assets/n.png',
      deadline_date: '2099-01-01',
      is_active: 0,
      allow_pickup: 0,
      allow_shipping: 0,
      pickup_location: 'Sala',
      sizes_available: '{invalido',
      colors_available: ['Branco'],
      color_images: { Branco: 'b.png' },
      size_guide: null,
      features: ['F1'],
      bundle_items: [],
      category: ' Acessórios ',
      display_order: '3',
    });
    expect(p).toMatchObject({
      title: 'Novo',
      item_price: 12,
      raw_image_url: '/assets/n.png',
      is_active: false,
      allow_pickup: false,
      allow_shipping: false,
      sizes_available: db.CANONICAL_SHOP_SIZES,
      colors_available: ['Branco'],
      color_images: { Branco: '/b.png' },
      size_guide: null,
      features: ['F1'],
      is_bundle: false,
      category: 'Acessórios',
      display_order: 3,
    });
  });

  it('aceita remover a imagem', () => {
    const { id } = baseCampaign();
    expect(db.updateShopCampaign(id, { image_url: null }).raw_image_url).toBe('');
  });

  it('deriva is_bundle e categoria Pack e aceita priority e guia como texto', () => {
    const { id } = baseCampaign();
    const viaItems = db.updateShopCampaign(id, {
      bundle_items: [{ campaign_id: 'x' }],
      size_guide: '{"A":{}}',
      priority: 7,
    });
    expect(viaItems).toMatchObject({
      is_bundle: true,
      category: 'Pack',
      size_guide: { A: {} },
      display_order: 7,
    });
    const explicit = db.updateShopCampaign(id, {
      is_bundle: false,
      bundle_items: '[]',
      category: 'Vestuário',
    });
    expect(explicit.is_bundle).toBe(false);
    db.db.prepare("UPDATE shop_campaigns SET category = '' WHERE id = ?").run(id);
    expect(db.updateShopCampaign(id, {}).category).toBe('Vestuário');
    db.db.prepare('UPDATE shop_campaigns SET display_order = 5 WHERE id = ?').run(id);
    expect(db.updateShopCampaign(id, {}).display_order).toBe(5);
  });
});

describe('caches em memória', () => {
  it('purga encomendas pendentes expiradas', () => {
    const order = db.preparePendingShopOrder(student());
    db.purgeExpiredPendingOrders(Date.now());
    expect(db.getPendingShopOrder(order.id)).toBeTruthy();
    db.purgeExpiredPendingOrders(Date.now() + db.PENDING_ORDER_TTL_MS + 1);
    expect(db.pendingOrdersCache.has(order.id)).toBe(false);
  });

  it('getPendingShopOrder ignora maiúsculas, # e entradas expiradas', () => {
    expect(db.getPendingShopOrder('')).toBeNull();
    db.pendingOrdersCache.set('sw-minusc', { id: 'sw-minusc', createdAtMs: Date.now() });
    expect(db.getPendingShopOrder('#SW-MINUSC').id).toBe('sw-minusc');
    db.pendingOrdersCache.set('SW-OLD', {
      id: 'SW-OLD',
      createdAtMs: Date.now() - db.PENDING_ORDER_TTL_MS - 1,
    });
    expect(db.getPendingShopOrder('SW-OLD')).toBeNull();
  });

  it('limita a cache de pendentes a 500 entradas', () => {
    const first = db.preparePendingShopOrder(student());
    for (let i = 0; i < 501; i++)
      db.pendingOrdersCache.set(`SW-FILL-${i}`, { createdAtMs: Date.now() });
    db.preparePendingShopOrder(student());
    expect(db.pendingOrdersCache.has(first.id)).toBe(false);
  });

  it('eventos de webhook expiram e o registo é limitado', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    expect(db.isWebhookEventProcessed('')).toBe(false);
    db.markWebhookEventProcessed('');
    db.markWebhookEventProcessed('evt_1');
    expect(db.isWebhookEventProcessed('evt_1')).toBe(true);
    vi.setSystemTime(Date.now() + db.WEBHOOK_EVENT_TTL_MS + 1);
    expect(db.isWebhookEventProcessed('evt_1')).toBe(false);

    for (let i = 0; i <= 10_001; i++) db.processedWebhookEvents.set(`e${i}`, Date.now());
    db.markWebhookEventProcessed('evt_new');
    expect(db.processedWebhookEvents.has('e0')).toBe(false);
    expect(db.processedWebhookEvents.has('evt_new')).toBe(true);
  });
});

describe('preparePendingShopOrder', () => {
  it('recusa produtos inativos exceto em modo de teste de admin', () => {
    const { id } = baseCampaign();
    db.updateShopCampaign(id, { is_active: false });
    expect(() => db.preparePendingShopOrder(student({ campaign_id: id }))).toThrow(/indisponível/);
    expect(() => db.preparePendingShopOrder(student({ campaign_id: 'nada' }))).toThrow(
      /indisponível/
    );
    expect(db.preparePendingShopOrder(student({ campaign_id: id }), true).item_price).toBe(0.5);
  });

  it('escolhe tamanho e cor por omissão e respeita maiúsculas nas cores', () => {
    const noSize = db.preparePendingShopOrder(student({ size: '', color: '' }));
    expect(noSize.size).toBe(baseCampaign().sizes_available[0]);
    expect(noSize.color).toBe('Preto');
    expect(db.preparePendingShopOrder(student({ color: 'branco' })).color).toBe('Branco');
    expect(db.preparePendingShopOrder(student({ color: 'Roxo' })).color).toBe('Roxo');

    const unico = db.createShopCampaign({
      title: 'Caneca',
      category: 'Acessórios',
      colors_available: [' '],
    });
    db.db.prepare("UPDATE shop_campaigns SET sizes_available = '[]' WHERE id = ?").run(unico.id);
    const o = db.preparePendingShopOrder(student({ campaign_id: unico.id, size: '', color: '' }));
    expect(o).toMatchObject({ size: 'Único', color: 'Preto', item_name: 'Caneca' });
    expect(
      db.preparePendingShopOrder(student({ campaign_id: unico.id, size: 'grande' })).size
    ).toBe('GRANDE');
  });

  it('valida dados pessoais e de envio', () => {
    expect(() => db.preparePendingShopOrder({ size: 'M' })).toThrow();
    expect(() => db.preparePendingShopOrder(student({ student_email: undefined }))).toThrow();
    expect(() => db.preparePendingShopOrder(student({ phone_number: undefined }))).toThrow();
    expect(() => db.preparePendingShopOrder(student({ delivery_type: 'shipping' }))).toThrow(
      /morada/i
    );
    const { id } = baseCampaign();
    db.updateShopCampaign(id, { allow_shipping: false });
    expect(() => db.preparePendingShopOrder(student({ delivery_type: 'shipping' }))).toThrow(
      /não disponível/
    );
  });

  it('usa o nome do artigo enviado quando existe', () => {
    expect(db.preparePendingShopOrder(student({ item_name: 'Personalizado' })).item_name).toBe(
      'Personalizado'
    );
    db.db.prepare("UPDATE shop_campaigns SET item_name = ''").run();
    expect(db.preparePendingShopOrder(student()).item_name).toBe(
      'Sweat Oficial Engenharia Informática'
    );
  });
});

describe('packs (resolveBundleSelections)', () => {
  it('valida escolhas por artigo e usa a primeira opção disponível', () => {
    const child = db.createShopCampaign({
      id: 'child',
      title: 'T-shirt',
      item_name: '',
      sizes_available: ['S', 'M'],
      colors_available: ['Azul', 'Verde'],
    });
    const pack = db.createShopCampaign({
      title: 'Pack',
      bundle_items: [
        { campaign_id: child.id },
        { campaign_id: 'inexistente' },
        { campaign_id: 'inexistente-2', item_name: 'Autocolante' },
        { campaign_id: 'camp-sweat-ei-2026' },
      ],
    });
    const o = db.preparePendingShopOrder(
      student({
        campaign_id: pack.id,
        bundle_selections: JSON.stringify([
          { item_name: 'T-shirt', size: 'xl', color: 'verde' },
          { campaign_id: 'inexistente', size: 'l', color: 'Rosa' },
          { campaign_id: 'camp-sweat-ei-2026', size: 'L' },
        ]),
      })
    );
    expect(o.bundle_selections).toEqual([
      { campaign_id: 'child', item_name: 'T-shirt', size: 'S', color: 'Verde' },
      { campaign_id: 'inexistente', item_name: 'inexistente', size: 'L', color: 'Rosa' },
      { campaign_id: 'inexistente-2', item_name: 'Autocolante', size: 'M', color: 'Preto' },
      {
        campaign_id: 'camp-sweat-ei-2026',
        item_name: 'Sweat Oficial Engenharia Informática',
        size: 'L',
        color: 'Preto',
      },
    ]);
    expect(o.size).toBe(
      'T-shirt: S | inexistente: L | Autocolante: M | Sweat Oficial Engenharia Informática: L'
    );

    const invalid = db.preparePendingShopOrder(
      student({ campaign_id: pack.id, bundleSelections: '{x' })
    );
    expect(invalid.bundle_selections[0]).toMatchObject({ size: 'S', color: 'Azul' });
    const notArray = db.preparePendingShopOrder(
      student({ campaign_id: pack.id, bundle_selections: { a: 1 } })
    );
    expect(notArray.bundle_selections).toHaveLength(4);
  });
});

describe('registo de pagamentos e estados', () => {
  it('recordPaidShopOrder aceita IDs, objetos completos ou mínimos', () => {
    const pending = db.preparePendingShopOrder(student());
    const byId = db.recordPaidShopOrder(pending.id, 'pi_a');
    expect(byId.payment_status).toBe('paid');
    expect(db.recordPaidShopOrder(pending.id, 'pi_a').id).toBe(pending.id);
    expect(db.recordPaidShopOrder({ id: pending.id }, 'pi_a').id).toBe(pending.id);
    expect(() => db.recordPaidShopOrder('SW-NADA')).toThrow(/não encontrada/);

    const minimal = db.recordPaidShopOrder({
      id: 'SW-MIN',
      student_name: 'A',
      student_email: 'a@b.pt',
      phone_number: '9',
      size: 'M',
      item_price: 1,
      total_amount: 1,
      is_admin_preview: true,
      bundle_selections: '[{"item_name":"X"}]',
    });
    expect(minimal).toMatchObject({
      campaign_id: 'camp-sweat-ei-2026',
      nif: 'Consumidor Final',
      color: 'Preto',
      delivery_type: 'pickup',
      order_status: 'test',
      payment_provider: 'stripe',
      bundle_selections: [{ item_name: 'X' }],
    });
    const withBundle = db.recordPaidShopOrder({
      ...minimal,
      id: 'SW-B',
      bundle_selections: [{ a: 1 }],
      payment_ref: 'pi_b',
    });
    expect(withBundle.bundle_selections).toEqual([{ a: 1 }]);
  });

  it('getShopOrderById normaliza nome do artigo e JSON', () => {
    expect(db.getShopOrderById('')).toBeNull();
    const o = paidOrder({}, 'pi_x');
    db.db
      .prepare("UPDATE shop_orders SET item_name = '', bundle_selections = NULL WHERE id = ?")
      .run(o.id);
    expect(db.getShopOrderById(o.id)).toMatchObject({
      item_name: 'Sweat Oficial Engenharia Informática',
      bundle_selections: undefined,
    });
  });

  it('updateShopOrderPaymentStatus atualiza pendentes em memória e valida estados', () => {
    expect(() => db.updateShopOrderPaymentStatus('x', 'pago')).toThrow(/inválido/);
    expect(() => db.updateShopOrderPaymentStatus('SW-NADA', 'failed')).toThrow(/não encontrada/);
    const p = db.preparePendingShopOrder(student());
    expect(db.updateShopOrderPaymentStatus(p.id, 'failed').payment_status).toBe('failed');
    expect(db.updateShopOrderPaymentStatus(p.id, 'expired', 'ref').payment_ref).toBe('ref');
  });

  it('updateShopOrderStatus e atualizações em lote incluem pendentes em memória', () => {
    expect(() => db.updateShopOrderStatus('x', 'nope')).toThrow(/inválido/);
    expect(() => db.updateMultipleShopOrderStatus(['x'], 'nope')).toThrow(/inválido/);
    const p = db.preparePendingShopOrder(student());
    expect(db.updateShopOrderStatus(p.id, 'in_production')).toBe(true);
    expect(db.getPendingShopOrder(p.id).order_status).toBe('in_production');

    expect(db.updateMultipleShopOrderStatus([], 'shipped')).toBe(0);
    expect(db.updateMultipleShopOrderStatus('x', 'shipped')).toBe(0);
    expect(db.updateMultipleShopOrderStatus([p.id], 'shipped')).toBe(1);
    const saved = paidOrder({}, 'pi_l');
    expect(db.updateMultipleShopOrderStatus([p.id, saved.id], 'delivered')).toBe(2);
  });

  it('appendShopOrderAdminNotes ignora pedidos inválidos', () => {
    expect(db.appendShopOrderAdminNotes('', 'x')).toBeNull();
    expect(db.appendShopOrderAdminNotes('SW-1', '')).toBeNull();
    expect(db.appendShopOrderAdminNotes('SW-NADA', 'nota')).toBeNull();
  });
});

describe('listagens, estatísticas e exportação', () => {
  it('getAllShopOrders aplica filtros de admin e campanha', () => {
    const web = paidOrder({}, 'pi_w');
    const manual = db.createAdminManualOrder(student());
    expect(db.getAllShopOrders({ is_admin_created: true }).map((o) => o.id)).toEqual([manual.id]);
    expect(db.getAllShopOrders({ is_admin_created: '0' }).map((o) => o.id)).toEqual([web.id]);
    expect(db.getAllShopOrders({ is_admin_created: 'all' })).toHaveLength(2);
    expect(db.getAllShopOrders({ campaign_id: 'nada' })).toEqual([]);
    expect(db.getAllShopOrders({ payment_status: 'all' })).toHaveLength(2);
    db.db.prepare("UPDATE shop_orders SET item_name = '' WHERE id = ?").run(web.id);
    expect(db.getAllShopOrders({ search: web.id })[0].item_name).toBe(
      'Sweat Oficial Engenharia Informática'
    );
  });

  it('getShopSummaryStats conta packs, formatos antigos e tamanhos não canónicos', () => {
    const insert = (id, extra) =>
      db.recordPaidShopOrder({
        id,
        student_name: 'A',
        student_email: 'a@b.pt',
        phone_number: '912345678',
        size: 'M',
        item_price: 10,
        total_amount: 10,
        ...extra,
      });
    insert('SW-P1', {
      bundle_selections: [{ item_name: 'T-shirt', size: 'L', color: 'Azul' }, { size: 'S' }],
      item_name: 'Pack',
    });
    insert('SW-P2', { size: 'Caneca: Único | Sweat: XL', color: 'Preto' });
    insert('SW-P3', { size: ': A | : B' });
    insert('SW-P4', { size: '', item_name: '' });
    insert('SW-P5', { size: 'XXXL', delivery_type: 'shipping' });
    db.db.prepare("UPDATE shop_orders SET item_name = '' WHERE id = 'SW-P4'").run();
    db.db.prepare("UPDATE shop_orders SET bundle_selections = '{x' WHERE id = 'SW-P5'").run();

    const stats = db.getShopSummaryStats();
    expect(stats.totalPaidOrders).toBe(5);
    expect(stats.totalItems).toBe(7);
    expect(stats.sizeCounts).toMatchObject({ L: 1, S: 1, XL: 1, ÚNICO: 1, XXXL: 1 });
    expect(stats.shippingCount).toBe(1);
    const tshirt = stats.byProduct.find((p) => p.itemName === 'T-shirt');
    expect(tshirt.colorCounts).toEqual({ Azul: 1 });
    expect(stats.byProduct.find((p) => p.itemName === 'Pack').sizeCounts.S).toBe(1);
  });

  it('getFactoryExportData gera uma linha por artigo de pack', () => {
    db.recordPaidShopOrder({
      id: 'SW-E1',
      student_name: 'A',
      student_email: 'a@b.pt',
      phone_number: '9',
      size: 'Pack',
      color: 'Pack',
      item_name: 'Pack Caloiro',
      item_price: 10,
      total_amount: 10,
      delivery_type: 'shipping',
      shipping_city: 'Faro',
      bundle_selections: [{ item_name: 'Sweat', size: 'M', color: 'Preto' }, {}],
    });
    db.createAdminManualOrder({ ...student(), admin_notes: 'Pago em mão' });
    db.createAdminManualOrder({
      ...student({ delivery_type: 'shipping' }),
      id: 'SW-ENVIO',
      shipping_address: 'Rua 1',
      shipping_postal_code: '8000-100',
      shipping_city: 'Faro',
    });
    db.db.prepare("UPDATE shop_orders SET paid_at = NULL, item_name = '' WHERE id = 'SW-E1'").run();

    const rows = db.getFactoryExportData();
    const pack = rows.filter((r) => r.id === 'SW-E1');
    expect(pack).toHaveLength(2);
    expect(pack[0]).toMatchObject({
      artigo: 'Sweat',
      pack_origem: '',
      morada_completa: ',  Faro',
      entrega: 'Envio CTT',
    });
    expect(pack[1]).toMatchObject({ artigo: 'Artigo', tamanho: 'Pack', cor: 'Pack' });
    expect(pack[0].data_pagamento).toBeTruthy();
    expect(rows.find((r) => r.id === 'SW-ENVIO').morada_completa).toBe('Rua 1, 8000-100 Faro');
    db.db.prepare("UPDATE shop_orders SET shipping_city = NULL WHERE id = 'SW-ENVIO'").run();
    expect(db.getFactoryExportData().find((r) => r.id === 'SW-ENVIO').morada_completa).toBe(
      'Rua 1, 8000-100 '
    );
    const manual = rows.find((r) => r.id !== 'SW-E1' && r.id !== 'SW-ENVIO');
    expect(manual).toMatchObject({
      origem: 'Manual (Admin)',
      notas: 'Pago em mão',
      morada_completa: 'Gabinete NEEI',
    });

    db.recordPaidShopOrder({
      id: 'SW-E2',
      student_name: 'B',
      student_email: 'b@b.pt',
      phone_number: '9',
      size: 'M',
      item_price: 1,
      total_amount: 1,
      item_name: 'Pack X',
      bundle_selections: [{ size: 'L' }],
    });
    expect(db.getFactoryExportData().find((r) => r.id === 'SW-E2')).toMatchObject({
      artigo: 'Pack X',
      pack_origem: 'Pack X',
    });
    db.db.prepare("UPDATE shop_orders SET item_name = '' WHERE id = ?").run(manual.id);
    expect(db.getFactoryExportData().find((r) => r.id === manual.id).artigo).toBe(
      'Sweat Oficial Engenharia Informática'
    );
  });
});

describe('createAdminManualOrder', () => {
  it('valida email e telemóvel', () => {
    expect(() => db.createAdminManualOrder({ student_name: 'Rui' })).toThrow(/Email/);
    expect(() =>
      db.createAdminManualOrder({ student_name: 'Rui', student_email: 'r@ualg.pt' })
    ).toThrow(/telemóvel/);
  });

  it('resolve packs do catálogo e seleções livres', () => {
    const pack = db.createShopCampaign({
      title: 'Pack',
      bundle_items: [{ campaign_id: 'camp-sweat-ei-2026' }],
    });
    const viaCatalog = db.createAdminManualOrder({
      ...student(),
      campaign_id: pack.id,
      bundle_selections: [{ campaign_id: 'camp-sweat-ei-2026', size: 'XL' }],
    });
    expect(viaCatalog.size).toBe('Sweat Oficial Engenharia Informática: XL');

    const free = db.createAdminManualOrder({
      ...student({ campaign_id: 'camp-sweat-ei-2026' }),
      bundle_selections: [{ item_name: 'Caneca', size: 'Único', color: 'Branco' }, {}],
    });
    expect(free).toMatchObject({
      size: 'Caneca: Único | Artigo: M',
      color: 'Caneca: Branco | Artigo: Preto',
    });

    const keep = db.createAdminManualOrder({
      ...student({ size: 'L', color: 'Azul', campaign_id: 'camp-sweat-ei-2026' }),
      bundle_selections: [{ item_name: 'A' }],
    });
    expect(keep).toMatchObject({ size: 'L', color: 'Azul' });
    const packLabels = db.createAdminManualOrder({
      ...student({ size: 'pack', color: 'PACK', campaign_id: 'camp-sweat-ei-2026' }),
      bundle_selections: [{ item_name: 'A' }],
    });
    expect(packLabels.size).toBe('A: M');
    const withBundleSelections = db.createAdminManualOrder({
      ...student(),
      campaign_id: pack.id,
      bundleSelections: '{x',
    });
    expect(withBundleSelections.bundle_selections).toHaveLength(1);
  });

  it('aceita preços, estados e referências explícitos', () => {
    const o = db.createAdminManualOrder({
      ...student({ size: '', color: '', delivery_type: 'shipping' }),
      shipping_address: 'Rua',
      shipping_postal_code: '8000',
      shipping_city: 'Faro',
      item_price: 20,
      shipping_fee: 2,
      payment_fee: 1,
      total_amount: 23,
      payment_status: 'pending',
      order_status: 'in_production',
      admin_notes: '  nota  ',
      payment_provider: 'stripe',
      nif: '123',
    });
    expect(o).toMatchObject({
      size: 'M',
      color: 'Preto',
      item_price: 20,
      shipping_fee: 2,
      payment_fee: 1,
      total_amount: 23,
      payment_status: 'pending',
      order_status: 'in_production',
      admin_notes: 'nota',
      nif: '123',
      payment_ref: `admin-manual-stripe-${o.id}`,
      shipping_city: 'Faro',
    });
    expect(o.paid_at).toBeNull();

    const pendente = db.createAdminManualOrder({
      ...student(),
      id: 'SW-ADM-FIXO',
      payment_status: 'pending',
    });
    expect(pendente).toMatchObject({ id: 'SW-ADM-FIXO', order_status: 'pending_payment' });

    const pago = db.createAdminManualOrder({
      ...student({ delivery_type: 'shipping' }),
      paid_at: '2026-01-01',
      payment_ref: 'ref-unica',
    });
    expect(pago).toMatchObject({
      paid_at: '2026-01-01',
      payment_ref: 'ref-unica',
      shipping_fee: 3.5,
      shipping_address: null,
    });
    expect(() => db.createAdminManualOrder({ ...student(), payment_ref: 'ref-unica' })).toThrow(
      /já se encontra associada/
    );
  });

  it('funciona sem campanha associada', () => {
    db.db.exec('PRAGMA foreign_keys = OFF; DELETE FROM shop_campaigns;');
    const o = db.createAdminManualOrder({
      ...student({ delivery_type: 'shipping' }),
      campaign_id: 'antiga',
    });
    expect(o).toMatchObject({
      campaign_id: 'antiga',
      item_price: 25,
      shipping_fee: 3.5,
      item_name: 'Sweat Oficial Engenharia Informática',
    });
    const semId = db.createAdminManualOrder(student());
    expect(semId.campaign_id).toBe('camp-sweat-ei-2026');
  });
});

describe('margens de lucro', () => {
  it('sincroniza com o catálogo quando vazio e regista erros', () => {
    const margins = db.getShopProfitMargins();
    expect(margins[0]).toMatchObject({ id: 'camp-sweat-ei-2026', profit: 0 });
    db.db.exec(
      'PRAGMA foreign_keys = OFF; DELETE FROM shop_campaigns; DELETE FROM shop_profit_margins;'
    );
    expect(db.getShopProfitMargins()).toEqual([]);
    db.db.exec('DROP TABLE shop_profit_margins');
    expect(db.getShopProfitMargins()).toEqual([]);
    expect(db.syncProfitMarginsWithCampaigns()).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('margens'),
      expect.any(Error)
    );
  });

  it('regista erros ao sincronizar margens', () => {
    db.db.exec('DROP TABLE shop_profit_margins');
    expect(db.syncProfitMarginsWithCampaigns()).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('sincronizar'),
      expect.any(Error)
    );
  });

  it('usa o título quando o produto não tem nome de artigo e preço inválido como 0', () => {
    db.db.exec('DELETE FROM shop_profit_margins');
    db.db.prepare("UPDATE shop_campaigns SET item_name = '', item_price = 'x'").run();
    expect(db.syncProfitMarginsWithCampaigns()[0]).toMatchObject({
      product_name: baseCampaign().title,
      sale_price: 0,
    });
  });

  it('guarda margens com lucro único, intervalo ou valores em falta', () => {
    expect(() => db.saveShopProfitMargins('x')).toThrow(/array/);
    const saved = db.saveShopProfitMargins([
      {
        id: 'a',
        product_name: 'A',
        sale_price: 10,
        profit: 4,
        display_order: 9,
        created_at: '2026-01-01',
      },
      { product_name: 'B', profit_min: 1 },
      { id: 'c', profit_min: 1, profit_max: 3 },
      {},
    ]);
    expect(saved.map((m) => m.id)).toEqual(['custom-2', 'c', 'custom-4', 'a']);
    expect(saved.find((m) => m.id === 'a')).toMatchObject({
      profit_min: 4,
      profit_max: 4,
      profit: 4,
      created_at: '2026-01-01',
    });
    expect(saved.find((m) => m.id === 'custom-2')).toMatchObject({ profit_min: 1, profit_max: 1 });
    expect(saved.find((m) => m.id === 'c')).toMatchObject({ profit: 2, product_name: 'Artigo' });
    expect(() => db.saveShopProfitMargins([null])).toThrow();
    expect(db.resetShopProfitMargins()[0].id).toBe('camp-sweat-ei-2026');
  });

  it('matchOrderToProfitMargin tenta ID, nome, palavras, preço e por fim o primeiro', () => {
    const margins = [
      { id: 'm1', product_name: 'Sweat Oficial', sale_price: 25 },
      { id: 'm2', product_name: 'Caneca Térmica NEEI', sale_price: 8 },
      { id: 'm3', product_name: 'Autocolante', sale_price: 1 },
    ];
    expect(db.matchOrderToProfitMargin({}, [])).toBeNull();
    expect(db.matchOrderToProfitMargin({ campaign_id: 'M2' }, margins).id).toBe('m2');
    expect(db.matchOrderToProfitMargin({ item_name: 'm3' }, margins).id).toBe('m3');
    expect(db.matchOrderToProfitMargin({ item_name: 'autocolante' }, margins).id).toBe('m3');
    expect(db.matchOrderToProfitMargin({ item_name: 'Sweat Oficial 2026' }, margins).id).toBe('m1');
    expect(db.matchOrderToProfitMargin({ item_name: 'Garrafa Térmica NEEI' }, margins).id).toBe(
      'm2'
    );
    expect(db.matchOrderToProfitMargin({ item_name: 'zz', item_price: 1.02 }, margins).id).toBe(
      'm3'
    );
    expect(db.matchOrderToProfitMargin({ item_name: 'zz', item_price: 99 }, margins).id).toBe('m1');
    expect(db.matchOrderToProfitMargin({ item_name: 'zz' }, margins).id).toBe('m1');
  });

  it('calculateShopProfitSummary ignora testes e trata margens vazias', () => {
    expect(db.calculateShopProfitSummary('x', [])).toMatchObject({
      totalOrdersCount: 0,
      items: [],
    });
    expect(db.calculateShopProfitSummary([{ order_status: 'confirmed' }], [])).toMatchObject({
      unmatchedUnits: 1,
    });
    const summary = db.calculateShopProfitSummary(
      [
        { item_name: 'A', order_status: 'confirmed' },
        { item_name: 'A', order_status: 'test' },
      ],
      [
        { id: 'a', product_name: 'A', sale_price: 10, profit_min: 2, profit_max: 4 },
        { id: 'z', product_name: 'Zeta' },
      ]
    );
    expect(summary.items[0]).toMatchObject({ units_sold: 1, margin_avg_pct: 30 });
    expect(summary.items[1]).toMatchObject({ units_sold: 0, margin_min_pct: 0, sale_price: 0 });
  });
});
