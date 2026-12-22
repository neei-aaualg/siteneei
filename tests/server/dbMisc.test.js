import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

let db;
let tmpDir;

const activity = (extra = {}) => ({
  title: 'Workshop',
  description: 'Descrição',
  category: 'Workshop',
  date: '2099-12-01',
  time: '10:00',
  location: 'Gambelas',
  ...extra,
});

const churrascoOrder = (extra = {}) =>
  db.preparePendingChurrascoOrder({
    student_name: 'Joana Teste',
    student_email: 'joana@ualg.pt',
    phone_number: '912345678',
    ...extra,
  });

beforeEach(async () => {
  vi.resetModules();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neei-db-misc-'));
  process.env.DATABASE_PATH = path.join(tmpDir, 'misc.db');
  process.env.ADMIN_PASSWORD = 'master-pass';
  delete process.env.SHOW_CHURRASCO;
  delete process.env.VITE_SHOW_CHURRASCO;
  db = await import('../../server/db.js');
});

afterEach(() => {
  db?.db?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('datas e estado das atividades', () => {
  it('aceitam datas de referência como texto', () => {
    expect(db.hasReachedDate('2026-10-01', '2026-10-02T00:00:00')).toBe(true);
    expect(db.isDateInCurrentWeek('15-10-2026', '2026-10-14T12:00:00')).toBe(true);
    expect(db.hasPassedOneDayAfterExecution('data inválida')).toBe(false);
  });

  it('shouldActivityBeOngoing cobre todas as regras', () => {
    const ref = new Date('2026-10-10T12:00:00');
    expect(db.shouldActivityBeOngoing(null, ref)).toBe(false);
    expect(db.shouldActivityBeOngoing({ date: '2026-10-01' }, ref)).toBe(false);
    expect(
      db.shouldActivityBeOngoing({ date: '2026-12-01', registration_opens_at: '2026-10-01' }, ref)
    ).toBe(true);
    expect(
      db.shouldActivityBeOngoing({ date: '2026-12-01', registration_opens_at: '2026-11-01' }, ref)
    ).toBe(false);
    expect(db.shouldActivityBeOngoing({ date: '2026-10-11' }, ref)).toBe(true);
    // Hoje, mas numa semana diferente da referência (domingo -> segunda)
    expect(
      db.shouldActivityBeOngoing({ date: '2026-10-11' }, new Date('2026-10-11T23:00:00'))
    ).toBe(true);
    expect(db.shouldActivityBeOngoing({ date: 'sem data' }, ref)).toBe(false);
  });

  it('syncActivitiesWeeklyStatus promove e conclui atividades e regista erros', () => {
    db.db.exec('DELETE FROM activities');
    db.saveActivity(activity({ id: 'futura', date: '2026-10-20', status: 'upcoming' }));
    db.db.prepare("UPDATE activities SET status = 'upcoming' WHERE id = 'futura'").run();
    expect(db.syncActivitiesWeeklyStatus(new Date('2026-10-19T10:00:00'))).toBe(1);
    expect(db.syncActivitiesWeeklyStatus(new Date('2026-10-30T10:00:00'))).toBe(1);
    db.db.exec('DROP TABLE registrations; DROP TABLE activities');
    expect(db.syncActivitiesWeeklyStatus()).toBe(0);
    expect(console.error).toHaveBeenCalledWith(
      'Error syncing activities status:',
      expect.any(Error)
    );
  });

  it('a regra de domingo para a semana seguinte não marca como a decorrer', () => {
    // Evento na segunda seguinte, referência no domingo anterior: semana diferente e ainda não chegou
    expect(
      db.shouldActivityBeOngoing({ date: '2026-10-12' }, new Date('2026-10-11T10:00:00'))
    ).toBe(false);
  });
});

describe('inscrições em atividades', () => {
  it('valida o pedido e o estado da atividade', () => {
    expect(() => db.registerStudent('', 'Ana', 'a1234')).toThrow(/obrigatório/);
    expect(() => db.registerStudent('x')).toThrow(/nome completo/);

    db.saveActivity(activity({ id: 'passada', date: '2020-01-01', status: 'ongoing' }));
    db.db.prepare("UPDATE activities SET status = 'ongoing' WHERE id = 'passada'").run();
    expect(() => db.registerStudent('passada', 'Ana Silva', 'a12345')).toThrow(/concluída/);
    expect(db.db.prepare("SELECT status FROM activities WHERE id = 'passada'").get().status).toBe(
      'completed'
    );

    db.saveActivity(activity({ id: 'concluida', status: 'completed' }));
    expect(() => db.registerStudent('concluida', 'Ana Silva', 'a12345')).toThrow(/concluída/);
  });

  it('promove atividades upcoming que já deviam estar a decorrer', () => {
    const today = new Date().toISOString().slice(0, 10);
    db.saveActivity(activity({ id: 'hoje', date: today }));
    db.db.prepare("UPDATE activities SET status = 'upcoming' WHERE id = 'hoje'").run();
    expect(db.registerStudent('hoje', 'Ana Silva', 'a12345')).toBeTruthy();
    expect(db.db.prepare("SELECT status FROM activities WHERE id = 'hoje'").get().status).toBe(
      'ongoing'
    );
  });

  it('getAllActivities agrupa várias inscrições por atividade', () => {
    const today = new Date().toISOString().slice(0, 10);
    db.saveActivity(activity({ id: 'grupo', date: today, status: 'ongoing' }));
    db.registerStudent('grupo', 'Ana Silva', 'a12345');
    db.registerStudent('grupo', 'Rui Costa', 'a54321');
    const act = db.getAllActivitiesWithRegistrations().find((a) => a.id === 'grupo');
    expect(act.registrations).toHaveLength(2);
  });
});

describe('saveActivity', () => {
  it('gera id, abre em breve e conclui atividades passadas sem estado', () => {
    const created = db.saveActivity(activity({ date: '2020-01-01', open_soon: true }));
    expect(created.id).toMatch(/^act-/);
    expect(created).toMatchObject({ status: 'completed', open_soon: 1 });
    const explicit = db.saveActivity(activity({ date: '2020-01-01', status: 'ongoing' }));
    expect(explicit.status).toBe('ongoing');
    const upcomingPast = db.saveActivity(activity({ date: '2020-01-01', status: 'upcoming' }));
    expect(upcomingPast.status).toBe('completed');
  });
});

describe('candidaturas a colaborador e vagas', () => {
  it('createCollaboratorApplication aplica valores por omissão', () => {
    const base = {
      name: 'Ana Silva',
      student_number: '12345',
      phone: '912345678',
      motivation: 'Quero ajudar',
    };
    const app = db.createCollaboratorApplication(base);
    expect(app).toMatchObject({
      course: 'LEI (Licenciatura em Eng. Informática)',
      academic_year: '1º Ano',
      email: 'a12345@ualg.pt',
    });
    expect(() => db.createCollaboratorApplication({ name: 'Ana Silva' })).toThrow(/aluno/);
    expect(() => db.createCollaboratorApplication({ ...base, phone: undefined })).toThrow(
      /telemóvel/
    );
    expect(() => db.createCollaboratorApplication({ ...base, motivation: undefined })).toThrow(
      /motivação/
    );
    const pos = db.createCollaboratorApplication({
      ...base,
      course: 'Pós Graduação PSC',
      academic_year: '2º Ano',
      areas_of_interest: ['Web', 'IA'],
    });
    expect(pos).toMatchObject({ academic_year: '1º Ano', areas_of_interest: 'Web, IA' });
  });

  it('updateCollaboratorStatus e updateJobOfferStatus atualizam estado, notas ou nada', () => {
    const app = db.createCollaboratorApplication({
      name: 'Ana Silva',
      student_number: 'a12345',
      phone: '912345678',
      motivation: 'Quero ajudar',
    });
    expect(db.updateCollaboratorStatus(app.id, 'contacted')).toBe(true);
    expect(db.updateCollaboratorStatus(app.id, undefined, 'nota')).toBe(true);
    expect(db.updateCollaboratorStatus(app.id)).toBe(false);

    const job = db.createJobOffer({
      company: 'ACME',
      title: 'Dev',
      location: 'Faro',
      email: 'rh@acme.pt',
      phone: '912345678',
      description: 'Descrição longa da vaga',
    });
    expect(job.type).toBe('Estágio');
    expect(db.updateJobOfferStatus(job.id, 'published')).toBe(true);
    expect(db.updateJobOfferStatus(job.id, undefined, 'nota')).toBe(true);
    expect(db.updateJobOfferStatus(job.id)).toBe(false);
  });

  it('createJobOffer rejeita dados em falta', () => {
    expect(() => db.createJobOffer(null)).toThrow(/Dados inválidos/);
    expect(() => db.createJobOffer('x')).toThrow(/Dados inválidos/);
    expect(() => db.createJobOffer({})).toThrow(/empresa/);
  });
});

describe('configurações e visibilidade', () => {
  it('getAppSetting devolve o valor por omissão quando a leitura falha', () => {
    db.db.exec('DROP TABLE app_settings');
    expect(db.getAppSetting('x', 'omissão')).toBe('omissão');
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('Falha ao ler'),
      expect.any(String)
    );
  });

  it('SHOW_CHURRASCO=false ou 0 esconde o churrasco', () => {
    for (const v of ['false', '0']) {
      process.env.SHOW_CHURRASCO = v;
      expect(db.isChurrascoVisible()).toBe(false);
    }
    delete process.env.SHOW_CHURRASCO;
    db.setChurrascoVisibility(false);
    expect(db.isChurrascoVisible()).toBe(false);
  });
});

describe('churrasco', () => {
  it('gera códigos de bilhete únicos e recorre a um código temporal após colisões', () => {
    const spy = vi.spyOn(crypto, 'randomInt').mockReturnValue(0);
    const first = churrascoOrder();
    expect(first.ticket_code).toBe('CH-2222');
    const second = churrascoOrder();
    expect(second.ticket_code).toMatch(/^CH-[0-9A-Z]{4}$/);
    expect(second.ticket_code).not.toBe('CH-2222');
    spy.mockRestore();
  });

  it('preparePendingChurrascoOrder aceita nomes alternativos e normaliza valores', () => {
    const o = db.preparePendingChurrascoOrder({
      studentName: 'Rui Costa',
      studentEmail: 'RUI@ualg.pt',
      phoneNumber: '912 345 678',
      studentNumber: '12345',
      drink_preference: 'Vinho',
      quantity: 'abc',
    });
    expect(o).toMatchObject({
      student_email: 'rui@ualg.pt',
      student_number: 'a12345',
      drink_preference: 'Cerveja',
      quantity: 1,
    });
    expect(() => db.preparePendingChurrascoOrder({})).toThrow();
    expect(() => db.preparePendingChurrascoOrder({ student_name: 'Rui Costa' })).toThrow();
    expect(() =>
      db.preparePendingChurrascoOrder({ student_name: 'Rui Costa', student_email: 'r@ualg.pt' })
    ).toThrow();
  });

  it('pesquisas por id, código e referência devolvem null sem chave', () => {
    expect(db.getChurrascoOrderById('')).toBeNull();
    expect(db.getChurrascoOrderByTicketCode('')).toBeNull();
    expect(db.getChurrascoOrderByPaymentRef('')).toBeNull();
    const o = churrascoOrder();
    db.confirmChurrascoOrderPayment(o.id, 'pi_c');
    expect(db.getChurrascoOrderByPaymentRef('pi_c').id).toBe(o.id);
  });

  it('formata pedidos e estatísticas com quantidades em falta', () => {
    const o = churrascoOrder();
    db.confirmChurrascoOrderPayment(o.id, 'pi_q');
    db.db
      .prepare(
        'UPDATE churrasco_orders SET quantity = 0, total_amount = 0, check_in = 1 WHERE id = ?'
      )
      .run(o.id);
    expect(db.getChurrascoOrderById(o.id).bifanas_total).toBe(1);
    expect(db.getChurrascoStats()).toMatchObject({
      totalTickets: 1,
      totalRevenue: 0,
      totalCheckedIn: 1,
    });
    expect(db.getAllChurrascoOrders({ status: 'all' })).toHaveLength(1);
  });

  it('check-in e serviço validam o pedido, o item e a ação', () => {
    expect(() => db.toggleChurrascoCheckIn('nada')).toThrow(/não encontrado/);
    expect(() => db.serveChurrascoItem('nada', 'bifana')).toThrow(/não encontrado/);
    const o = churrascoOrder();
    db.confirmChurrascoOrderPayment(o.id, 'pi_s');
    expect(() => db.serveChurrascoItem(o.id, 'gelado')).toThrow(/Item inválido/);
    expect(() => db.serveChurrascoItem(o.id, '__proto__')).toThrow(/Item inválido/);
    expect(() => db.serveChurrascoItem(o.id, 'constructor')).toThrow(/Item inválido/);
    expect(() => db.serveChurrascoItem(o.id, 'bifana', 'comer')).toThrow(/Ação inválida/);
    db.db.prepare('UPDATE churrasco_orders SET quantity = 0 WHERE id = ?').run(o.id);
    const served = db.serveChurrascoItem(o.id, 'drink', 'serve', '');
    expect(served.drinks_served).toBe(1);
    expect(db.getChurrascoLogs(1)[0].staff_name).toBe('Staff');
    expect(db.serveChurrascoItem(o.id, 'drink', 'undo').drinks_served).toBe(0);
  });

  it('addChurrascoLog e getChurrascoLogs toleram falhas da base de dados', () => {
    db.addChurrascoLog({ orderId: 'x', itemType: 'bifana', action: 'serve', staffName: '  ' });
    expect(db.getChurrascoLogs()[0]).toMatchObject({
      staff_name: 'Staff',
      ticket_code: null,
      student_name: null,
    });
    db.db.exec('DROP TABLE churrasco_logs');
    db.addChurrascoLog({ orderId: 'x', itemType: 'bifana', action: 'serve' });
    expect(console.warn).toHaveBeenCalledWith('[CHURRASCO LOG WARN]:', expect.any(String));
    expect(db.getChurrascoLogs()).toEqual([]);
  });

  it('senha do balcão e vendas manuais validam os dados', () => {
    expect(() => db.setChurrascoAdminPassword('abc')).toThrow(/4 caracteres/);
    expect(() => db.setChurrascoAdminPassword()).toThrow(/4 caracteres/);
    delete process.env.ADMIN_PASSWORD;
    db.setChurrascoAdminPassword('senha-bar');
    expect(db.verifyChurrascoAdminPassword('senha-bar')).toBe(true);
    expect(db.verifyChurrascoAdminPassword('master-pass')).toBe(false);
    expect(() => db.createAdminManualChurrascoOrder({})).toThrow(/mínimo 3/);
    expect(() => db.createAdminManualChurrascoOrder({ student_name: 'Al' })).toThrow(/mínimo 3/);
  });

  it('controlo de envio de email ignora pedidos sem id', () => {
    expect(db.claimChurrascoOrderEmail('')).toBe(false);
    expect(db.releaseChurrascoOrderEmail('')).toBeUndefined();
    expect(db.markChurrascoOrderEmailSent('')).toBeUndefined();
  });
});
