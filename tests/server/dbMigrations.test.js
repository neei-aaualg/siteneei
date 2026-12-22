import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

let tmpDir;
let dbFile;
let loaded;

async function loadDb() {
  vi.resetModules();
  loaded = await import('../../server/db.js');
  return loaded;
}

function legacy(sql) {
  const raw = new DatabaseSync(dbFile);
  raw.exec(sql);
  raw.close();
}

const LEGACY_SHOP_ORDERS = `
  CREATE TABLE shop_campaigns (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, item_name TEXT NOT NULL,
    item_price REAL NOT NULL, shipping_fee REAL NOT NULL, image_url TEXT NOT NULL,
    deadline_date TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1,
    allow_pickup INTEGER NOT NULL DEFAULT 1, allow_shipping INTEGER NOT NULL DEFAULT 1,
    pickup_location TEXT NOT NULL, sizes_available TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE shop_orders (
    id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, student_name TEXT NOT NULL,
    student_email TEXT NOT NULL, phone_number TEXT NOT NULL, nif TEXT NOT NULL DEFAULT '999999990',
    size TEXT NOT NULL, color TEXT NOT NULL DEFAULT 'Preto',
    delivery_type TEXT NOT NULL CHECK(delivery_type IN ('pickup', 'shipping')),
    shipping_address TEXT, shipping_postal_code TEXT, shipping_city TEXT,
    item_price REAL NOT NULL, shipping_fee REAL NOT NULL, total_amount REAL NOT NULL,
    payment_status TEXT NOT NULL DEFAULT 'pending', payment_provider TEXT NOT NULL DEFAULT 'ifthenpay',
    payment_ref TEXT,
    order_status TEXT NOT NULL DEFAULT 'pending_payment' CHECK(order_status IN ('pending_payment', 'confirmed')),
    email_sent INTEGER NOT NULL DEFAULT 0, email_sent_at TEXT, moloni_document_id TEXT,
    moloni_status TEXT NOT NULL DEFAULT 'none', created_at TEXT NOT NULL, paid_at TEXT
  );
`;

function insertLegacyCampaign(raw, id, imageUrl, extra = '') {
  raw.exec(`INSERT INTO shop_campaigns (id, title, description, item_name, item_price, shipping_fee,
    image_url, deadline_date, pickup_location, sizes_available, created_at${extra ? ', color_images' : ''})
    VALUES ('${id}', 'T', 'D', 'I', 10, 2, '${imageUrl}', '2099-01-01', 'Gabinete', '["M"]', '2026-01-01'${
      extra ? `, '${extra}'` : ''
    })`);
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neei-db-mig-'));
  dbFile = path.join(tmpDir, 'nested', 'dir', 'legacy.db');
  process.env.DATABASE_PATH = dbFile;
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
});

