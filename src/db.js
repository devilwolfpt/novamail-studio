import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  D1_TABLES,
  MailDatabaseCore,
  SQLITE_TABLES,
  classifyEmailCategory,
  generateDkimKeyPair,
  normalizeAddress,
  stripSubaddress,
} from './db-core.js';

export { classifyEmailCategory, generateDkimKeyPair, normalizeAddress, stripSubaddress };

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

export class MailDatabase extends MailDatabaseCore {
  constructor(dbPathOrOptions, config = null) {
    if (typeof dbPathOrOptions === 'object' && dbPathOrOptions !== null && dbPathOrOptions.driver === 'd1') {
      super({
        driver: new RemoteD1Driver({
          url: dbPathOrOptions.url,
          secret: dbPathOrOptions.secret,
          fetcher: dbPathOrOptions.fetcher || fetch,
        }),
        driverName: 'd1',
        tables: D1_TABLES,
        config,
      });
    } else {
      const dbPath =
        typeof dbPathOrOptions === 'string'
          ? dbPathOrOptions
          : dbPathOrOptions?.dbPath || './data/novamail.db';
      super({
        driver: new SqliteDriver(dbPath),
        driverName: 'sqlite',
        tables: SQLITE_TABLES,
        config,
      });
    }
  }
}
