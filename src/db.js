import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from './auth.js';

export function generateDkimKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const publicBase64 = publicKey
    .replace(/-----BEGIN PUBLIC KEY-----/g, '')
    .replace(/-----END PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '');
  return { privateKey, publicKeyBase64: publicBase64 };
}

export function normalizeAddress(address = '') {
  return String(address).trim().toLowerCase();
}

export function stripSubaddress(address) {
  const [local, domain] = normalizeAddress(address).split('@');
  if (!local || !domain) return normalizeAddress(address);
  const plusIdx = local.indexOf('+');
  if (plusIdx === -1) return `${local}@${domain}`;
  return `${local.slice(0, plusIdx)}@${domain}`;
}

export function classifyEmailCategory({ fromAddress = '', subject = '', textBody = '', otpCode = null }) {
  if (otpCode) return 'primary';
  const hay = `${fromAddress} ${subject} ${textBody.slice(0, 400)}`.toLowerCase();
  if (/(unsubscribe|cancelar subscri|promo[çc][aã]o|oferta|desconto|sale|newsletter|black friday|deal)/i.test(hay)) {
    return 'promotions';
  }
  if (/(linkedin|facebook|instagram|twitter|x\.com|discord|tiktok|reddit|youtube|figma)/i.test(hay)) {
    return 'social';
  }
  if (/(fatura|invoice|recibo|receipt|tracking|encomenda|shipping|atualiza[çc][aã]o|alert|security|alerta)/i.test(hay)) {
    return 'updates';
  }
  return 'primary';
}

const SQLITE_TABLES = {
  users: 'users',
  domains: 'domains',
  aliases: 'aliases',
  labels: 'labels',
  rules: 'rules',
  contacts: 'contacts',
  emails: 'emails',
  attachments: 'attachments',
  settings: 'settings',
  audit: 'mail_audit_log',
};

const D1_TABLES = {
  users: 'mail_users',
  domains: 'mail_domains',
  aliases: 'mail_aliases',
  labels: 'mail_labels',
  rules: 'mail_rules',
  contacts: 'mail_contacts',
  emails: 'mail_emails',
  attachments: 'mail_attachments',
  settings: 'mail_settings',
  audit: 'mail_audit_log',
};

class SqliteDriver {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  async exec(sql) {
    this.db.exec(sql);
  }

  async batch(statements) {
    for (const stmt of statements) {
      const params = stmt.params || [];
      this.db.prepare(stmt.sql).run(...params);
    }
  }

  async run(sql, params = []) {
    const res = this.db.prepare(sql).run(...params);
    return {
      lastInsertRowid: res.lastInsertRowid ? Number(res.lastInsertRowid) : 0,
      changes: Number(res.changes || 0),
    };
  }

  async get(sql, params = []) {
    return this.db.prepare(sql).get(...params) ?? null;
  }

  async all(sql, params = []) {
    return this.db.prepare(sql).all(...params);
  }

  async close() {
    this.db.close();
  }
}

class RemoteD1Driver {
  constructor({ url, secret, fetcher = fetch }) {
    if (!url || !secret) {
      throw new Error('ACCOUNT_SERVICES_DB_URL e ACCOUNT_SERVICES_DB_SECRET são obrigatórios para usar D1.');
    }
    this.endpoint = `${url.replace(/\/$/, '')}/api/mail/sql`;
    this.secret = secret;
    this.fetcher = fetcher;
  }

  async _post(body) {
    const res = await this.fetcher(this.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Mail-Server-Secret': this.secret,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { error: text };
    }
    if (!res.ok || parsed?.error) {
      throw new Error(parsed?.error || `Erro HTTP ${res.status} na Account Services D1 API`);
    }
    return parsed;
  }

  async exec(sql) {
    const statements = String(sql || '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => ({ sql: s, params: [] }));
    if (statements.length) {
      await this.batch(statements);
    }
  }

  async batch(statements) {
    if (!statements.length) return [];
    const data = await this._post({ statements });
    return data.results || [];
  }

  async run(sql, params = []) {
    const data = await this._post({ op: 'run', sql, params });
    return {
      lastInsertRowid: Number(data.meta?.last_row_id || 0),
      changes: Number(data.meta?.changes || 0),
    };
  }

  async get(sql, params = []) {
    const data = await this._post({ op: 'get', sql, params });
    return data.row ?? null;
  }

  async all(sql, params = []) {
    const data = await this._post({ op: 'all', sql, params });
    return Array.isArray(data.results) ? data.results : [];
  }

  async close() {}
}

export class MailDatabase {
  constructor(dbPathOrOptions, config = null) {
    this.config = config;
    this.initialized = false;

    if (typeof dbPathOrOptions === 'object' && dbPathOrOptions !== null && dbPathOrOptions.driver === 'd1') {
      this.driverName = 'd1';
      this.t = D1_TABLES;
      this.driver = new RemoteD1Driver({
        url: dbPathOrOptions.url,
        secret: dbPathOrOptions.secret,
        fetcher: dbPathOrOptions.fetcher || fetch,
      });
    } else {
      const dbPath =
        typeof dbPathOrOptions === 'string'
          ? dbPathOrOptions
          : dbPathOrOptions?.dbPath || './data/novamail.db';
      this.driverName = 'sqlite';
      this.t = SQLITE_TABLES;
      this.driver = new SqliteDriver(dbPath);
    }
  }

  async init() {
    if (this.initialized) return this;
    await this.initSchema();
    if (this.config) {
      await this.seedDefaults(this.config);
    }
    this.initialized = true;
    return this;
  }

  async close() {
    await this.driver.close();
  }

