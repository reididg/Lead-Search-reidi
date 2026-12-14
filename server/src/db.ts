import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export type Db = Database.Database;

/** Миграции только добавляются в конец. Менять уже выпущенные нельзя. */
export const MIGRATIONS: { id: number; name: string; sql: string; rebuild?: boolean }[] = [
  {
    id: 1,
    name: 'core',
    sql: `
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE TABLE jobs (
        name TEXT PRIMARY KEY,
        interval_seconds INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at TEXT NOT NULL,
        last_run_at TEXT,
        last_status TEXT,
        last_error TEXT,
        running INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE secrets (
        name TEXT PRIMARY KEY,
        enc BLOB NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE usage_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        provider TEXT NOT NULL,
        sku TEXT NOT NULL,
        units INTEGER NOT NULL,
        cost_eur REAL NOT NULL
      );
      CREATE INDEX idx_usage_ts ON usage_ledger(ts);
    `,
  },
  {
    id: 2,
    name: 'leads',
    sql: `
      CREATE TABLE search_targets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        city TEXT NOT NULL,
        category TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        UNIQUE(city, category)
      );
      CREATE TABLE scans (
        city TEXT NOT NULL,
        category TEXT NOT NULL,
        source TEXT NOT NULL,
        last_run_at TEXT NOT NULL,
        last_status TEXT NOT NULL,
        last_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (city, category, source)
      );
      -- Для строк из Google имя, сайт и телефон НЕ сохраняются (только place_id и мой анализ).
      CREATE TABLE leads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        osm_ref TEXT UNIQUE,
        google_place_id TEXT UNIQUE,
        city TEXT NOT NULL,
        category TEXT NOT NULL,
        name TEXT,
        website TEXT,
        phone TEXT,
        address TEXT,
        web_state TEXT NOT NULL CHECK (web_state IN ('none','social','site')),
        fp_name TEXT NOT NULL,
        fp_domain TEXT,
        status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','snoozed','dismissed','draft','sent','replied','declined')),
        notified_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_leads_fp_name ON leads(city, fp_name);
      CREATE INDEX idx_leads_fp_domain ON leads(fp_domain);
      CREATE INDEX idx_leads_status ON leads(status);
    `,
  },
  {
    id: 3,
    name: 'analysis_letters',
    sql: `
      -- Контакт и статус юрлица. Письма холодной рассылкой можно слать только юрлицам (SIA, AS и т.п.).
      ALTER TABLE leads ADD COLUMN email TEXT;
      ALTER TABLE leads ADD COLUMN legal_state TEXT NOT NULL DEFAULT 'unknown' CHECK (legal_state IN ('unknown','entity','not_entity','confirmed'));
      ALTER TABLE leads ADD COLUMN legal_name TEXT;
      ALTER TABLE leads ADD COLUMN regcode TEXT;
      CREATE TABLE lead_analysis (
        lead_id INTEGER PRIMARY KEY REFERENCES leads(id) ON DELETE CASCADE,
        analyzed_at TEXT NOT NULL,
        fetch_status TEXT NOT NULL CHECK (fetch_status IN ('ok','unreachable')),
        score INTEGER NOT NULL,
        facts TEXT NOT NULL,
        issues TEXT NOT NULL
      );
      CREATE TABLE letters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
        lang TEXT NOT NULL CHECK (lang IN ('lv','ru','en')),
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        draft_at TEXT
      );
      CREATE INDEX idx_letters_lead ON letters(lead_id);
    `,
  },
  {
    id: 4,
    name: 'contacts',
    sql: `
      -- Лид нужен, только если есть куда написать: почта или номер для WhatsApp.
      -- wa_basis: link (владелец сам указал WhatsApp) или mobile (латвийский мобильный, WhatsApp вероятен, не проверен).
      -- Для строк из Google номер не хранится, остаётся только признак wa_basis.
      ALTER TABLE leads ADD COLUMN whatsapp TEXT;
      ALTER TABLE leads ADD COLUMN wa_basis TEXT CHECK (wa_basis IN ('link','mobile'));
    `,
  },
  {
    id: 5,
    name: 'ads',
    sql: `
      -- Объявления: публичные закупки, вакансии и ссылки, добавленные вручную.
      CREATE TABLE ads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL CHECK (source IN ('iub','cvmarket','manual')),
        ext_id TEXT NOT NULL,
        title TEXT NOT NULL,
        org TEXT,
        url TEXT NOT NULL,
        deadline TEXT,
        published_at TEXT NOT NULL,
        email TEXT,
        phone TEXT,
        status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','saved','dismissed')),
        notified_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (source, ext_id)
      );
      CREATE INDEX idx_ads_status ON ads(status, id);
    `,
  },
  {
    id: 6,
    name: 'ads_requests',
    sql: `
      -- Объявления теперь только от заказчиков: бюджет, контакты и текст. Вакансии (cvmarket) убраны.
      -- Значение cvmarket остаётся допустимым, чтобы старые резервные копии восстанавливались без ошибок.
      CREATE TABLE ads_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL CHECK (source IN ('iub','cvmarket','manual','telegram')),
        ext_id TEXT NOT NULL,
        title TEXT NOT NULL,
        org TEXT,
        url TEXT NOT NULL,
        deadline TEXT,
        published_at TEXT NOT NULL,
        email TEXT,
        phone TEXT,
        status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','saved','dismissed')),
        notified_at TEXT,
        created_at TEXT NOT NULL,
        details TEXT,
        budget TEXT,
        tg TEXT,
        UNIQUE (source, ext_id)
      );
      INSERT INTO ads_new (id, source, ext_id, title, org, url, deadline, published_at, email, phone, status, notified_at, created_at)
        SELECT id, source, ext_id, title, org, url, deadline, published_at, email, phone, status, notified_at, created_at FROM ads WHERE source != 'cvmarket';
      DROP TABLE ads;
      ALTER TABLE ads_new RENAME TO ads;
      CREATE INDEX idx_ads_status ON ads(status, id);
    `,
  },
  {
    id: 7,
    name: 'letters_channel',
    sql: `
      -- Короткие сообщения для WhatsApp лежат рядом с письмами; тема у них пустая.
      ALTER TABLE letters ADD COLUMN channel TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email','wa'));
    `,
  },
  {
    id: 8,
    name: 'pipeline',
    // Пересборка таблиц (меняется список допустимых значений): выполняется при выключенных внешних ключах, иначе удалятся связанные записи.
    rebuild: true,
    sql: `
      -- Воронка: отправлено, напоминание, ответ (replied), без ответа (noreply, данные стираются, запись остаётся, чтобы лид не нашёлся снова).
      CREATE TABLE leads_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        osm_ref TEXT UNIQUE,
        google_place_id TEXT UNIQUE,
        city TEXT NOT NULL,
        category TEXT NOT NULL,
        name TEXT,
        website TEXT,
        phone TEXT,
        address TEXT,
        web_state TEXT NOT NULL CHECK (web_state IN ('none','social','site')),
        fp_name TEXT NOT NULL,
        fp_domain TEXT,
        status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','snoozed','dismissed','draft','sent','reminded','replied','declined','noreply')),
        notified_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        email TEXT,
        legal_state TEXT NOT NULL DEFAULT 'unknown' CHECK (legal_state IN ('unknown','entity','not_entity','confirmed')),
        legal_name TEXT,
        regcode TEXT,
        whatsapp TEXT,
        wa_basis TEXT CHECK (wa_basis IN ('link','mobile')),
        sent_at TEXT,
        reminded_at TEXT
      );
      INSERT INTO leads_new (id, osm_ref, google_place_id, city, category, name, website, phone, address, web_state, fp_name, fp_domain, status, notified_at, created_at, updated_at, email, legal_state, legal_name, regcode, whatsapp, wa_basis, sent_at)
        SELECT id, osm_ref, google_place_id, city, category, name, website, phone, address, web_state, fp_name, fp_domain, status, notified_at, created_at, updated_at, email, legal_state, legal_name, regcode, whatsapp, wa_basis,
               CASE WHEN status IN ('sent','replied') THEN updated_at END FROM leads;
      DROP TABLE leads;
      ALTER TABLE leads_new RENAME TO leads;
      CREATE INDEX idx_leads_fp_name ON leads(city, fp_name);
      CREATE INDEX idx_leads_fp_domain ON leads(fp_domain);
      CREATE INDEX idx_leads_status ON leads(status);

      CREATE TABLE letters_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
        lang TEXT NOT NULL CHECK (lang IN ('lv','ru','en')),
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        draft_at TEXT,
        channel TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email','wa','email_re','wa_re'))
      );
      INSERT INTO letters_new (id, lead_id, lang, subject, body, created_at, draft_at, channel) SELECT id, lead_id, lang, subject, body, created_at, draft_at, channel FROM letters;
      DROP TABLE letters;
      ALTER TABLE letters_new RENAME TO letters;
      CREATE INDEX idx_letters_lead ON letters(lead_id);
    `,
  },
  {
    id: 9,
    name: 'concepts',
    sql: `
      -- Первый концепт сайта (одна HTML-страница, сделанная моделью). Скриншоты не хранятся, их снимают заново по ссылке.
      CREATE TABLE concepts (
        lead_id INTEGER PRIMARY KEY REFERENCES leads(id) ON DELETE CASCADE,
        html TEXT NOT NULL,
        lang TEXT NOT NULL CHECK (lang IN ('lv','ru','en')),
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    id: 10,
    name: 'concept_photos',
    sql: `
      -- Какой исходный адрес стоит за каждым фото концепта (сами картинки бот скачивает при показе).
      CREATE TABLE concept_photos (
        lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        url TEXT NOT NULL,
        PRIMARY KEY (lead_id, idx)
      );
    `,
  },
];

export function openDb(file: string): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

export function migrate(db: Db, upTo = Infinity): void {
  db.exec(`CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  const done = new Set(db.prepare('SELECT id FROM _migrations').all().map((r) => (r as { id: number }).id));
  for (const m of MIGRATIONS) {
    if (done.has(m.id) || m.id > upTo) continue;
    // Пересборка таблиц требует выключенных внешних ключей (команда не действует внутри транзакции).
    if (m.rebuild) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(m.sql);
        if (m.rebuild) {
          const bad = db.pragma('foreign_key_check') as unknown[];
          if (bad.length) throw new Error(`Миграция ${m.id}: нарушены связи между таблицами`);
        }
        db.prepare('INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)').run(m.id, m.name, new Date().toISOString());
      })();
    } finally {
      if (m.rebuild) db.pragma('foreign_keys = ON');
    }
  }
}
