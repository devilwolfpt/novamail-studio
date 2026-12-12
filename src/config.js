import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Loads key=value pairs from a .env file into process.env without overriding
 * variables already set in the process environment.
 */
export function loadEnvFile(envPath = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

loadEnvFile();

function toBool(val, fallback) {
  if (val === undefined || val === '') return fallback;
  return String(val).toLowerCase() === 'true' || String(val) === '1';
}

export function getConfig() {
  const accountServicesDbUrl = (process.env.ACCOUNT_SERVICES_DB_URL || '').trim().replace(/\/$/, '');
  const accountServicesDbSecret = (process.env.ACCOUNT_SERVICES_DB_SECRET || '').trim();
  const inferredDriver = accountServicesDbUrl && accountServicesDbSecret ? 'd1' : 'sqlite';
  return {
    webPort: Number(process.env.PORT || process.env.WEB_PORT || 3000),
    webHost: process.env.WEB_HOST || '0.0.0.0',
    smtpPort: Number(process.env.SMTP_PORT || 2525),
    smtpHost: process.env.SMTP_HOST || '0.0.0.0',
    disableSmtpServer: toBool(process.env.DISABLE_SMTP_SERVER, Boolean(process.env.RENDER)),
    defaultDomain: (process.env.DEFAULT_DOMAIN || 'mail.local').toLowerCase(),
    sessionSecret:
      process.env.SESSION_SECRET || crypto.createHash('sha256').update(process.cwd()).digest('hex'),
    webhookSecret: process.env.WEBHOOK_SECRET || 'dev-webhook-secret',
    dbDriver: (process.env.DB_DRIVER || inferredDriver).toLowerCase(),
    dbPath: path.resolve(process.cwd(), process.env.DB_PATH || './data/novamail.db'),
    accountServicesDbUrl,
    accountServicesDbSecret,
    firebaseProjectId: (process.env.FIREBASE_PROJECT_ID || 'account-services-3e9da').trim(),
    outboundMode: (process.env.OUTBOUND_MODE || 'local').toLowerCase(),
    relay: {
      host: process.env.RELAY_HOST || '',
      port: Number(process.env.RELAY_PORT || 587),
      secure: toBool(process.env.RELAY_SECURE, false),
      user: process.env.RELAY_USER || '',
      pass: process.env.RELAY_PASS || '',
    },
    adminEmail: (process.env.ADMIN_EMAIL || 'admin@mail.local').toLowerCase(),
    adminPassword: process.env.ADMIN_PASSWORD || 'admin1234',
    adminName: process.env.ADMIN_NAME || 'Administrador',
    allowPublicSignup: toBool(process.env.ALLOW_PUBLIC_SIGNUP, true),
    defaultCatchAll: toBool(process.env.DEFAULT_CATCH_ALL, true),
  };
}