  async ensureColumn(table, column, definition) {
    if (this.driverName !== 'sqlite') {
      try {
        await this.driver.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      } catch {
        // Column already exists on D1
      }
      return;
    }
    const cols = await this.driver.all(`PRAGMA table_info(${table})`);
    if (!cols.some((c) => c.name === column)) {
      await this.driver.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  async initSchema() {
    const t = this.t;
    await this.driver.exec(`
      CREATE TABLE IF NOT EXISTS ${t.users} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        signature TEXT NOT NULL DEFAULT '',
        sso_uid TEXT NOT NULL DEFAULT '',
        sso_email TEXT NOT NULL DEFAULT '',
        sso_provider TEXT NOT NULL DEFAULT '',
        avatar_url TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${t.domains} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        domain TEXT NOT NULL UNIQUE,
        verified INTEGER NOT NULL DEFAULT 0,
        catch_all_user_id INTEGER REFERENCES ${t.users}(id) ON DELETE SET NULL,
        dkim_selector TEXT NOT NULL DEFAULT 'novamail',
        dkim_private_key TEXT NOT NULL,
        dkim_public_key TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${t.aliases} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        address TEXT NOT NULL UNIQUE,
        user_id INTEGER NOT NULL REFERENCES ${t.users}(id) ON DELETE CASCADE,
        label TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${t.labels} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES ${t.users}(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#1a73e8',
        created_at INTEGER NOT NULL,
        UNIQUE(user_id, name)
      );

      CREATE TABLE IF NOT EXISTS ${t.rules} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES ${t.users}(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        match_field TEXT NOT NULL DEFAULT 'any',
        match_value TEXT NOT NULL,
        action_folder TEXT,
        action_label_id INTEGER REFERENCES ${t.labels}(id) ON DELETE SET NULL,
        action_important INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${t.contacts} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES ${t.users}(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        UNIQUE(user_id, email)
      );

      CREATE TABLE IF NOT EXISTS ${t.emails} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES ${t.users}(id) ON DELETE CASCADE,
        folder TEXT NOT NULL DEFAULT 'inbox',
        category TEXT NOT NULL DEFAULT 'primary',
        message_id TEXT,
        in_reply_to TEXT,
        from_address TEXT NOT NULL,
        from_name TEXT NOT NULL DEFAULT '',
        to_addresses TEXT NOT NULL DEFAULT '[]',
        cc_addresses TEXT NOT NULL DEFAULT '[]',
        bcc_addresses TEXT NOT NULL DEFAULT '[]',
        recipient_address TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '(Sem assunto)',
        text_body TEXT NOT NULL DEFAULT '',
        html_body TEXT NOT NULL DEFAULT '',
        snippet TEXT NOT NULL DEFAULT '',
        otp_code TEXT,
        verification_url TEXT,
        auth_status TEXT NOT NULL DEFAULT '{}',
        raw_headers TEXT NOT NULL DEFAULT '',
        labels TEXT NOT NULL DEFAULT '[]',
        is_read INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        is_important INTEGER NOT NULL DEFAULT 0,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        snoozed_until INTEGER,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        received_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_emails_user_folder
        ON ${t.emails}(user_id, folder, received_at DESC);

      CREATE TABLE IF NOT EXISTS ${t.attachments} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email_id INTEGER NOT NULL REFERENCES ${t.emails}(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        content ${this.driverName === 'd1' ? 'TEXT' : 'BLOB'} NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${t.settings} (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${t.audit} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        direction TEXT NOT NULL DEFAULT 'inbound',
        from_address TEXT NOT NULL,
        from_name TEXT NOT NULL DEFAULT '',
        to_addresses TEXT NOT NULL DEFAULT '[]',
        recipient_address TEXT NOT NULL DEFAULT '',
        sender_user_id INTEGER REFERENCES ${t.users}(id) ON DELETE SET NULL,
        recipient_user_id INTEGER REFERENCES ${t.users}(id) ON DELETE SET NULL,
        subject TEXT NOT NULL DEFAULT '(Sem assunto)',
        snippet TEXT NOT NULL DEFAULT '',
        text_body TEXT NOT NULL DEFAULT '',
        html_body TEXT NOT NULL DEFAULT '',
        otp_code TEXT,
        source TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_created_at
        ON ${t.audit}(created_at DESC);
    `);

    if (this.driverName === 'sqlite') {
      await this.ensureColumn(t.users, 'signature', "TEXT NOT NULL DEFAULT ''");
      await this.ensureColumn(t.users, 'sso_uid', "TEXT NOT NULL DEFAULT ''");
      await this.ensureColumn(t.users, 'sso_email', "TEXT NOT NULL DEFAULT ''");
      await this.ensureColumn(t.users, 'sso_provider', "TEXT NOT NULL DEFAULT ''");
      await this.ensureColumn(t.users, 'avatar_url', "TEXT NOT NULL DEFAULT ''");
      await this.ensureColumn(t.emails, 'category', "TEXT NOT NULL DEFAULT 'primary'");
      await this.ensureColumn(t.emails, 'bcc_addresses', "TEXT NOT NULL DEFAULT '[]'");
      await this.ensureColumn(t.emails, 'labels', "TEXT NOT NULL DEFAULT '[]'");
      await this.ensureColumn(t.emails, 'is_important', 'INTEGER NOT NULL DEFAULT 0');
      await this.ensureColumn(t.emails, 'is_pinned', 'INTEGER NOT NULL DEFAULT 0');
      await this.ensureColumn(t.emails, 'snoozed_until', 'INTEGER');
    }
  }

  async seedDefaults(config) {
    const t = this.t;
    const now = Date.now();
    const countRow = await this.driver.get(`SELECT COUNT(*) AS count FROM ${t.users}`);
    const userCount = Number(countRow?.count || 0);
    let adminUser;

    if (userCount === 0) {
      const result = await this.driver.run(
        `INSERT INTO ${t.users} (email, name, password_hash, role, signature, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          config.adminEmail,
          config.adminName,
          hashPassword(config.adminPassword),
          'admin',
          `Com os melhores cumprimentos,\n${config.adminName}`,
          now,
        ]
      );
      adminUser = await this.getUserById(Number(result.lastInsertRowid));
    } else {
      adminUser = await this.driver.get(`SELECT * FROM ${t.users} ORDER BY id ASC LIMIT 1`);
    }

    const domRow = await this.driver.get(`SELECT COUNT(*) AS count FROM ${t.domains}`);
    if (Number(domRow?.count || 0) === 0 && config.defaultDomain) {
      const { privateKey, publicKeyBase64 } = generateDkimKeyPair();
      await this.driver.run(
        `INSERT INTO ${t.domains}
         (domain, verified, catch_all_user_id, dkim_selector, dkim_private_key, dkim_public_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          config.defaultDomain,
          1,
          config.defaultCatchAll && adminUser ? adminUser.id : null,
          'novamail',
          privateKey,
          publicKeyBase64,
          now,
        ]
      );
    }

    const defaultSettings = {
      outbound_mode: config.outboundMode,
      relay_host: config.relay.host,
      relay_port: String(config.relay.port),
      relay_secure: String(config.relay.secure),
      relay_user: config.relay.user,
      relay_pass: config.relay.pass,
    };
    await this.driver.batch(
      Object.entries(defaultSettings).map(([key, value]) => ({
        sql: `INSERT OR IGNORE INTO ${t.settings} (key, value) VALUES (?, ?)`,
        params: [key, String(value ?? '')],
      }))
    );

    if (adminUser) {
      await this.ensureDefaultLabelsForUser(adminUser.id);
      const emailCountRow = await this.driver.get(
        `SELECT COUNT(*) AS count FROM ${t.emails} WHERE user_id = ?`,
        [adminUser.id]
      );
      if (Number(emailCountRow?.count || 0) === 0) {
        await this.insertEmail({
          userId: adminUser.id,
          folder: 'inbox',
          category: 'primary',
          messageId: `<welcome-${now}@${config.defaultDomain}>`,
          fromAddress: `sistema@${config.defaultDomain}`,
          fromName: 'NovaMail Studio',
          toAddresses: [adminUser.email],
          recipientAddress: adminUser.email,
          subject: 'Bem-vindo ao NovaMail Studio (Fusão Gmail × Outlook)!',
          textBody:
            'O teu serviço de email gratuito está pronto!\n\n' +
            'Exemplo de código de verificação detetado automaticamente: 482910\n\n' +
            'Explora a barra de comandos Outlook no topo, os marcadores e separadores Gmail, o compositor flutuante com formatação rica e o painel Cloudflare & Domínios.',
          htmlBody:
            '<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:20px">' +
            '<h2 style="color:#0f6cbd;margin-top:0">Bem-vindo ao NovaMail Studio</h2>' +
            '<p>O teu serviço de email gratuito que combina o melhor do <strong>Gmail</strong> e do <strong>Outlook</strong> está ativo.</p>' +
            '<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:16px;margin:16px 0;text-align:center">' +
            '<div style="font-size:12px;color:#475569;text-transform:uppercase">Exemplo de código de verificação</div>' +
            '<div style="font-size:28px;font-weight:700;letter-spacing:6px;color:#0f172a;margin-top:6px">482910</div>' +
            '</div>' +
            '<p>Quando a Anthropic (Claude) ou outra plataforma enviar um código para o teu email ou alias, ele aparece destacado em tempo real.</p>' +
            '</div>',
          snippet:
            'O teu serviço de email gratuito está ativo! Exemplo de código detetado: 482910',
          otpCode: '482910',
          isImportant: true,
          authStatus: { source: 'system', spf: 'local', dkim: 'local' },
          isRead: false,
        });
      }
    }
  }

  async ensureDefaultLabelsForUser(userId) {
    const t = this.t;
    const row = await this.driver.get(
      `SELECT COUNT(*) AS count FROM ${t.labels} WHERE user_id = ?`,
      [userId]
    );
    if (Number(row?.count || 0) > 0) return;
    const defaults = [
      ['Contas & IA', '#1a73e8'],
      ['Compras', '#0f9d58'],
      ['Trabalho', '#8e24aa'],
      ['Segurança', '#d93025'],
    ];
    const now = Date.now();
    await this.driver.batch(
      defaults.map(([name, color]) => ({
        sql: `INSERT OR IGNORE INTO ${t.labels} (user_id, name, color, created_at) VALUES (?, ?, ?, ?)`,
        params: [userId, name, color, now],
      }))
    );
  }

  // --- Settings ---
  async getSettings() {
    const rows = await this.driver.all(`SELECT key, value FROM ${this.t.settings}`);
    const out = {};
    for (const row of rows) out[row.key] = row.value;
    return out;
  }

  async setSetting(key, value) {
    await this.driver.run(
      `INSERT INTO ${this.t.settings} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, String(value ?? '')]
    );
  }

  // --- Users ---
  async getUserById(id) {
    return this.driver.get(
      `SELECT id, email, name, role, signature, sso_uid, sso_email, sso_provider, avatar_url, created_at
       FROM ${this.t.users} WHERE id = ?`,
      [id]
    );
  }

  async getUserWithPasswordByEmail(email) {
    return this.driver.get(
      `SELECT * FROM ${this.t.users} WHERE email = ?`,
      [normalizeAddress(email)]
    );
  }

  async getUserBySsoUid(ssoUid) {
    const clean = String(ssoUid || '').trim();
    if (!clean) return null;
    return this.driver.get(
      `SELECT id, email, name, role, signature, sso_uid, sso_email, sso_provider, avatar_url, created_at
       FROM ${this.t.users} WHERE sso_uid = ?`,
      [clean]
    );
  }

  async getUserBySsoEmail(ssoEmail) {
    const clean = normalizeAddress(ssoEmail);
    if (!clean) return null;
    return this.driver.get(
      `SELECT id, email, name, role, signature, sso_uid, sso_email, sso_provider, avatar_url, created_at
       FROM ${this.t.users} WHERE sso_email = ?`,
      [clean]
    );
  }

  async linkSsoToUser(userId, { ssoEmail, ssoUid = '', provider = 'account-services', avatarUrl = '' }) {
    const cleanSso = normalizeAddress(ssoEmail);
    const cleanUid = String(ssoUid || '').trim();
    if (cleanUid) {
      await this.driver.run(
        `UPDATE ${this.t.users} SET sso_uid = '' WHERE sso_uid = ? AND id != ?`,
        [cleanUid, userId]
      );
    }
    if (cleanSso) {
      await this.driver.run(
        `UPDATE ${this.t.users} SET sso_email = '', sso_provider = '' WHERE sso_email = ? AND id != ?`,
        [cleanSso, userId]
      );
    }
    await this.driver.run(
      `UPDATE ${this.t.users} SET sso_uid = ?, sso_email = ?, sso_provider = ?, avatar_url = ? WHERE id = ?`,
      [cleanUid, cleanSso, provider || 'account-services', avatarUrl || '', userId]
    );
    return this.getUserById(userId);
  }

  async unlinkSsoFromUser(userId) {
    await this.driver.run(
      `UPDATE ${this.t.users} SET sso_uid = '', sso_email = '', sso_provider = '', avatar_url = '' WHERE id = ?`,
      [userId]
    );
    return this.getUserById(userId);
  }

  async findOrCreateSsoUser({ ssoEmail, ssoUid = '', name, provider = 'account-services', avatarUrl = '' }) {
    const cleanSso = normalizeAddress(ssoEmail);
    const cleanUid = String(ssoUid || '').trim();
    if (!cleanSso || !cleanSso.includes('@')) {
      throw new Error('Email SSO inválido.');
    }

    // 1. Existing user linked by verified Firebase UID or SSO email
    const linked = (cleanUid ? await this.getUserBySsoUid(cleanUid) : null) || (await this.getUserBySsoEmail(cleanSso));
    if (linked) {
      await this.driver.run(
        `UPDATE ${this.t.users} SET sso_uid = ?, sso_email = ?, avatar_url = ?, sso_provider = ? WHERE id = ?`,
        [
          cleanUid || linked.sso_uid || '',
          cleanSso,
          avatarUrl || linked.avatar_url || '',
          provider || 'account-services',
          linked.id,
        ]
      );
      return this.getUserById(linked.id);
    }

    // 2. Existing non-admin user whose primary mailbox email matches the SSO email
    const direct = await this.getUserWithPasswordByEmail(cleanSso);
    if (direct && direct.role !== 'admin') {
      return this.linkSsoToUser(direct.id, { ssoEmail: cleanSso, ssoUid: cleanUid, provider, avatarUrl });
    }

    // 3. Auto-provision a new NovaMail mailbox on the best public domain (prefer non-.local)
    const domains = (await this.listDomains()).map((d) => d.domain);
    const preferredDomain =
      domains.find((d) => !d.endsWith('.local')) || domains[0] || 'mail.local';
    const rawLocal = cleanSso
      .split('@')[0]
      .replace(/[^a-z0-9._-]/g, '.')
      .replace(/\.{2,}/g, '.')
      .replace(/^\.|\.$/g, '') || 'user';

    let candidateEmail = `${rawLocal}@${preferredDomain}`;
    let suffix = 1;
    while (await this.getUserWithPasswordByEmail(candidateEmail)) {
      suffix += 1;
      candidateEmail = `${rawLocal}${suffix}@${preferredDomain}`;
    }

    const displayName = (name || rawLocal).trim();
    const randomPass = crypto.randomBytes(24).toString('hex');
    const created = await this.createUser({
      email: candidateEmail,
      name: displayName,
      password: randomPass,
      role: 'user',
    });
    const linkedUser = await this.linkSsoToUser(created.id, {
      ssoEmail: cleanSso,
      ssoUid: cleanUid,
      provider,
      avatarUrl,
    });

    await this.insertEmail({
      userId: linkedUser.id,
      folder: 'inbox',
      category: 'primary',
      fromAddress: `sistema@${preferredDomain}`,
      fromName: 'NovaMail Studio',
      toAddresses: [linkedUser.email],
      recipientAddress: linkedUser.email,
      subject: `A tua caixa de email privada está pronta: ${linkedUser.email}`,
      textBody:
        `Olá ${displayName},\n\n` +
        `Entraste com Account Services (${cleanSso}) e a tua caixa de email isolada foi criada:\n` +
        `Endereço: ${linkedUser.email}\n\n` +
        `Apenas tu tens acesso aos emails recebidos e enviados nesta caixa.`,
      htmlBody:
        `<div style="font-family:sans-serif;padding:20px;max-width:540px">` +
        `<h2 style="color:#0f6cbd;margin-top:0">Bem-vindo ao NovaMail Studio</h2>` +
        `<p>Olá <strong>${displayName}</strong>, a tua caixa de email privada ligada ao Account Services está pronta:</p>` +
        `<div style="background:#f1f5f9;padding:14px;border-radius:10px;font-family:monospace;font-size:16px;font-weight:700">${linkedUser.email}</div>` +
        `<p style="color:#64748b;font-size:13px">Todos os emails enviados para este endereço (ou para <code>${rawLocal}+qualquercoisa@${preferredDomain}</code>) chegam apenas à tua caixa.</p>` +
        `</div>`,
      snippet: `O teu novo endereço privado: ${linkedUser.email}`,
      isImportant: true,
      isRead: false,
    });

    return linkedUser;
  }

  async listUsers() {
    return this.driver.all(
      `SELECT id, email, name, role, sso_uid, sso_email, avatar_url, created_at
       FROM ${this.t.users} ORDER BY id ASC`
    );
  }

  async createUser({ email, name, password, role = 'user' }) {
    const cleanEmail = normalizeAddress(email);
    const result = await this.driver.run(
      `INSERT INTO ${this.t.users} (email, name, password_hash, role, signature, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        cleanEmail,
        name.trim(),
        hashPassword(password),
        role,
        `Com os melhores cumprimentos,\n${name.trim()}`,
        Date.now(),
      ]
    );
    const userId = Number(result.lastInsertRowid);
    await this.ensureDefaultLabelsForUser(userId);
    return this.getUserById(userId);
  }

  async updateUserProfile(userId, { name, signature }) {
    const sets = [];
    const params = [];
    if (typeof name === 'string' && name.trim()) {
      sets.push('name = ?');
      params.push(name.trim());
    }
    if (typeof signature === 'string') {
      sets.push('signature = ?');
      params.push(signature);
    }
    if (sets.length > 0) {
      params.push(userId);
      await this.driver.run(`UPDATE ${this.t.users} SET ${sets.join(', ')} WHERE id = ?`, params);
    }
    return this.getUserById(userId);
  }

  // --- Domains ---
  async listDomains() {
    return this.driver.all(
      `SELECT d.id, d.domain, d.verified, d.catch_all_user_id, d.dkim_selector, d.dkim_public_key, d.created_at,
              u.email AS catch_all_email
       FROM ${this.t.domains} d
       LEFT JOIN ${this.t.users} u ON u.id = d.catch_all_user_id
       ORDER BY d.id ASC`
    );
  }

  async getDomain(domainName) {
    return this.driver.get(
      `SELECT * FROM ${this.t.domains} WHERE domain = ?`,
      [normalizeAddress(domainName)]
    );
  }

  async addDomain({ domain, catchAllUserId = null }) {
    const clean = normalizeAddress(domain);
    const { privateKey, publicKeyBase64 } = generateDkimKeyPair();
    const res = await this.driver.run(
      `INSERT INTO ${this.t.domains}
       (domain, verified, catch_all_user_id, dkim_selector, dkim_private_key, dkim_public_key, created_at)
       VALUES (?, 1, ?, 'novamail', ?, ?, ?)`,
      [clean, catchAllUserId, privateKey, publicKeyBase64, Date.now()]
    );
    return this.driver.get(`SELECT * FROM ${this.t.domains} WHERE id = ?`, [Number(res.lastInsertRowid)]);
  }

  async updateDomainCatchAll(domainId, catchAllUserId) {
    await this.driver.run(
      `UPDATE ${this.t.domains} SET catch_all_user_id = ? WHERE id = ?`,
      [catchAllUserId || null, domainId]
    );
  }

  async deleteDomain(domainId) {
    await this.driver.run(`DELETE FROM ${this.t.domains} WHERE id = ?`, [domainId]);
  }

  // --- Aliases ---
  async listAliasesForUser(userId) {
    return this.driver.all(
      `SELECT * FROM ${this.t.aliases} WHERE user_id = ? ORDER BY created_at DESC`,
      [userId]
    );
  }

  async createAlias({ address, userId, label = '' }) {
    const clean = normalizeAddress(address);
    const res = await this.driver.run(
      `INSERT INTO ${this.t.aliases} (address, user_id, label, created_at) VALUES (?, ?, ?, ?)`,
      [clean, userId, label.trim(), Date.now()]
    );
    return this.driver.get(`SELECT * FROM ${this.t.aliases} WHERE id = ?`, [Number(res.lastInsertRowid)]);
  }

  async deleteAlias(aliasId, userId) {
    return this.driver.run(
      `DELETE FROM ${this.t.aliases} WHERE id = ? AND user_id = ?`,
      [aliasId, userId]
    );
  }

  // --- Labels ---
  async listLabelsForUser(userId) {
    return this.driver.all(
      `SELECT * FROM ${this.t.labels} WHERE user_id = ? ORDER BY name ASC`,
      [userId]
    );
  }

  async createLabel({ userId, name, color = '#1a73e8' }) {
    const res = await this.driver.run(
      `INSERT INTO ${this.t.labels} (user_id, name, color, created_at) VALUES (?, ?, ?, ?)`,
      [userId, name.trim(), color, Date.now()]
    );
    return this.driver.get(`SELECT * FROM ${this.t.labels} WHERE id = ?`, [Number(res.lastInsertRowid)]);
  }

  async deleteLabel(labelId, userId) {
    return this.driver.run(
      `DELETE FROM ${this.t.labels} WHERE id = ? AND user_id = ?`,
      [labelId, userId]
    );
  }

  // --- Rules ---
  async listRulesForUser(userId) {
    return this.driver.all(
      `SELECT r.*, l.name AS label_name, l.color AS label_color
       FROM ${this.t.rules} r
       LEFT JOIN ${this.t.labels} l ON l.id = r.action_label_id
       WHERE r.user_id = ?
       ORDER BY r.created_at DESC`,
      [userId]
    );
  }

  async createRule({ userId, name, matchField, matchValue, actionFolder = null, actionLabelId = null, actionImportant = false }) {
    const res = await this.driver.run(
      `INSERT INTO ${this.t.rules}
       (user_id, name, match_field, match_value, action_folder, action_label_id, action_important, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [
        userId,
        name.trim(),
        matchField || 'any',
        matchValue.trim().toLowerCase(),
        actionFolder || null,
        actionLabelId || null,
        actionImportant ? 1 : 0,
        Date.now(),
      ]
    );
    return this.driver.get(`SELECT * FROM ${this.t.rules} WHERE id = ?`, [Number(res.lastInsertRowid)]);
  }

  async deleteRule(ruleId, userId) {
    return this.driver.run(
      `DELETE FROM ${this.t.rules} WHERE id = ? AND user_id = ?`,
      [ruleId, userId]
    );
  }

  async evaluateRulesForEmail(userId, { fromAddress, subject, textBody, recipientAddress }) {
    const rules = await this.driver.all(
      `SELECT * FROM ${this.t.rules} WHERE user_id = ? AND enabled = 1`,
      [userId]
    );
    let folderOverride = null;
    let isImportant = false;
    const labelIds = [];

    for (const rule of rules) {
      const needle = rule.match_value.toLowerCase();
      let haystack = '';
      if (rule.match_field === 'from') haystack = fromAddress.toLowerCase();
      else if (rule.match_field === 'subject') haystack = subject.toLowerCase();
      else if (rule.match_field === 'to') haystack = recipientAddress.toLowerCase();
      else haystack = `${fromAddress} ${subject} ${recipientAddress} ${textBody}`.toLowerCase();

      if (haystack.includes(needle)) {
        if (rule.action_folder) folderOverride = rule.action_folder;
        if (rule.action_label_id) labelIds.push(rule.action_label_id);
        if (rule.action_important) isImportant = true;
      }
    }
    return { folderOverride, isImportant, labelIds: [...new Set(labelIds)] };
  }

  // --- Contacts ---
  async upsertContact({ userId, email, name = '', notes = '' }) {
    const clean = normalizeAddress(email);
    if (!clean.includes('@')) return null;
    await this.driver.run(
      `INSERT INTO ${this.t.contacts} (user_id, email, name, notes, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, email) DO UPDATE SET
         name = CASE WHEN excluded.name != '' THEN excluded.name ELSE ${this.t.contacts}.name END,
         notes = CASE WHEN excluded.notes != '' THEN excluded.notes ELSE ${this.t.contacts}.notes END`,
      [userId, clean, name.trim(), notes.trim(), Date.now()]
    );
    return this.driver.get(
      `SELECT * FROM ${this.t.contacts} WHERE user_id = ? AND email = ?`,
      [userId, clean]
    );
  }

  async listContactsForUser(userId) {
    return this.driver.all(
      `SELECT * FROM ${this.t.contacts} WHERE user_id = ? ORDER BY name ASC, email ASC`,
      [userId]
    );
  }

  async deleteContact(contactId, userId) {
    return this.driver.run(
      `DELETE FROM ${this.t.contacts} WHERE id = ? AND user_id = ?`,
      [contactId, userId]
    );
  }

  // --- Recipient Resolution ---
  async resolveRecipient(rawAddress) {
    const clean = normalizeAddress(rawAddress);
    if (!clean.includes('@')) return null;
    const domainName = clean.split('@')[1];
    const domain = await this.getDomain(domainName);
    if (!domain) return null;

    const directUser = await this.driver.get(
      `SELECT id, email, name, role, signature FROM ${this.t.users} WHERE email = ?`,
      [clean]
    );
    if (directUser) return { user: directUser, via: 'direct', domain };

    const stripped = stripSubaddress(clean);
    if (stripped !== clean) {
      const subUser = await this.driver.get(
        `SELECT id, email, name, role, signature FROM ${this.t.users} WHERE email = ?`,
        [stripped]
      );
      if (subUser) return { user: subUser, via: 'subaddress', domain };
    }

    const aliasRow =
      (await this.driver.get(`SELECT user_id FROM ${this.t.aliases} WHERE address = ?`, [clean])) ||
      (await this.driver.get(`SELECT user_id FROM ${this.t.aliases} WHERE address = ?`, [stripped]));
    if (aliasRow) {
      const aliasUser = await this.getUserById(aliasRow.user_id);
      if (aliasUser) return { user: aliasUser, via: 'alias', domain };
    }

    if (domain.catch_all_user_id) {
      const catchUser = await this.getUserById(domain.catch_all_user_id);
      if (catchUser) return { user: catchUser, via: 'catch_all', domain };
    }

    return null;
  }

  // --- Emails ---
  async insertEmail({
    userId,
    folder = 'inbox',
    category = null,
    messageId = '',
    inReplyTo = '',
    fromAddress,
    fromName = '',
    toAddresses = [],
    ccAddresses = [],
    bccAddresses = [],
    recipientAddress = '',
    subject = '(Sem assunto)',
    textBody = '',
    htmlBody = '',
    snippet = '',
    otpCode = null,
    verificationUrl = null,
    authStatus = {},
    rawHeaders = '',
    labels = [],
    isRead = false,
    isStarred = false,
    isImportant = false,
    snoozedUntil = null,
    sizeBytes = 0,
    attachments = [],
    receivedAt = Date.now(),
  }) {
    const ruleResult =
      folder === 'inbox'
        ? await this.evaluateRulesForEmail(userId, {
            fromAddress,
            subject,
            textBody,
            recipientAddress,
          })
        : { folderOverride: null, isImportant: false, labelIds: [] };

    const finalFolder = ruleResult.folderOverride || folder;
    const finalLabels = [...new Set([...(labels || []), ...ruleResult.labelIds])];
    const finalImportant = Boolean(isImportant || ruleResult.isImportant || otpCode);
    const finalCategory =
      category ||
      classifyEmailCategory({
        fromAddress,
        subject,
        textBody,
        otpCode,
      });

    if (fromAddress && fromAddress.includes('@') && folder === 'inbox') {
      await this.upsertContact({ userId, email: fromAddress, name: fromName });
    }

    const res = await this.driver.run(
      `INSERT INTO ${this.t.emails} (
        user_id, folder, category, message_id, in_reply_to, from_address, from_name,
        to_addresses, cc_addresses, bcc_addresses, recipient_address, subject, text_body, html_body,
        snippet, otp_code, verification_url, auth_status, raw_headers, labels,
        is_read, is_starred, is_important, snoozed_until, size_bytes, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        finalFolder,
        finalCategory,
        messageId,
        inReplyTo,
        normalizeAddress(fromAddress),
        fromName || '',
        JSON.stringify(toAddresses),
        JSON.stringify(ccAddresses),
        JSON.stringify(bccAddresses),
        normalizeAddress(recipientAddress),
        subject || '(Sem assunto)',
        textBody || '',
        htmlBody || '',
        snippet || '',
        otpCode,
        verificationUrl,
        JSON.stringify(authStatus || {}),
        rawHeaders || '',
        JSON.stringify(finalLabels),
        isRead ? 1 : 0,
        isStarred ? 1 : 0,
        finalImportant ? 1 : 0,
        snoozedUntil || null,
        sizeBytes || Buffer.byteLength(textBody + htmlBody, 'utf8'),
        receivedAt,
      ]
    );

    const emailId = Number(res.lastInsertRowid);
    if (attachments && attachments.length > 0) {
      for (const att of attachments) {
        const buf = Buffer.isBuffer(att.content) ? att.content : Buffer.from(att.content || '');
        const storedContent = this.driverName === 'd1' ? `__b64__:${buf.toString('base64')}` : buf;
        await this.driver.run(
          `INSERT INTO ${this.t.attachments} (email_id, filename, content_type, size_bytes, content)
           VALUES (?, ?, ?, ?, ?)`,
          [
            emailId,
            att.filename || 'anexo.bin',
            att.contentType || 'application/octet-stream',
            buf.length,
            storedContent,
          ]
        );
      }
    }

    return this.getEmailById(emailId, userId);
  }

  async wakeExpiredSnoozed(userId) {
    await this.driver.run(
      `UPDATE ${this.t.emails}
       SET folder = 'inbox', snoozed_until = NULL, is_read = 0
       WHERE user_id = ? AND folder = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= ?`,
      [userId, Date.now()]
    );
  }

  async listEmails({
    userId,
    folder = 'inbox',
    category = '',
    labelId = null,
    query = '',
    filter = '',
    sort = 'newest',
    limit = 80,
    offset = 0,
  }) {
    await this.wakeExpiredSnoozed(userId);
    const params = [userId];
    let sql = `
      SELECT id, user_id, folder, category, message_id, from_address, from_name, to_addresses,
             recipient_address, subject, snippet, otp_code, verification_url, labels,
             is_read, is_starred, is_important, is_pinned, snoozed_until, size_bytes, received_at,
             (SELECT COUNT(*) FROM ${this.t.attachments} a WHERE a.email_id = ${this.t.emails}.id) AS attachment_count
      FROM ${this.t.emails}
      WHERE user_id = ?
    `;

    if (folder === 'starred') {
      sql += ` AND is_starred = 1 AND folder != 'trash'`;
    } else if (folder === 'important') {
      sql += ` AND is_important = 1 AND folder NOT IN ('trash', 'spam')`;
    } else if (folder === 'all') {
      sql += ` AND folder NOT IN ('trash', 'spam')`;
    } else if (folder) {
      sql += ` AND folder = ?`;
      params.push(folder);
    }

    if (folder === 'inbox' && category && ['primary', 'updates', 'promotions', 'social'].includes(category)) {
      sql += ` AND category = ?`;
      params.push(category);
    }

    if (labelId) {
      sql += ` AND labels LIKE ?`;
      params.push(`%${Number(labelId)}%`);
    }

    if (filter === 'unread') {
      sql += ` AND is_read = 0`;
    } else if (filter === 'otp') {
      sql += ` AND otp_code IS NOT NULL`;
    } else if (filter === 'attachments') {
      sql += ` AND (SELECT COUNT(*) FROM ${this.t.attachments} a WHERE a.email_id = ${this.t.emails}.id) > 0`;
    }

    if (query && query.trim()) {
      const like = `%${query.trim()}%`;
      sql += ` AND (subject LIKE ? OR from_address LIKE ? OR from_name LIKE ? OR text_body LIKE ? OR recipient_address LIKE ? OR otp_code LIKE ?)`;
      params.push(like, like, like, like, like, like);
    }

    sql += sort === 'oldest' ? ` ORDER BY is_pinned DESC, received_at ASC` : ` ORDER BY is_pinned DESC, received_at DESC`;
    sql += ` LIMIT ? OFFSET ?`;
    params.push(Number(limit), Number(offset));

    const rows = await this.driver.all(sql, params);
    return rows.map((row) => ({
      ...row,
      to_addresses: safeJsonParse(row.to_addresses, []),
      labels: safeJsonParse(row.labels, []),
      is_read: Boolean(row.is_read),
      is_starred: Boolean(row.is_starred),
      is_important: Boolean(row.is_important),
      is_pinned: Boolean(row.is_pinned),
    }));
  }

  async getFolderCounts(userId) {
    await this.wakeExpiredSnoozed(userId);
    const t = this.t.emails;
    const [
      unreadRow,
      totalByFolder,
      starredRow,
      importantRow,
      allRow,
      categoryUnread,
      storageStats,
    ] = await Promise.all([
      this.driver.get(
        `SELECT COUNT(*) AS count FROM ${t} WHERE user_id = ? AND folder = 'inbox' AND is_read = 0`,
        [userId]
      ),
      this.driver.all(
        `SELECT folder, COUNT(*) AS count FROM ${t} WHERE user_id = ? GROUP BY folder`,
        [userId]
      ),
      this.driver.get(
        `SELECT COUNT(*) AS count FROM ${t} WHERE user_id = ? AND is_starred = 1 AND folder != 'trash'`,
        [userId]
      ),
      this.driver.get(
        `SELECT COUNT(*) AS count FROM ${t} WHERE user_id = ? AND is_important = 1 AND folder NOT IN ('trash','spam')`,
        [userId]
      ),
      this.driver.get(
        `SELECT COUNT(*) AS count FROM ${t} WHERE user_id = ? AND folder NOT IN ('trash','spam')`,
        [userId]
      ),
      this.driver.all(
        `SELECT category, COUNT(*) AS count FROM ${t} WHERE user_id = ? AND folder = 'inbox' AND is_read = 0 GROUP BY category`,
        [userId]
      ),
      this.driver.get(
        `SELECT COUNT(*) AS totalEmails, COALESCE(SUM(size_bytes), 0) AS totalBytes FROM ${t} WHERE user_id = ?`,
        [userId]
      ),
    ]);

    const counts = {
      inbox: 0,
      sent: 0,
      drafts: 0,
      snoozed: 0,
      archive: 0,
      spam: 0,
      trash: 0,
      starred: Number(starredRow?.count || 0),
      important: Number(importantRow?.count || 0),
      all: Number(allRow?.count || 0),
      unreadInbox: Number(unreadRow?.count || 0),
      totalEmails: Number(storageStats?.totalEmails || 0),
      totalBytes: Number(storageStats?.totalBytes || 0),
      categories: { primary: 0, updates: 0, promotions: 0, social: 0 },
    };
    for (const row of totalByFolder) {
      counts[row.folder] = Number(row.count || 0);
    }
    for (const row of categoryUnread) {
      counts.categories[row.category] = Number(row.count || 0);
    }
    return counts;
  }

  async getEmailById(emailId, userId) {
    const row = await this.driver.get(
      `SELECT * FROM ${this.t.emails} WHERE id = ? AND user_id = ?`,
      [emailId, userId]
    );
    if (!row) return null;

    const attachments = await this.driver.all(
      `SELECT id, filename, content_type, size_bytes FROM ${this.t.attachments} WHERE email_id = ?`,
      [emailId]
    );

    return {
      ...row,
      to_addresses: safeJsonParse(row.to_addresses, []),
      cc_addresses: safeJsonParse(row.cc_addresses, []),
      bcc_addresses: safeJsonParse(row.bcc_addresses, []),
      auth_status: safeJsonParse(row.auth_status, {}),
      labels: safeJsonParse(row.labels, []),
      is_read: Boolean(row.is_read),
      is_starred: Boolean(row.is_starred),
      is_important: Boolean(row.is_important),
      is_pinned: Boolean(row.is_pinned),
      attachments,
    };
  }

  async getAttachment(attachmentId, userId) {
    const row = await this.driver.get(
      `SELECT a.* FROM ${this.t.attachments} a
       JOIN ${this.t.emails} e ON e.id = a.email_id
       WHERE a.id = ? AND e.user_id = ?`,
      [attachmentId, userId]
    );
    if (!row) return null;
    if (typeof row.content === 'string' && row.content.startsWith('__b64__:')) {
      return { ...row, content: Buffer.from(row.content.slice(8), 'base64') };
    }
    return { ...row, content: Buffer.from(row.content || '') };
  }

  async updateEmailFlags(emailId, userId, { isRead, isStarred, isImportant, isPinned, folder, snoozedUntil, labels, category }) {
    const sets = [];
    const params = [];
    if (typeof isRead === 'boolean') {
      sets.push('is_read = ?');
      params.push(isRead ? 1 : 0);
    }
    if (typeof isStarred === 'boolean') {
      sets.push('is_starred = ?');
      params.push(isStarred ? 1 : 0);
    }
    if (typeof isImportant === 'boolean') {
      sets.push('is_important = ?');
      params.push(isImportant ? 1 : 0);
    }
    if (typeof isPinned === 'boolean') {
      sets.push('is_pinned = ?');
      params.push(isPinned ? 1 : 0);
    }
    if (folder && ['inbox', 'sent', 'drafts', 'snoozed', 'archive', 'spam', 'trash'].includes(folder)) {
      sets.push('folder = ?');
      params.push(folder);
      if (folder !== 'snoozed') {
        sets.push('snoozed_until = NULL');
      }
    }
    if (snoozedUntil !== undefined) {
      sets.push('snoozed_until = ?');
      params.push(snoozedUntil);
      if (snoozedUntil) {
        sets.push("folder = 'snoozed'");
      }
    }
    if (Array.isArray(labels)) {
      sets.push('labels = ?');
      params.push(JSON.stringify(labels.map(Number).filter(Boolean)));
    }
    if (category && ['primary', 'updates', 'promotions', 'social'].includes(category)) {
      sets.push('category = ?');
      params.push(category);
    }
    if (sets.length === 0) return this.getEmailById(emailId, userId);
    params.push(emailId, userId);
    await this.driver.run(
      `UPDATE ${this.t.emails} SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
      params
    );
    return this.getEmailById(emailId, userId);
  }

  async saveDraft(userId, { draftId = null, to = [], cc = [], bcc = [], subject = '', textBody = '', htmlBody = '' }) {
    const snippet = (textBody || htmlBody.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 140);
    if (draftId) {
      const existing = await this.getEmailById(draftId, userId);
      if (existing && existing.folder === 'drafts') {
        await this.driver.run(
          `UPDATE ${this.t.emails} SET to_addresses = ?, cc_addresses = ?, bcc_addresses = ?,
           subject = ?, text_body = ?, html_body = ?, snippet = ?, received_at = ?
           WHERE id = ? AND user_id = ?`,
          [
            JSON.stringify(to),
            JSON.stringify(cc),
            JSON.stringify(bcc),
            subject || '(Sem assunto)',
            textBody || '',
            htmlBody || '',
            snippet,
            Date.now(),
            draftId,
            userId,
          ]
        );
        return this.getEmailById(draftId, userId);
      }
    }
    const user = await this.getUserById(userId);
    return this.insertEmail({
      userId,
      folder: 'drafts',
      fromAddress: user.email,
      fromName: user.name,
      toAddresses: to,
      ccAddresses: cc,
      bccAddresses: bcc,
      subject: subject || '(Sem assunto)',
      textBody,
      htmlBody,
      snippet,
      isRead: true,
    });
  }

  async bulkUpdateEmails(userId, ids = [], action, value = null) {
    const cleanIds = ids.map(Number).filter(Boolean);
    if (cleanIds.length === 0) return;
    for (const id of cleanIds) {
      if (action === 'markRead') await this.updateEmailFlags(id, userId, { isRead: true });
      else if (action === 'markUnread') await this.updateEmailFlags(id, userId, { isRead: false });
      else if (action === 'star') await this.updateEmailFlags(id, userId, { isStarred: true });
      else if (action === 'pin') await this.updateEmailFlags(id, userId, { isPinned: true });
      else if (action === 'unpin') await this.updateEmailFlags(id, userId, { isPinned: false });
      else if (action === 'archive') await this.updateEmailFlags(id, userId, { folder: 'archive' });
      else if (action === 'spam') await this.updateEmailFlags(id, userId, { folder: 'spam' });
      else if (action === 'trash') {
        const em = await this.getEmailById(id, userId);
        if (em?.folder === 'trash') await this.deleteEmailPermanently(id, userId);
        else await this.updateEmailFlags(id, userId, { folder: 'trash' });
      } else if (action === 'move' && value) {
        await this.updateEmailFlags(id, userId, { folder: String(value) });
      } else if (action === 'addLabel' && value) {
        const em = await this.getEmailById(id, userId);
        if (em) {
          const next = [...new Set([...(em.labels || []), Number(value)])];
          await this.updateEmailFlags(id, userId, { labels: next });
        }
      }
    }
  }

  async markAllRead(userId, folder = 'inbox') {
    await this.driver.run(
      `UPDATE ${this.t.emails} SET is_read = 1 WHERE user_id = ? AND folder = ? AND is_read = 0`,
      [userId, folder]
    );
  }

  async deleteEmailPermanently(emailId, userId) {
    return this.driver.run(
      `DELETE FROM ${this.t.emails} WHERE id = ? AND user_id = ?`,
      [emailId, userId]
    );
  }

  // --- Global Admin Audit Log ---
  async recordAuditLog({
    direction = 'inbound',
    fromAddress,
    fromName = '',
    toAddresses = [],
    recipientAddress = '',
    senderUserId = null,
    recipientUserId = null,
    subject = '(Sem assunto)',
    snippet = '',
    textBody = '',
    htmlBody = '',
    otpCode = null,
    source = '',
    createdAt = Date.now(),
  }) {
    const res = await this.driver.run(
      `INSERT INTO ${this.t.audit} (
        direction, from_address, from_name, to_addresses, recipient_address,
        sender_user_id, recipient_user_id, subject, snippet, text_body,
        html_body, otp_code, source, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        direction,
        normalizeAddress(fromAddress),
        fromName || '',
        JSON.stringify(toAddresses || []),
        normalizeAddress(recipientAddress),
        senderUserId || null,
        recipientUserId || null,
        subject || '(Sem assunto)',
        snippet || '',
        textBody || '',
        htmlBody || '',
        otpCode || null,
        source || '',
        createdAt,
      ]
    );
    return Number(res.lastInsertRowid);
  }

  async listAuditLogs({ query = '', direction = '', limit = 100, offset = 0 } = {}) {
    const params = [];
    let sql = `
      SELECT m.*, su.email AS sender_account, ru.email AS recipient_account
      FROM ${this.t.audit} m
      LEFT JOIN ${this.t.users} su ON su.id = m.sender_user_id
      LEFT JOIN ${this.t.users} ru ON ru.id = m.recipient_user_id
      WHERE 1=1
    `;
    if (direction && ['internal', 'inbound', 'outbound'].includes(direction)) {
      sql += ` AND m.direction = ?`;
      params.push(direction);
    }
    if (query && query.trim()) {
      const like = `%${query.trim()}%`;
      sql += ` AND (m.subject LIKE ? OR m.from_address LIKE ? OR m.recipient_address LIKE ? OR m.text_body LIKE ?)`;
      params.push(like, like, like, like);
    }
    sql += ` ORDER BY m.created_at DESC LIMIT ? OFFSET ?`;
    params.push(Number(limit), Number(offset));
    const rows = await this.driver.all(sql, params);
    return rows.map((row) => ({
      ...row,
      to_addresses: safeJsonParse(row.to_addresses, []),
    }));
  }

  async getAuditLogById(id) {
    const row = await this.driver.get(
      `SELECT m.*, su.email AS sender_account, ru.email AS recipient_account
       FROM ${this.t.audit} m
       LEFT JOIN ${this.t.users} su ON su.id = m.sender_user_id
       LEFT JOIN ${this.t.users} ru ON ru.id = m.recipient_user_id
       WHERE m.id = ?`,
      [Number(id)]
    );
    if (!row) return null;
    return {
      ...row,
      to_addresses: safeJsonParse(row.to_addresses, []),
    };
  }
}

function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}