afterEach(() => {
  loaded?.db?.close();
  loaded = null;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('arranque da base de dados', () => {
  it('resolve o caminho por omissão e por DATABASE_PATH', async () => {
    const db = await loadDb();
    expect(db.resolveDatabasePath({ DATABASE_PATH: '/tmp/x.db' })).toBe('/tmp/x.db');
    expect(db.resolveDatabasePath({})).toMatch(/data[\\/]activities\.db$/);
  });

  it('cria a pasta da base de dados quando não existe', async () => {
    fs.rmSync(path.join(tmpDir, 'nested'), { recursive: true, force: true });
    await loadDb();
    expect(fs.existsSync(dbFile)).toBe(true);
  });

  it('numa base existente não volta a semear atividades', async () => {
    let db = await loadDb();
    db.db.prepare("DELETE FROM activities WHERE id != 'act-workshop-intro-prog-1'").run();
    db.db.close();
    db = await loadDb();
    expect(db.db.prepare('SELECT COUNT(*) AS c FROM activities').get().c).toBe(1);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('1 atividade(s) persistida(s)')
    );
  });
});

describe('migrações de esquemas antigos', () => {
  it('recria registrations antigas e adiciona colunas às atividades', async () => {
    legacy(`
      CREATE TABLE registrations (id TEXT PRIMARY KEY, activity_id TEXT, student_name TEXT);
      CREATE TABLE activities (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, category TEXT NOT NULL,
        status TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL, location TEXT NOT NULL,
        max_capacity INTEGER DEFAULT 0, speaker TEXT, created_at TEXT NOT NULL
      );
      INSERT INTO activities VALUES ('act-git-docker-2026', 'Antiga', 'd', 'c', 'upcoming', '2099-01-01', '10:00', 'l', 0, NULL, '2026-01-01');
    `);
    const db = await loadDb();
    const regCols = db.db
      .prepare('PRAGMA table_info(registrations)')
      .all()
      .map((c) => c.name);
    expect(regCols).toContain('student_number');
    const actCols = db.db
      .prepare('PRAGMA table_info(activities)')
      .all()
      .map((c) => c.name);
    expect(actCols).toEqual(expect.arrayContaining(['open_soon', 'registration_opens_at']));
    // As atividades mock antigas foram substituídas pelo calendário oficial
    expect(
      db.db.prepare("SELECT id FROM activities WHERE id = 'act-git-docker-2026'").get()
    ).toBeUndefined();
    expect(db.db.prepare('SELECT COUNT(*) AS c FROM activities').get().c).toBe(
      db.INITIAL_ACTIVITIES.length
    );
  });

  it('adiciona colunas em falta à tabela churrasco_orders', async () => {
    legacy(`
      CREATE TABLE churrasco_orders (
        id TEXT PRIMARY KEY, ticket_code TEXT UNIQUE NOT NULL, student_name TEXT NOT NULL,
        student_email TEXT NOT NULL, phone_number TEXT NOT NULL, student_number TEXT,
        drink_preference TEXT NOT NULL DEFAULT 'Cerveja', quantity INTEGER NOT NULL DEFAULT 1,
        unit_price REAL NOT NULL DEFAULT 4.5, total_amount REAL NOT NULL DEFAULT 4.5,
        payment_status TEXT NOT NULL DEFAULT 'pending', payment_provider TEXT NOT NULL DEFAULT 'stripe',
        payment_ref TEXT, check_in INTEGER NOT NULL DEFAULT 0, check_in_at TEXT,
        is_admin_created INTEGER NOT NULL DEFAULT 0, admin_notes TEXT, created_at TEXT NOT NULL, paid_at TEXT
      );
    `);
    const db = await loadDb();
    const cols = db.db
      .prepare('PRAGMA table_info(churrasco_orders)')
      .all()
      .map((c) => c.name);
    expect(cols).toEqual(
      expect.arrayContaining(['bifanas_served', 'drinks_served', 'email_sent', 'email_sent_at'])
    );
  });

  it('migra shop_orders para suportar o estado test e adiciona colunas novas', async () => {
    legacy(LEGACY_SHOP_ORDERS);
    const db = await loadDb();
    const sql = db.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'shop_orders'").get().sql;
    expect(sql).toContain("'test'");
    const cols = db.db
      .prepare('PRAGMA table_info(shop_orders)')
      .all()
      .map((c) => c.name);
    expect(cols).toEqual(
      expect.arrayContaining([
        'item_name',
        'payment_fee',
        'is_admin_created',
        'admin_notes',
        'bundle_selections',
      ])
    );
    const campCols = db.db
      .prepare('PRAGMA table_info(shop_campaigns)')
      .all()
      .map((c) => c.name);
    expect(campCols).toEqual(
      expect.arrayContaining(['features', 'category', 'is_bundle', 'display_order'])
    );
  });

  it('normaliza caminhos de imagens antigos da loja', async () => {
    legacy(LEGACY_SHOP_ORDERS + 'ALTER TABLE shop_campaigns ADD COLUMN color_images TEXT;');
    const raw = new DatabaseSync(dbFile);
    insertLegacyCampaign(
      raw,
      'c1',
      'assets/neei-logo.png',
      JSON.stringify({
        Azul: 'https://cdn/x.png',
        Preto: 'assets/tshirt_LEI_preto.jpeg',
        Branco: '/assets/neei-logo1.png',
        Vazio: '',
        Svg: '/assets/icone.svg',
        Jpg: '/assets/foto.jpg',
        Jpeg: '/assets/foto.jpeg',
      })
    );
    insertLegacyCampaign(raw, 'c2', 'assets/tshirt_LEI_branco.jpeg', '{json invalido');
    insertLegacyCampaign(raw, 'c3', 'https://cdn/img.jpg');
    insertLegacyCampaign(raw, 'c4', '');
    raw.close();

    const db = await loadDb();
    const row = (id) =>
      db.db.prepare('SELECT image_url, color_images FROM shop_campaigns WHERE id = ?').get(id);
    expect(row('c1').image_url).toBe('/assets/neei-logo.webp');
    expect(JSON.parse(row('c1').color_images)).toEqual({
      Azul: 'https://cdn/x.png',
      Preto: '/assets/tshirt_LEI_preto.png',
      Branco: '/assets/neei-logo1.webp',
      Vazio: '',
      Svg: '/assets/icone.svg',
      Jpg: '/assets/foto.jpg',
      Jpeg: '/assets/foto.jpeg',
    });
    expect(row('c2')).toEqual({
      image_url: '/assets/tshirt_LEI_branco.png',
      color_images: '{json invalido',
    });
    expect(row('c3').image_url).toBe('https://cdn/img.jpg');
    expect(row('c4').image_url).toBe('');
  });

  it('regista o erro sem falhar o arranque quando a campanha por omissão não pode ser criada', async () => {
    legacy(
      LEGACY_SHOP_ORDERS.replace(
        'created_at TEXT NOT NULL\n  );\n  CREATE TABLE shop_orders',
        'created_at TEXT NOT NULL, legacy_required TEXT NOT NULL\n  );\n  CREATE TABLE shop_orders'
      )
    );
    await loadDb();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('Falha ao inicializar campanha'),
      expect.any(Error)
    );
  });

  it('avisa quando a migração das atividades antigas falha', async () => {
    legacy(`
      CREATE TABLE activities (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
        category TEXT NOT NULL, status TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL,
        location TEXT NOT NULL, max_capacity INTEGER DEFAULT 0, speaker TEXT, open_soon INTEGER DEFAULT 0,
        registration_opens_at TEXT, created_at TEXT NOT NULL);
      INSERT INTO activities VALUES ('act-git-docker-2026', 'Antiga', 'd', 'c', 'upcoming', '2099-01-01', '10:00', 'l', 0, NULL, 0, NULL, '2026-01-01');
      CREATE TRIGGER no_delete BEFORE DELETE ON activities BEGIN SELECT RAISE(ABORT, 'bloqueado'); END;
    `);
    await loadDb();
    expect(console.warn).toHaveBeenCalledWith('[DB Migration Warning]:', 'bloqueado');
  });
});
