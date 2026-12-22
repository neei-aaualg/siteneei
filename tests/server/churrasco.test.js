// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let server;
let base;
let churrascoApi;
let db;
let auth;
let tmpDir;
let adminToken;
const BAR_PASSWORD = 'senha-bar-teste';

async function postJson(pathname, data, headers = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(data),
  });
  const body = await res.json();
  return { status: res.status, body };
}

async function getJson(pathname, headers = {}) {
  const res = await fetch(`${base}${pathname}`, {
    headers,
  });
  const body = await res.json();
  return { status: res.status, body };
}

describe('Churrasco NEEI - Backend & API', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neei-churr-test-'));
    process.env.DATABASE_PATH = path.join(tmpDir, 'churrasco.db');
    process.env.ADMIN_PASSWORD = 'senha-secreta-teste';
    delete process.env.SHOW_CHURRASCO;
    delete process.env.VITE_SHOW_CHURRASCO;

    churrascoApi = await import('../../server/churrascoApi.js');
    db = await import('../../server/db.js');
    auth = await import('../../server/auth.js');

    db.setChurrascoAdminPassword(BAR_PASSWORD);
    const authRes = auth.authenticateAdmin('senha-secreta-teste');
    adminToken = authRes.token;

    server = createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      churrascoApi
        .handleChurrascoApi(req, res, decodeURIComponent(url.pathname), url.searchParams)
        .then((handled) => {
          if (handled === false) {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Not found' }));
          }
        })
        .catch((err) => {
          if (!res.headersSent) {
            res.writeHead(err.statusCode || 500, {
              'Content-Type': 'application/json; charset=utf-8',
            });
            res.end(JSON.stringify({ error: err.message || 'Erro interno' }));
          }
        });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    try {
      if (db && db.db && typeof db.db.close === 'function') {
        db.db.close();
      }
    } catch {
      // Ignora erro de fecho
    }
    try {
      if (tmpDir && fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } catch {
      // Ignora erro de lock no Windows
    }
  });

  describe('Base de Dados & Lógica de Negócio (db.js)', () => {
    it('valida campos obrigatórios ao criar encomenda de churrasco', () => {
      // Nome inválido
      expect(() => {
        db.preparePendingChurrascoOrder({
          student_name: 'Di',
          student_email: 'diogo@ualg.pt',
          phone_number: '912345678',
        });
      }).toThrow(/Nome do aluno é obrigatório/);

      // Email inválido
      expect(() => {
        db.preparePendingChurrascoOrder({
          student_name: 'Diogo Rodrigues',
          student_email: 'email-invalido',
          phone_number: '912345678',
        });
      }).toThrow(/Email de contacto válido/);

      // Telemóvel inválido (não começa por 9)
      expect(() => {
        db.preparePendingChurrascoOrder({
          student_name: 'Diogo Rodrigues',
          student_email: 'diogo@ualg.pt',
          phone_number: '289123456',
        });
      }).toThrow(/Número de telemóvel inválido/);
    });

    it('calcula o preço correto com 4,50€ por passe e gera código de bilhete único', () => {
      const order1 = db.preparePendingChurrascoOrder({
        student_name: 'Diogo Rodrigues',
        student_email: 'diogo@ualg.pt',
        phone_number: '912345678',
        drink_preference: 'Cerveja',
        quantity: 1,
      });

      expect(order1).toBeDefined();
      expect(order1.unit_price).toBe(4.5);
      expect(order1.total_amount).toBe(4.5);
      expect(order1.quantity).toBe(1);
      expect(order1.ticket_code).toMatch(/^CH-[A-Z0-9]{4}$/);
      expect(order1.payment_status).toBe('pending');
      expect(order1.check_in).toBe(0);

      // 2 passes = 9,00€
      const order2 = db.preparePendingChurrascoOrder({
        student_name: 'Ana Pereira',
        student_email: 'ana@ualg.pt',
        phone_number: '961234567',
        drink_preference: 'Refrigerante',
        quantity: 2,
      });
      expect(order2.total_amount).toBe(9.0);
      expect(order2.quantity).toBe(2);
      expect(order2.ticket_code).not.toBe(order1.ticket_code);
    });

    it('confirma pagamento e regista data e referência', () => {
      const order = db.preparePendingChurrascoOrder({
        student_name: 'Carlos Silva',
        student_email: 'carlos@ualg.pt',
        phone_number: '931234567',
        quantity: 1,
      });

      const confirmed = db.confirmChurrascoOrderPayment(order.id, 'pi_stripe_12345');
      expect(confirmed.payment_status).toBe('paid');
      expect(confirmed.payment_ref).toBe('pi_stripe_12345');
      expect(confirmed.paid_at).toBeDefined();
    });

    it('permite alternar estado de check-in (levantamento no bar)', () => {
      const order = db.preparePendingChurrascoOrder({
        student_name: 'Beatriz Costa',
        student_email: 'beatriz@ualg.pt',
        phone_number: '921234567',
      });
      db.confirmChurrascoOrderPayment(order.id, 'ref_test');

      const checkedIn = db.toggleChurrascoCheckIn(order.id, true);
      expect(checkedIn.check_in).toBe(1);
      expect(checkedIn.check_in_at).toBeDefined();

      const unchecked = db.toggleChurrascoCheckIn(order.id, false);
      expect(unchecked.check_in).toBe(0);
      expect(unchecked.check_in_at).toBeNull();
    });

    it('permite criar vendas manuais pela equipa de administração', () => {
      const manual = db.createAdminManualChurrascoOrder({
        student_name: 'Aluno Presencial',
        student_email: 'presencial@neei.pt',
        phone_number: '911111111',
        drink_preference: 'Cerveja',
        quantity: 1,
        notes: 'Pago com nota de 5€',
      });

      expect(manual.is_admin_created).toBe(1);
      expect(manual.payment_status).toBe('paid');
      expect(manual.payment_provider).toBe('manual');
      expect(manual.admin_notes).toBe('Pago com nota de 5€');
    });

    it('controla a visibilidade pública da aba de churrasco', () => {
      expect(db.isChurrascoVisible()).toBe(true);

      db.setChurrascoVisibility(false);
      expect(db.isChurrascoVisible()).toBe(false);

      db.setChurrascoVisibility(true);
      expect(db.isChurrascoVisible()).toBe(true);
    });
  });

  describe('Endpoints REST (churrascoApi.js)', () => {
    it('GET /api/churrasco/status devolve estado e preço de 4.50€', async () => {
      const { status, body } = await getJson('/api/churrasco/status');
      expect(status).toBe(200);
      expect(body.visible).toBe(true);
      expect(body.unitPrice).toBe(4.5);
      expect(body.includes.food).toContain('Bifana');
    });

    it('POST /api/churrasco/checkout cria pedido e confirma em sandbox', async () => {
      const { status, body } = await postJson('/api/churrasco/checkout', {
        student_name: 'Mariana Duarte',
        student_email: 'mariana@ualg.pt',
        phone_number: '919876543',
        drink_preference: 'Cerveja',
        quantity: 1,
      });

      expect(status).toBe(201);
      expect(body.success).toBe(true);
      expect(body.orderId).toBeDefined();
      expect(body.ticketCode).toMatch(/^CH-/);
      expect(body.checkoutUrl).toContain('success=1');
    });

    it('GET /api/churrasco/order/:id devolve o bilhete consultado', async () => {
      const order = db.preparePendingChurrascoOrder({
        student_name: 'Tiago Ramos',
        student_email: 'tiago@ualg.pt',
        phone_number: '965432198',
        quantity: 1,
      });

      const { status, body } = await getJson(`/api/churrasco/order/${order.id}`);
      expect(status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.order.studentName).toBe('Tiago Ramos');
      expect(body.order.ticketCode).toBe(order.ticket_code);
    });

    it('bloqueia checkout quando o churrasco estiver desativado', async () => {
      db.setChurrascoVisibility(false);

      const { status, body } = await postJson('/api/churrasco/checkout', {
        student_name: 'Rui Fernandes',
        student_email: 'rui@ualg.pt',
        phone_number: '912345678',
        quantity: 1,
      });

      expect(status).toBe(400);
      expect(body.error).toContain('encerradas');
    });

    it('protege rotas de administração contra acesso não autenticado', async () => {
      const getAdminRes = await getJson('/api/admin/churrasco');
      expect(getAdminRes.status).toBe(401);

      const toggleRes = await postJson('/api/admin/churrasco/toggle-visibility', {
        visible: false,
      });
      expect(toggleRes.status).toBe(401);

      const checkInRes = await postJson('/api/admin/churrasco/check-in', {
        orderId: '1',
        status: true,
      });
      expect(checkInRes.status).toBe(401);
    });

    it('permite ao admin consultar estatísticas e alterar visibilidade da aba', async () => {
      const authHeader = { Authorization: `Bearer ${adminToken}` };

      // Consulta dados
      const { status: listStatus, body: listBody } = await getJson(
        '/api/admin/churrasco',
        authHeader
      );
      expect(listStatus).toBe(200);
      expect(listBody.success).toBe(true);
      expect(listBody.stats).toBeDefined();

      // Altera visibilidade para false
      const { status: toggleStatus, body: toggleBody } = await postJson(
        '/api/admin/churrasco/toggle-visibility',
        { visible: false },
        authHeader
      );
      expect(toggleStatus).toBe(200);
      expect(toggleBody.visible).toBe(false);
      expect(db.isChurrascoVisible()).toBe(false);

      // Reativa visibilidade
      const { body: reactivateBody } = await postJson(
        '/api/admin/churrasco/toggle-visibility',
        { visible: true },
        authHeader
      );
      expect(reactivateBody.visible).toBe(true);
      expect(db.isChurrascoVisible()).toBe(true);
    });

    it('permite ao admin registar venda manual e alternar check-in', async () => {
      const authHeader = { Authorization: `Bearer ${adminToken}` };

      const { status: manualStatus, body: manualBody } = await postJson(
        '/api/admin/churrasco/manual-order',
        {
          student_name: 'Estudante Balcão',
          student_email: 'balcao@neei.pt',
          phone_number: '910000000',
          quantity: 2,
          drink_preference: 'Cerveja',
          notes: 'Pagou 9€ ao staff',
        },
        authHeader
      );

      expect(manualStatus).toBe(201);
      expect(manualBody.order.quantity).toBe(2);
      expect(manualBody.order.total_amount).toBe(9.0);

      // Check-in
      const { status: checkStatus, body: checkBody } = await postJson(
        '/api/admin/churrasco/check-in',
        { orderId: manualBody.order.id, status: true },
        authHeader
      );
      expect(checkStatus).toBe(200);
      expect(checkBody.order.check_in).toBe(1);
    });

    describe('Posto do Balcão & Leitor QR (/api/churrasco-admin & /api/churrasco-qr)', () => {
      it('rejeita login com password incorreta e aceita password correta com username', async () => {
        // Tentativa inválida
        const { status: failStatus } = await postJson('/api/churrasco-admin/login', {
          password: 'senha_errada_123',
          username: 'Diogo',
        });
        expect(failStatus).toBe(401);

        // Tentativa válida com a password configurada do bar e username
        const { status: okStatus, body: okBody } = await postJson('/api/churrasco-admin/login', {
          password: BAR_PASSWORD,
          username: 'Diogo',
        });
        expect(okStatus).toBe(200);
        expect(okBody.success).toBe(true);
        expect(okBody.token).toBeDefined();
        expect(okBody.username).toBe('Diogo');

        // Tentativa válida com a master ADMIN_PASSWORD
        const { status: masterStatus } = await postJson('/api/churrasco-admin/login', {
          password: 'senha-secreta-teste',
          username: 'Admin Master',
        });
        expect(masterStatus).toBe(200);
      });

      it('permite verificar bilhete válido por código QR ou ID', async () => {
        const order = db.preparePendingChurrascoOrder({
          student_name: 'Inês Faria',
          student_email: 'ines@ualg.pt',
          phone_number: '915555555',
          quantity: 2,
        });
        db.confirmChurrascoOrderPayment(order.id, 'pi_stripe_qr');

        // Login no balcão
        const { body: loginBody } = await postJson('/api/churrasco-admin/login', {
          password: BAR_PASSWORD,
          username: 'Mariana',
        });
        const barHeader = { Authorization: `Bearer ${loginBody.token}` };

        // Teste de consulta via /api/churrasco-admin/verify-code
        const { status: adminCheckStatus, body: adminCheckBody } = await getJson(
          `/api/churrasco-admin/verify-code?code=${order.ticket_code}`,
          barHeader
        );
        expect(adminCheckStatus).toBe(200);
        expect(adminCheckBody.success).toBe(true);
        expect(adminCheckBody.order.studentName).toBe('Inês Faria');
        expect(adminCheckBody.order.bifanasTotal).toBe(2);
        expect(adminCheckBody.order.bifanasServed).toBe(0);
        expect(adminCheckBody.order.drinksTotal).toBe(4);
        expect(adminCheckBody.order.drinksServed).toBe(0);

        // Teste de consulta via alias /api/churrasco-qr
        const { status: qrStatus, body: qrBody } = await getJson(
          `/api/churrasco-qr?code=${order.ticket_code}`,
          barHeader
        );
        expect(qrStatus).toBe(200);
        expect(qrBody.order.ticketCode).toBe(order.ticket_code);
      });

      it('permite descontar bifana e bebida servida no balcão e regista logs com username de staff', async () => {
        const order = db.preparePendingChurrascoOrder({
          student_name: 'Gonçalo Neves',
          student_email: 'goncalo@ualg.pt',
          phone_number: '916666666',
          quantity: 1, // 1 bifana, 2 bebidas
        });
        db.confirmChurrascoOrderPayment(order.id, 'pi_stripe_serve');

        const { body: loginBody } = await postJson('/api/churrasco-admin/login', {
          password: BAR_PASSWORD,
          username: 'Voluntário Pedro',
        });
        const barHeader = { Authorization: `Bearer ${loginBody.token}` };

        // 1. Serve 1 bifana com staffName
        const { status: bifanaStatus, body: bifanaBody } = await postJson(
          '/api/churrasco-admin/serve',
          { orderId: order.id, itemType: 'bifana', delta: 1, staffName: 'Voluntário Pedro' },
          barHeader
        );
        expect(bifanaStatus).toBe(200);
        expect(bifanaBody.order.bifanas_served).toBe(1);

        // Tentativa de servir a 2ª bifana quando o passe só dá direito a 1
        const { status: exceedBifanaStatus, body: exceedBifanaBody } = await postJson(
          '/api/churrasco-admin/serve',
          { orderId: order.id, itemType: 'bifana', delta: 1, staffName: 'Voluntário Pedro' },
          barHeader
        );
        expect(exceedBifanaStatus).toBe(400);
        expect(exceedBifanaBody.error).toMatch(/bifanas/i);

        // 2. Serve 2 bebidas
        await postJson(
          '/api/churrasco-admin/serve',
          { orderId: order.id, itemType: 'drink', delta: 1, staffName: 'Voluntário Pedro' },
          barHeader
        );
        const { body: drink2Body } = await postJson(
          '/api/churrasco-admin/serve',
          { orderId: order.id, itemType: 'drink', delta: 1, staffName: 'Voluntário Pedro' },
          barHeader
        );
        expect(drink2Body.order.drinks_served).toBe(2);

        // Tentativa de servir a 3ª bebida quando o passe só tem 2
        const { status: exceedDrinkStatus } = await postJson(
          '/api/churrasco-admin/serve',
          { orderId: order.id, itemType: 'drink', delta: 1, staffName: 'Voluntário Pedro' },
          barHeader
        );
        expect(exceedDrinkStatus).toBe(400);

        // 3. Desfazer bebida (-1)
        const { body: undoDrinkBody } = await postJson(
          '/api/churrasco-admin/serve',
          { orderId: order.id, itemType: 'drink', delta: -1, staffName: 'Voluntário Pedro' },
          barHeader
        );
        expect(undoDrinkBody.order.drinks_served).toBe(1);

        // 4. Verificar logs gravados na base de dados e devolvidos na API de admin
        const logs = db.getChurrascoLogs();
        expect(logs.length).toBeGreaterThanOrEqual(4);
        expect(logs[0].staff_name).toBe('Voluntário Pedro');
        expect(logs[0].order_id).toBe(order.id);

        const adminHeader = { Authorization: `Bearer ${adminToken}` };
        const { status: adminStatus, body: adminBody } = await getJson(
          '/api/admin/churrasco',
          adminHeader
        );
        expect(adminStatus).toBe(200);
        expect(adminBody.logs).toBeDefined();
        expect(Array.isArray(adminBody.logs)).toBe(true);
        expect(adminBody.logs.some((l) => l.staff_name === 'Voluntário Pedro')).toBe(true);
      });

      it('permite alterar a password do balcão a partir do painel de administração', async () => {
        const authHeader = { Authorization: `Bearer ${adminToken}` };

        const { status, body } = await postJson(
          '/api/admin/churrasco/password',
          { password: 'nova-super-senha-bar' },
          authHeader
        );
        expect(status).toBe(200);
        expect(body.success).toBe(true);
        expect(body.barPassword).toBe('nova-super-senha-bar');

        // Senha antiga deixa de funcionar
        const { status: oldLoginStatus } = await postJson('/api/churrasco-admin/login', {
          password: BAR_PASSWORD,
        });
        expect(oldLoginStatus).toBe(401);

        // Nova senha passa a funcionar
        const { status: newLoginStatus } = await postJson('/api/churrasco-admin/login', {
          password: 'nova-super-senha-bar',
        });
        expect(newLoginStatus).toBe(200);
      });

      it('envia email com bilhete e anexa o código QR correspondente', async () => {
        const order = db.preparePendingChurrascoOrder({
          student_name: 'Ana Rodrigues',
          student_email: 'ana.rodrigues@ualg.pt',
          phone_number: '917777777',
          quantity: 1,
        });
        const confirmed = db.confirmChurrascoOrderPayment(order.id, 'pi_test_email_qr');

        const result = await churrascoApi.sendChurrascoTicketEmail(confirmed);
        expect(result.success).toBe(true);
        expect(result.qrGenerated).toBe(true);

        // Verifica que ficou marcado na BD
        const updated = db.getChurrascoOrderById(order.id);
        expect(updated.email_sent).toBe(true);
        expect(updated.email_sent_at).toBeTruthy();
      });

      it('apenas envia email uma única vez prevenindo duplicados em chamadas simultâneas (idempotência)', async () => {
        const order = db.preparePendingChurrascoOrder({
          student_name: 'João Duplicado',
          student_email: 'joao.duplicado@ualg.pt',
          phone_number: '918888888',
          quantity: 2,
        });
        const confirmed = db.confirmChurrascoOrderPayment(order.id, 'pi_test_email_dedup');

        // Duas chamadas quase em simultâneo (ex.: StrictMode / webhook simultâneo)
        const [res1, res2] = await Promise.all([
          churrascoApi.sendChurrascoTicketEmail(confirmed),
          churrascoApi.sendChurrascoTicketEmail(confirmed),
        ]);

        expect(res1.success).toBe(true);
        expect(res2.success).toBe(true);

        // Um dos resultados foi o envio real e o outro foi ignorado (skipped)
        const skippedCount = [res1.skipped, res2.skipped].filter(Boolean).length;
        expect(skippedCount).toBe(1);

        // Terceira tentativa após envio terminado também é ignorada
        const res3 = await churrascoApi.sendChurrascoTicketEmail(confirmed);
        expect(res3.success).toBe(true);
        expect(res3.skipped).toBe(true);
        expect(res3.reason).toBe('already_sent');
      });

      it('permite reenvio de email através do endpoint de administração', async () => {
        const order = db.preparePendingChurrascoOrder({
          student_name: 'Maria Reenvio',
          student_email: 'maria.reenvio@ualg.pt',
          phone_number: '919999999',
          quantity: 1,
        });
        db.confirmChurrascoOrderPayment(order.id, 'pi_test_email_resend');
        db.markChurrascoOrderEmailSent(order.id);

        const { status, body } = await postJson(
          `/api/admin/churrasco/order/${order.id}/resend-email`,
          {},
          { Authorization: `Bearer ${adminToken}` }
        );

        expect(status).toBe(200);
        expect(body.success).toBe(true);
      });

      it('nunca inclui compras pendentes/não finalizadas na listagem do menu de administração', async () => {
        // 1. Inicia compra que não foi concluída/paga
        const pending = db.preparePendingChurrascoOrder({
          student_name: 'Aluno Desistente',
          student_email: 'desistente@ualg.pt',
          phone_number: '912222222',
          quantity: 2,
        });

        // 2. Não deve aparecer na listagem de ordens do db por omissão
        const dbOrders = db.getAllChurrascoOrders();
        expect(dbOrders.find((o) => o.id === pending.id)).toBeUndefined();

        // 3. Não deve aparecer na resposta do endpoint de administração /api/admin/churrasco
        const { status, body } = await getJson('/api/admin/churrasco', {
          Authorization: `Bearer ${adminToken}`,
        });
        expect(status).toBe(200);
        expect(body.orders.find((o) => o.id === pending.id)).toBeUndefined();

        // 4. Se o pagamento for posteriormente confirmado, passa a constar
        db.confirmChurrascoOrderPayment(pending.id, 'pi_stripe_confirmed_later');
        const updatedDbOrders = db.getAllChurrascoOrders();
        expect(updatedDbOrders.find((o) => o.id === pending.id)).toBeDefined();
      });

      it('rejeita validação de QR code e consumo no balcão se a compra não tiver sido paga', async () => {
        const unpaid = db.preparePendingChurrascoOrder({
          student_name: 'Não Pagou',
          student_email: 'naopagou@ualg.pt',
          phone_number: '913333333',
          quantity: 1,
        });

        const { body: loginBody } = await postJson('/api/churrasco-admin/login', {
          password: BAR_PASSWORD,
          username: 'Voluntário Bar',
        });
        const barHeader = { Authorization: `Bearer ${loginBody.token}` };

        // 1. Leitor QR rejeita bilhete não pago com 400
        const { status: qrStatus, body: qrBody } = await getJson(
          `/api/churrasco-qr?code=${unpaid.ticket_code}`,
          barHeader
        );
        expect(qrStatus).toBe(400);
        expect(qrBody.valid).toBe(false);
        expect(qrBody.error).toMatch(/não foi concluída\/paga/i);

        // 2. Tentativa de servir bifana num bilhete não pago falha
        const { status: serveStatus, body: serveBody } = await postJson(
          '/api/churrasco-admin/serve',
          { orderId: unpaid.id, itemType: 'bifana' },
          barHeader
        );
        expect(serveStatus).toBe(400);
        expect(serveBody.error).toMatch(/não foi concluída\/paga/i);

        // 3. Tentativa de check-in num bilhete não pago falha
        expect(() => db.toggleChurrascoCheckIn(unpaid.id, true)).toThrow(/não pago/i);
      });
    });
  });
});
