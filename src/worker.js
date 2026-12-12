import crypto from 'node:crypto';
import PostalMime from 'postal-mime';
import {
  D1_TABLES,
  MailDatabaseCore,
  classifyEmailCategory,
  normalizeAddress,
} from './db-core.js';
import {
  parseCookies,
  signSessionToken,
  verifyFirebaseIdToken,
  verifyPassword,
  verifySessionToken,
} from './auth.js';
import { buildSnippet, extractVerificationInfo } from './otp.js';

const COOKIE_NAME = 'novamail_session';
const SESSION_TTL_SEC = 60 * 60 * 24 * 14;
let lastKvAutoSyncAt = 0;

class WorkerD1Driver {
  constructor(d1) {
    this.db = d1;
  }

  async exec(sql) {
    const statements = String(sql || '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => this.db.prepare(s));
    if (statements.length) {
      await this.db.batch(statements);
    }
  }

  async batch(statements) {
    if (!statements.length) return [];
    const prepared = statements.map((st) => {
      const p = (st.params || []).map((v) => (v === undefined ? null : v));
      return p.length ? this.db.prepare(st.sql).bind(...p) : this.db.prepare(st.sql);
    });
    return this.db.batch(prepared);
  }

  async run(sql, params = []) {
    const cleanParams = params.map((v) => (v === undefined ? null : v));
    const stmt = cleanParams.length ? this.db.prepare(sql).bind(...cleanParams) : this.db.prepare(sql);
    const res = await stmt.run();
    return {
      lastInsertRowid: Number(res.meta?.last_row_id || 0),
      changes: Number(res.meta?.changes || 0),
    };
  }

  async get(sql, params = []) {
    const cleanParams = params.map((v) => (v === undefined ? null : v));
    const stmt = cleanParams.length ? this.db.prepare(sql).bind(...cleanParams) : this.db.prepare(sql);
    return (await stmt.first()) ?? null;
  }

  async all(sql, params = []) {
    const cleanParams = params.map((v) => (v === undefined ? null : v));
    const stmt = cleanParams.length ? this.db.prepare(sql).bind(...cleanParams) : this.db.prepare(sql);
    const res = await stmt.all();
    return Array.isArray(res?.results) ? res.results : [];
  }
}

function getWorkerConfig(env) {
  return {
    defaultDomain: String(env.DEFAULT_DOMAIN || 'naile.dpdns.org').toLowerCase(),
    sessionSecret: String(env.SESSION_SECRET || env.WEBHOOK_SECRET || 'novamail-worker-session-key'),
    webhookSecret: String(env.WEBHOOK_SECRET || ''),
    firebaseProjectId: String(env.FIREBASE_PROJECT_ID || 'account-services-3e9da'),
    outboundMode: String(env.OUTBOUND_MODE || 'local').toLowerCase(),
    relay: {
      host: String(env.RELAY_HOST || ''),
      port: Number(env.RELAY_PORT || 587),
      secure: String(env.RELAY_SECURE || 'false') === 'true',
      user: String(env.RELAY_USER || ''),
      pass: String(env.RELAY_PASS || ''),
    },
    adminEmail: String(env.ADMIN_EMAIL || 'admin@naile.dpdns.org').toLowerCase(),
    adminPassword: String(env.ADMIN_PASSWORD || 'admin1234'),
    adminName: String(env.ADMIN_NAME || 'Administrador'),
    allowPublicSignup: String(env.ALLOW_PUBLIC_SIGNUP || 'true').toLowerCase() !== 'false',
    defaultCatchAll: String(env.DEFAULT_CATCH_ALL || 'true').toLowerCase() !== 'false',
    cfPullUrl: String(env.CF_PULL_URL || '').trim().replace(/\/+$/, ''),
  };
}

function safeTimingEqual(a = '', b = '') {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function buildCookieHeader(token, requestUrl) {
  const isHttps = requestUrl.protocol === 'https:';
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SEC}`,
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

function clearCookieHeader() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

function parseRecipientList(raw) {
  if (Array.isArray(raw)) return raw.map(normalizeAddress).filter((a) => a.includes('@'));
  return String(raw || '')
    .split(/[,;]+/)
    .map(normalizeAddress)
    .filter((addr) => addr.includes('@'));
}

async function ingestRawMime({
  db,
  rawArrayBuffer,
  envelopeRecipients = [],
  envelopeFrom = '',
  source = 'cloudflare-worker',
  authStatus = {},
}) {
  const parser = new PostalMime();
  const parsed = await parser.parse(rawArrayBuffer);

  const fromAddress = normalizeAddress(parsed.from?.address || envelopeFrom || 'unknown@unknown');
  const fromName = parsed.from?.name || '';
  const toAddresses = (parsed.to || []).map((a) => normalizeAddress(a.address || '')).filter(Boolean);
  const ccAddresses = (parsed.cc || []).map((a) => normalizeAddress(a.address || '')).filter(Boolean);

  const candidateRecipients =
    envelopeRecipients.length > 0
      ? [...new Set(envelopeRecipients.map(normalizeAddress).filter(Boolean))]
      : [...new Set([...toAddresses, ...ccAddresses])];

  const subject = parsed.subject || '(Sem assunto)';
  const textBody = parsed.text || '';
  const htmlBody = typeof parsed.html === 'string' ? parsed.html : '';
  const snippet = buildSnippet(textBody, htmlBody);
  const { otpCode, verificationUrl } = extractVerificationInfo({
    subject,
    text: textBody,
    html: htmlBody,
  });

  const attachments = (parsed.attachments || []).map((att) => ({
    filename: att.filename || 'anexo.bin',
    contentType: att.mimeType || 'application/octet-stream',
    content: att.content instanceof ArrayBuffer
      ? Buffer.from(att.content)
      : Buffer.from(att.content || ''),
  }));

  const rawHeaders = Array.isArray(parsed.headers)
    ? parsed.headers.map((h) => `${h.key}: ${h.value}`).join('\n')
    : '';

  const delivered = [];
  const seenUserIds = new Set();

  for (const rcpt of candidateRecipients) {
    const resolved = await db.resolveRecipient(rcpt);
    if (!resolved) continue;
    if (seenUserIds.has(resolved.user.id)) continue;
    seenUserIds.add(resolved.user.id);

    const saved = await db.insertEmail({
      userId: resolved.user.id,
      folder: 'inbox',
      messageId: parsed.messageId || '',
      inReplyTo: parsed.inReplyTo || '',
      fromAddress,
      fromName,
      toAddresses: toAddresses.length ? toAddresses : [rcpt],
      ccAddresses,
      recipientAddress: rcpt,
      subject,
      textBody,
      htmlBody,
      snippet,
      otpCode,
      verificationUrl,
      authStatus: { source, ...authStatus, matchedVia: resolved.via },
      rawHeaders,
      isRead: false,
      sizeBytes: rawArrayBuffer.byteLength || 0,
      attachments,
      receivedAt: parsed.date ? new Date(parsed.date).getTime() || Date.now() : Date.now(),
    });

    await db.recordAuditLog({
      direction: 'inbound',
      fromAddress,
      fromName,
      toAddresses: toAddresses.length ? toAddresses : [rcpt],
      recipientAddress: rcpt,
      recipientUserId: resolved.user.id,
      subject,
      snippet,
      textBody,
      htmlBody,
      otpCode,
      source,
      createdAt: saved.received_at,
    });

    delivered.push({ userId: resolved.user.id, recipient: rcpt, emailId: saved.id, otpCode });
  }

  return { delivered, subject, otpCode };
}

async function syncQueueFromCloudflare({ db, env, config }) {
  let ingestedCount = 0;

  // 1. Direct KV queue drain if MAIL_QUEUE binding is present
  if (env.MAIL_QUEUE) {
    const list = await env.MAIL_QUEUE.list({ prefix: 'mail:', limit: 25 });
    for (const k of list.keys) {
      const item = await env.MAIL_QUEUE.get(k.name, 'json');
      if (!item?.rawBase64) continue;
      const rawBuf = Buffer.from(item.rawBase64, 'base64');
      await ingestRawMime({
        db,
        rawArrayBuffer: rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength),
        envelopeRecipients: item.to ? [normalizeAddress(item.to)] : [],
        envelopeFrom: item.from ? normalizeAddress(item.from) : '',
        source: 'cloudflare-kv',
        authStatus: { cloudflareWorker: true },
      });
      await env.MAIL_QUEUE.delete(k.name);
      ingestedCount += 1;
    }
    return { running: true, ingestedCount, mode: 'kv-direct', lastSyncAt: Date.now(), lastError: null };
  }

  // 2. HTTP /pull fallback from cf_pull_url
  const settings = await db.getSettings();
  const pullUrl = (settings.cf_pull_url || config.cfPullUrl || '').trim().replace(/\/+$/, '');
  if (!pullUrl || !config.webhookSecret) {
    return { running: false, ingestedCount: 0, mode: 'none', lastSyncAt: null, lastError: null };
  }

  const pullRes = await fetch(`${pullUrl}/pull`, {
    headers: { 'X-Webhook-Secret': config.webhookSecret },
  });
  if (!pullRes.ok) {
    throw new Error(`HTTP ${pullRes.status} ao consultar ${pullUrl}/pull`);
  }
  const data = await pullRes.json();
  const items = Array.isArray(data.items) ? data.items : [];
  const ackIds = [];
  for (const item of items) {
    if (!item.rawBase64) continue;
    const rawBuf = Buffer.from(item.rawBase64, 'base64');
    await ingestRawMime({
      db,
      rawArrayBuffer: rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength),
      envelopeRecipients: item.to ? [normalizeAddress(item.to)] : [],
      envelopeFrom: item.from ? normalizeAddress(item.from) : '',
      source: 'cloudflare-pull',
      authStatus: { cloudflareWorker: true },
    });
    ackIds.push(item.id);
    ingestedCount += 1;
  }
  if (ackIds.length > 0) {
    await fetch(`${pullUrl}/ack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Secret': config.webhookSecret,
      },
      body: JSON.stringify({ ids: ackIds }),
    });
  }
  return { running: true, ingestedCount, mode: 'http-pull', lastSyncAt: Date.now(), lastError: null };
}

async function sendHttpRelay({ settings, from, toList, subject, text, html }) {
  const host = String(settings.relay_host || '').toLowerCase();
  const apiKey = String(settings.relay_pass || '').trim();
  if (!apiKey) {
    throw new Error('Para envio externo a partir da Cloudflare, cola a API Key da Resend ou Brevo no campo Pass/API Key das definições.');
  }

  if (host.includes('resend')) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: toList,
        subject,
        text: text || undefined,
        html: html || undefined,
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Resend HTTP ${res.status}: ${errText}`);
    }
    return 'sent-via-resend';
  }

  if (host.includes('brevo') || host.includes('sendinblue')) {
    const senderMatch = from.match(/^(?:"?([^"]*)"?\s*)?<([^>]+)>$/);
    const senderName = senderMatch?.[1] || 'NovaMail';
    const senderEmail = senderMatch?.[2] || from;
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sender: { name: senderName, email: senderEmail },
        to: toList.map((email) => ({ email })),
        subject,
        textContent: text || undefined,
        htmlContent: html || undefined,
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Brevo HTTP ${res.status}: ${errText}`);
    }
    return 'sent-via-brevo';
  }

  throw new Error('No modo Cloudflare Worker, define RELAY_HOST com "resend" ou "brevo" e coloca a respetiva API Key.');
}

async function getSignedInAccounts(db, userIds) {
  const users = (await Promise.all((userIds || []).map((id) => db.getUserById(id)))).filter(Boolean);
  return Promise.all(
    users.map(async (u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      sso_uid: u.sso_uid || '',
      sso_email: u.sso_email || '',
      avatar_url: u.avatar_url || '',
      unreadInbox: (await db.getFolderCounts(u.id)).unreadInbox,
    }))
  );
}

async function getSessionContext(request, db, config) {
  const cookies = parseCookies(request.headers.get('cookie') || '');
  const session = verifySessionToken(cookies[COOKIE_NAME], config.sessionSecret);
  if (!session || !session.userId) {
    return { user: null, sessionUserIds: [] };
  }
  const rawIds = Array.isArray(session.userIds) ? session.userIds : [session.userId];
  const validIds = [];
  for (const id of rawIds) {
    const num = Number(id);
    if (num && !validIds.includes(num) && (await db.getUserById(num))) {
      validIds.push(num);
    }
  }
  const user = (await db.getUserById(Number(session.userId))) || null;
  if (user && !validIds.includes(user.id)) {
    validIds.unshift(user.id);
  }
  return { user, sessionUserIds: validIds };
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

export default {
  async email(message, env, _ctx) {
    const config = getWorkerConfig(env);
    const db = new MailDatabaseCore({
      driver: new WorkerD1Driver(env.DB),
      driverName: 'd1',
      tables: D1_TABLES,
      config,
    });
    await db.init();

    const rawArrayBuffer = await new Response(message.raw).arrayBuffer();
    const res = await ingestRawMime({
      db,
      rawArrayBuffer,
      envelopeRecipients: message.to ? [message.to] : [],
      envelopeFrom: message.from || '',
      source: 'cloudflare-email-routing',
      authStatus: { cloudflareEmailRouting: true },
    });

    if (res.delivered.length === 0) {
      message.setReject(`550 Mailbox unavailable: ${message.to}`);
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (!path.startsWith('/api/')) {
      if (env.ASSETS) {
        const assetRes = await env.ASSETS.fetch(request);
        if (assetRes.status !== 404 || path.includes('.')) {
          return assetRes;
        }
        return env.ASSETS.fetch(new Request(new URL('/index.html', url.origin), request));
      }
      return new Response('NovaMail Assets not configured', { status: 404 });
    }

    if (!env.DB) {
      return json({ error: 'Binding D1 env.DB não configurado.' }, 503);
    }

    const config = getWorkerConfig(env);
    const db = new MailDatabaseCore({
      driver: new WorkerD1Driver(env.DB),
      driverName: 'd1',
      tables: D1_TABLES,
      config,
    });
    await db.init();
    if (config.cfPullUrl) {
      const settings = await db.getSettings();
      if (!settings.cf_pull_url) {
        await db.setSetting('cf_pull_url', config.cfPullUrl);
      }
    }

    // Health & public config
    if (path === '/api/health' && request.method === 'GET') {
      return json({
        ok: true,
        dbDriver: 'd1-worker',
        smtp: { running: false, port: 2525, error: 'Cloudflare Workers HTTP + Email Routing' },
        domains: (await db.listDomains()).map((d) => d.domain),
        cloudflare: { running: true, mode: env.MAIL_QUEUE ? 'kv-direct' : 'pull' },
      });
    }

    if (path === '/api/public-config' && request.method === 'GET') {
      const domains = (await db.listDomains()).map((d) => d.domain);
      return json({
        allowPublicSignup: config.allowPublicSignup,
        domains,
        defaultDomain: domains[0] || config.defaultDomain,
      });
    }

    // Webhook inbound
    if (path === '/api/inbound' && request.method === 'POST') {
      const authHeader = request.headers.get('authorization') || '';
      const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const headerSecret = request.headers.get('x-webhook-secret') || bearerToken || '';
      if (!config.webhookSecret || !safeTimingEqual(headerSecret, config.webhookSecret)) {
        return json({ error: 'Webhook secret inválido.' }, 401);
      }
      try {
        const contentType = (request.headers.get('content-type') || '').toLowerCase();
        let rawBuf;
        let envelopeRecipients = [];
        let envelopeFrom = '';
        let source = 'webhook';

        if (contentType.includes('application/json')) {
          const body = await readJsonBody(request);
          if (body.rawBase64) rawBuf = Buffer.from(body.rawBase64, 'base64');
          else if (body.raw) rawBuf = Buffer.from(body.raw, 'utf8');
          else return json({ error: 'Envia "raw" ou "rawBase64" no payload.' }, 400);
          envelopeRecipients = Array.isArray(body.to)
            ? body.to.map(normalizeAddress).filter(Boolean)
            : body.to
            ? [normalizeAddress(body.to)]
            : [];
          envelopeFrom = normalizeAddress(body.from || '');
          if (body.source) source = String(body.source);
        } else {
          rawBuf = Buffer.from(await request.arrayBuffer());
          const toHeader = request.headers.get('x-envelope-to') || url.searchParams.get('to') || '';
          envelopeRecipients = String(toHeader).split(',').map(normalizeAddress).filter(Boolean);
          envelopeFrom = normalizeAddress(request.headers.get('x-envelope-from') || url.searchParams.get('from') || '');
        }

        const result = await ingestRawMime({
          db,
          rawArrayBuffer: rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength),
          envelopeRecipients,
          envelopeFrom,
          source,
          authStatus: { webhookVerified: true },
        });
        if (result.delivered.length === 0) {
          return json({ error: 'Nenhum destinatário local correspondeu a este email.', recipients: envelopeRecipients }, 404);
        }
        return json({ ok: true, delivered: result.delivered, otpCode: result.otpCode }, 201);
      } catch (err) {
        return json({ error: err.message || 'Erro ao ingerir email.' }, 500);
      }
    }

    const sessionCtx = await getSessionContext(request, db, config);

    const issueCookieForUser = async (targetUserId) => {
      const mergedIds = [...new Set([...(sessionCtx.sessionUserIds || []), Number(targetUserId)])];
      const token = signSessionToken({ userId: Number(targetUserId), userIds: mergedIds }, config.sessionSecret);
      return {
        mergedIds,
        cookie: buildCookieHeader(token, url),
      };
    };

    // Auth routes (unauthenticated allowed)
    if (path === '/api/auth/login' && request.method === 'POST') {
      const { email, password } = await readJsonBody(request);
      if (!email || !password) return json({ error: 'Indica o email e a palavra-passe.' }, 400);
      const user = await db.getUserWithPasswordByEmail(email);
      if (!user || !verifyPassword(password, user.password_hash)) {
        return json({ error: 'Email ou palavra-passe incorretos.' }, 401);
      }
      const { mergedIds, cookie } = await issueCookieForUser(user.id);
      return json(
        {
          user: await db.getUserById(user.id),
          accounts: await getSignedInAccounts(db, mergedIds),
          counts: await db.getFolderCounts(user.id),
        },
        200,
        { 'Set-Cookie': cookie }
      );
    }

    if (path === '/api/auth/register' && request.method === 'POST') {
      if (!config.allowPublicSignup) {
        return json({ error: 'O registo público está desativado pelo administrador.' }, 403);
      }
      const { localPart, domain, email: rawEmail, name, password } = await readJsonBody(request);
      const targetDomain = normalizeAddress(domain || config.defaultDomain);
      const email = rawEmail ? normalizeAddress(rawEmail) : `${normalizeAddress(localPart)}@${targetDomain}`;
      if (!email || !email.includes('@') || !name || !password || password.length < 6) {
        return json({ error: 'Preenche o nome, endereço válido e palavra-passe (mínimo 6 caracteres).' }, 400);
      }
      const emailDomain = email.split('@')[1];
      if (!(await db.getDomain(emailDomain))) {
        return json({ error: `O domínio "${emailDomain}" não está registado neste servidor.` }, 400);
      }
      if (!/^[a-z0-9._-]+$/.test(email.split('@')[0])) {
        return json({ error: 'O nome de email só pode conter letras minúsculas, números, ponto, hífen e underscore.' }, 400);
      }
      if (await db.getUserWithPasswordByEmail(email)) {
        return json({ error: 'Esse endereço de email já existe.' }, 409);
      }
      const user = await db.createUser({ email, name, password, role: 'user' });
      const { mergedIds, cookie } = await issueCookieForUser(user.id);
      return json(
        {
          user,
          accounts: await getSignedInAccounts(db, mergedIds),
          counts: await db.getFolderCounts(user.id),
        },
        201,
        { 'Set-Cookie': cookie }
      );
    }

    if (path === '/api/auth/sso' && request.method === 'POST') {
      try {
        const { ssoToken, user: rawUser, firebaseIdToken: topFirebaseToken, linkExisting } = await readJsonBody(request);
        let ssoPayload = null;
        if (ssoToken) {
          try {
            const decoded = JSON.parse(Buffer.from(String(ssoToken), 'base64').toString('utf8'));
            if (decoded && decoded.v === 1 && decoded.email && (!decoded.exp || decoded.exp > Date.now())) {
              ssoPayload = decoded;
            }
          } catch {
            return json({ error: 'Token SSO inválido.' }, 400);
          }
        }
        const sourceUser = ssoPayload || rawUser;
        const firebaseToken = topFirebaseToken || rawUser?.firebaseIdToken || ssoPayload?.firebaseIdToken || '';
        let verifiedClaims = null;
        if (firebaseToken) {
          try {
            verifiedClaims = await verifyFirebaseIdToken(firebaseToken, config.firebaseProjectId);
          } catch (err) {
            return json({ error: `Falha ao validar token Firebase: ${err.message}` }, 401);
          }
        }
        const effectiveEmail = verifiedClaims?.email || sourceUser?.email;
        if (!effectiveEmail || !String(effectiveEmail).includes('@')) {
          return json({ error: 'Dados de utilizador Account Services inválidos.' }, 400);
        }
        const ssoInfo = {
          ssoEmail: normalizeAddress(effectiveEmail),
          ssoUid: String(verifiedClaims?.sub || sourceUser?.uid || ''),
          name: String(sourceUser?.name || verifiedClaims?.name || effectiveEmail.split('@')[0]),
          provider: String(sourceUser?.provider || 'account-services'),
          avatarUrl: typeof sourceUser?.picture === 'string' ? sourceUser.picture : '',
        };
        const user =
          linkExisting && sessionCtx.user
            ? await db.linkSsoToUser(sessionCtx.user.id, ssoInfo)
            : await db.findOrCreateSsoUser(ssoInfo);
        const { mergedIds, cookie } = await issueCookieForUser(user.id);
        return json(
          {
            user,
            accounts: await getSignedInAccounts(db, mergedIds),
            counts: await db.getFolderCounts(user.id),
          },
          200,
          { 'Set-Cookie': cookie }
        );
      } catch (err) {
        return json({ error: err.message || 'Erro na autenticação Account Services.' }, 400);
      }
    }

    if (path === '/api/auth/logout' && request.method === 'POST') {
      const body = await readJsonBody(request);
      if (body.all || !sessionCtx.user) {
        return json({ ok: true, remainingUserId: null }, 200, { 'Set-Cookie': clearCookieHeader() });
      }
      const removeId = Number(body.userId || sessionCtx.user.id);
      const remaining = (sessionCtx.sessionUserIds || []).filter((id) => id !== removeId);
      if (remaining.length === 0) {
        return json({ ok: true, remainingUserId: null }, 200, { 'Set-Cookie': clearCookieHeader() });
      }
      const nextActiveId = removeId === sessionCtx.user.id ? remaining[0] : sessionCtx.user.id;
      const token = signSessionToken({ userId: nextActiveId, userIds: remaining }, config.sessionSecret);
      return json(
        {
          ok: true,
          remainingUserId: nextActiveId,
          accounts: await getSignedInAccounts(db, remaining),
        },
        200,
        { 'Set-Cookie': buildCookieHeader(token, url) }
      );
    }

    // Authenticated routes below
    if (!sessionCtx.user) {
      return json({ error: 'Sessão expirada ou não iniciada.' }, 401);
    }
    const reqUser = sessionCtx.user;

    if (path === '/api/auth/switch' && request.method === 'POST') {
      const { userId } = await readJsonBody(request);
      const targetId = Number(userId);
      if (!sessionCtx.sessionUserIds.includes(targetId)) {
        return json({ error: 'Conta não autenticada nesta sessão.' }, 403);
      }
      const { mergedIds, cookie } = await issueCookieForUser(targetId);
      return json(
        {
          user: await db.getUserById(targetId),
          accounts: await getSignedInAccounts(db, mergedIds),
          counts: await db.getFolderCounts(targetId),
        },
        200,
        { 'Set-Cookie': cookie }
      );
    }

    if (path === '/api/auth/sso/unlink' && request.method === 'POST') {
      const user = await db.unlinkSsoFromUser(reqUser.id);
      return json({ user });
    }

    if (path === '/api/auth/me' && request.method === 'GET') {
      // Opportunistically drain KV queue once every 20s when user opens app
      if (Date.now() - lastKvAutoSyncAt > 20000) {
        lastKvAutoSyncAt = Date.now();
        try { await syncQueueFromCloudflare({ db, env, config }); } catch {}
      }
      const [accounts, counts, aliases, labels, contacts, rules, domains] = await Promise.all([
        getSignedInAccounts(db, sessionCtx.sessionUserIds),
        db.getFolderCounts(reqUser.id),
        db.listAliasesForUser(reqUser.id),
        db.listLabelsForUser(reqUser.id),
        db.listContactsForUser(reqUser.id),
        db.listRulesForUser(reqUser.id),
        db.listDomains(),
      ]);
      return json({
        user: reqUser,
        accounts,
        counts,
        aliases,
        labels,
        contacts,
        rules,
        domains: domains.map((d) => d.domain),
      });
    }

    if (path === '/api/auth/profile' && request.method === 'PATCH') {
      const updated = await db.updateUserProfile(reqUser.id, await readJsonBody(request));
      return json({ user: updated });
    }

    if (path === '/api/events' && request.method === 'GET') {
      const body = `retry: 35000\n\nevent: connected\ndata: ${JSON.stringify({ userId: reqUser.id })}\n\n`;
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
        },
      });
    }

    if (path === '/api/emails/sync' && request.method === 'POST') {
      try {
        lastKvAutoSyncAt = Date.now();
        const cfPull = await syncQueueFromCloudflare({ db, env, config });
        return json({ ok: true, cfPull, counts: await db.getFolderCounts(reqUser.id) });
      } catch (err) {
        return json({ ok: false, error: err.message, counts: await db.getFolderCounts(reqUser.id) }, 500);
      }
    }

    if (path === '/api/emails' && request.method === 'GET') {
      const folder = String(url.searchParams.get('folder') || 'inbox');
      if (folder === 'inbox' && Date.now() - lastKvAutoSyncAt > 20000) {
        lastKvAutoSyncAt = Date.now();
        try { await syncQueueFromCloudflare({ db, env, config }); } catch {}
      }
      const category = String(url.searchParams.get('category') || '');
      const labelId = url.searchParams.get('labelId') ? Number(url.searchParams.get('labelId')) : null;
      const filter = String(url.searchParams.get('filter') || '');
      const sort = String(url.searchParams.get('sort') || 'newest');
      const query = String(url.searchParams.get('q') || '');
      const limit = Math.min(Number(url.searchParams.get('limit') || 80), 150);
      const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);

      const [emails, counts] = await Promise.all([
        db.listEmails({ userId: reqUser.id, folder, category, labelId, filter, sort, query, limit, offset }),
        db.getFolderCounts(reqUser.id),
      ]);
      return json({ emails, counts });
    }

    if (path === '/api/emails/bulk' && request.method === 'POST') {
      const { ids, action, value } = await readJsonBody(request);
      if (!Array.isArray(ids) || !action) return json({ error: 'Indica ids e action.' }, 400);
      await db.bulkUpdateEmails(reqUser.id, ids, action, value);
      return json({ ok: true, counts: await db.getFolderCounts(reqUser.id) });
    }

    if (path === '/api/emails/mark-all-read' && request.method === 'POST') {
      const { folder } = await readJsonBody(request);
      await db.markAllRead(reqUser.id, String(folder || 'inbox'));
      return json({ ok: true, counts: await db.getFolderCounts(reqUser.id) });
    }

    if (path === '/api/drafts' && request.method === 'POST') {
      const { draftId, to = [], cc = [], bcc = [], subject = '', textBody = '', htmlBody = '' } = await readJsonBody(request);
      const splitList = (v) => (Array.isArray(v) ? v : String(v).split(/[,;]+/).map(normalizeAddress).filter(Boolean));
      const draft = await db.saveDraft(reqUser.id, {
        draftId: draftId ? Number(draftId) : null,
        to: splitList(to),
        cc: splitList(cc),
        bcc: splitList(bcc),
        subject,
        textBody,
        htmlBody,
      });
      return json({ draft, counts: await db.getFolderCounts(reqUser.id) }, 201);
    }

    if (path === '/api/emails/send' && request.method === 'POST') {
      try {
        const { to, cc = '', bcc = '', subject = '(Sem assunto)', text = '', html = '', inReplyTo = '', attachments = [], draftId = null } =
          await readJsonBody(request);
        const toList = parseRecipientList(to);
        const ccList = parseRecipientList(cc);
        const bccList = parseRecipientList(bcc);
        if (toList.length === 0) return json({ error: 'Indica pelo menos um destinatário válido.' }, 400);

        const parsedAttachments = (attachments || []).map((att) => ({
          filename: att.filename || 'anexo.bin',
          contentType: att.contentType || 'application/octet-stream',
          content: Buffer.from(att.contentBase64 || '', 'base64'),
        }));

        const allRecipients = [...new Set([...toList, ...ccList, ...bccList])];
        const senderDomainName = reqUser.email.split('@')[1];
        const messageId = `<${crypto.randomUUID()}@${senderDomainName}>`;
        const settings = await db.getSettings();
        const outboundMode = (settings.outbound_mode || 'local').toLowerCase();
        const deliveryResults = [];
        const externalRecipients = [];

        for (const rcpt of allRecipients) {
          await db.upsertContact({ userId: reqUser.id, email: rcpt });
          const resolved = await db.resolveRecipient(rcpt);
          if (resolved) {
            await db.insertEmail({
              userId: resolved.user.id,
              folder: 'inbox',
              messageId,
              inReplyTo,
              fromAddress: reqUser.email,
              fromName: reqUser.name,
              toAddresses: toList,
              ccAddresses: ccList,
              recipientAddress: rcpt,
              subject,
              textBody: text,
              htmlBody: html,
              snippet: buildSnippet(text, html),
              attachments: parsedAttachments,
              authStatus: { source: 'local-delivery', matchedVia: resolved.via },
              isRead: false,
            });
            await db.recordAuditLog({
              direction: 'internal',
              fromAddress: reqUser.email,
              fromName: reqUser.name,
              toAddresses: toList,
              recipientAddress: rcpt,
              senderUserId: reqUser.id,
              recipientUserId: resolved.user.id,
              subject,
              snippet: buildSnippet(text, html),
              textBody: text,
              htmlBody: html,
              source: 'local-delivery',
            });
            deliveryResults.push({ recipient: rcpt, status: 'delivered-local' });
          } else {
            externalRecipients.push(rcpt);
          }
        }

        if (externalRecipients.length > 0) {
          if (outboundMode === 'relay') {
            const modeStatus = await sendHttpRelay({
              settings,
              from: `"${reqUser.name}" <${reqUser.email}>`,
              toList: externalRecipients,
              subject,
              text,
              html,
            });
            for (const rcpt of externalRecipients) {
              deliveryResults.push({ recipient: rcpt, status: modeStatus });
            }
          } else {
            for (const rcpt of externalRecipients) {
              deliveryResults.push({ recipient: rcpt, status: 'simulated-local-only' });
            }
          }
          for (const rcpt of externalRecipients) {
            await db.recordAuditLog({
              direction: 'outbound',
              fromAddress: reqUser.email,
              fromName: reqUser.name,
              toAddresses: toList,
              recipientAddress: rcpt,
              senderUserId: reqUser.id,
              subject,
              snippet: buildSnippet(text, html),
              textBody: text,
              htmlBody: html,
              source: `outbound-${outboundMode}`,
            });
          }
        }

        if (draftId) {
          await db.deleteEmailPermanently(Number(draftId), reqUser.id);
        }

        const sentEmail = await db.insertEmail({
          userId: reqUser.id,
          folder: 'sent',
          messageId,
          inReplyTo,
          fromAddress: reqUser.email,
          fromName: reqUser.name,
          toAddresses: toList,
          ccAddresses: ccList,
          bccAddresses: bccList,
          recipientAddress: toList[0],
          subject,
          textBody: text,
          htmlBody: html,
          snippet: buildSnippet(text, html),
          attachments: parsedAttachments,
          authStatus: { outboundMode, deliveryResults },
          isRead: true,
        });

        return json({ sentEmail, deliveryResults, outboundMode, counts: await db.getFolderCounts(reqUser.id) }, 201);
      } catch (err) {
        return json({ error: err.message || 'Erro ao enviar email.' }, 400);
      }
    }

    if (path === '/api/emails/simulate-otp' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const targetAddress = normalizeAddress(body?.to || reqUser.email);
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const rawEmail = [
        `From: "Anthropic (Claude)" <no-reply@mail.anthropic.com>`,
        `To: <${targetAddress}>`,
        `Subject: Your Claude verification code is ${code}`,
        `Message-ID: <sim-${Date.now()}@mail.anthropic.com>`,
        `Date: ${new Date().toUTCString()}`,
        `MIME-Version: 1.0`,
        `Content-Type: text/html; charset=utf-8`,
        ``,
        `<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:24px">`,
        `<h2 style="margin-top:0;color:#111827">Sign in to Claude</h2>`,
        `<p>Use the verification code below to complete your sign in:</p>`,
        `<div style="font-size:32px;font-weight:700;letter-spacing:6px;background:#f3f4f6;padding:16px;border-radius:8px;text-align:center;margin:16px 0">${code}</div>`,
        `<p>Or click the magic link: <a href="https://claude.ai/magic-link?token=demo-${code}">Verify your email</a></p>`,
        `</div>`,
      ].join('\r\n');
      const rawBuf = Buffer.from(rawEmail, 'utf8');
      const result = await ingestRawMime({
        db,
        rawArrayBuffer: rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength),
        envelopeRecipients: [targetAddress],
        envelopeFrom: 'no-reply@mail.anthropic.com',
        source: 'local-simulator',
        authStatus: { spf: 'simulated', dkim: 'simulated' },
      });
      if (result.delivered.length === 0) {
        return json({ error: `O endereço ${targetAddress} não resolve para nenhuma caixa local.` }, 400);
      }
      return json({ ok: true, code, delivered: result.delivered }, 201);
    }

    const emailMatch = path.match(/^\/api\/emails\/(\d+)$/);
    if (emailMatch) {
      const emailId = Number(emailMatch[1]);
      if (request.method === 'GET') {
        let email = await db.getEmailById(emailId, reqUser.id);
        if (!email) return json({ error: 'Email não encontrado.' }, 404);
        if (!email.is_read && url.searchParams.get('markRead') !== 'false') {
          email = await db.updateEmailFlags(emailId, reqUser.id, { isRead: true });
        }
        return json({ email, counts: await db.getFolderCounts(reqUser.id) });
      }
      if (request.method === 'PATCH') {
        const existing = await db.getEmailById(emailId, reqUser.id);
        if (!existing) return json({ error: 'Email não encontrado.' }, 404);
        const body = await readJsonBody(request);
        const updated = await db.updateEmailFlags(emailId, reqUser.id, body);
        return json({ email: updated, counts: await db.getFolderCounts(reqUser.id) });
      }
      if (request.method === 'DELETE') {
        const existing = await db.getEmailById(emailId, reqUser.id);
        if (!existing) return json({ error: 'Email não encontrado.' }, 404);
        if (existing.folder === 'trash' || existing.folder === 'drafts' || url.searchParams.get('permanent') === 'true') {
          await db.deleteEmailPermanently(emailId, reqUser.id);
          return json({ deleted: true, counts: await db.getFolderCounts(reqUser.id) });
        }
        const moved = await db.updateEmailFlags(emailId, reqUser.id, { folder: 'trash' });
        return json({ email: moved, counts: await db.getFolderCounts(reqUser.id) });
      }
    }

    const attMatch = path.match(/^\/api\/attachments\/(\d+)$/);
    if (attMatch && request.method === 'GET') {
      const att = await db.getAttachment(Number(attMatch[1]), reqUser.id);
      if (!att) return json({ error: 'Anexo não encontrado.' }, 404);
      return new Response(att.content, {
        status: 200,
        headers: {
          'Content-Type': att.content_type || 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${String(att.filename).replace(/"/g, '')}"`,
        },
      });
    }

    // Labels, Rules, Contacts, Aliases
    if (path === '/api/labels' && request.method === 'GET') return json({ labels: await db.listLabelsForUser(reqUser.id) });
    if (path === '/api/labels' && request.method === 'POST') {
      const { name, color } = await readJsonBody(request);
      if (!name || !name.trim()) return json({ error: 'Indica o nome do marcador.' }, 400);
      try {
        return json({ label: await db.createLabel({ userId: reqUser.id, name, color: color || '#1a73e8' }) }, 201);
      } catch {
        return json({ error: 'Já existe um marcador com esse nome.' }, 409);
      }
    }
    const lblMatch = path.match(/^\/api\/labels\/(\d+)$/);
    if (lblMatch && request.method === 'DELETE') {
      await db.deleteLabel(Number(lblMatch[1]), reqUser.id);
      return json({ ok: true });
    }

    if (path === '/api/rules' && request.method === 'GET') return json({ rules: await db.listRulesForUser(reqUser.id) });
    if (path === '/api/rules' && request.method === 'POST') {
      const { name, matchField, matchValue, actionFolder, actionLabelId, actionImportant } = await readJsonBody(request);
      if (!name || !matchValue) return json({ error: 'Indica o nome da regra e o texto a corresponder.' }, 400);
      const rule = await db.createRule({
        userId: reqUser.id,
        name,
        matchField,
        matchValue,
        actionFolder,
        actionLabelId: actionLabelId ? Number(actionLabelId) : null,
        actionImportant: Boolean(actionImportant),
      });
      return json({ rule }, 201);
    }
    const ruleMatch = path.match(/^\/api\/rules\/(\d+)$/);
    if (ruleMatch && request.method === 'DELETE') {
      await db.deleteRule(Number(ruleMatch[1]), reqUser.id);
      return json({ ok: true });
    }

    if (path === '/api/contacts' && request.method === 'GET') return json({ contacts: await db.listContactsForUser(reqUser.id) });
    if (path === '/api/contacts' && request.method === 'POST') {
      const { email, name, notes } = await readJsonBody(request);
      if (!email || !email.includes('@')) return json({ error: 'Email inválido.' }, 400);
      return json({ contact: await db.upsertContact({ userId: reqUser.id, email, name: name || '', notes: notes || '' }) }, 201);
    }
    const contactMatch = path.match(/^\/api\/contacts\/(\d+)$/);
    if (contactMatch && request.method === 'DELETE') {
      await db.deleteContact(Number(contactMatch[1]), reqUser.id);
      return json({ ok: true });
    }

    if (path === '/api/aliases' && request.method === 'GET') return json({ aliases: await db.listAliasesForUser(reqUser.id) });
    if (path === '/api/aliases' && request.method === 'POST') {
      const { localPart, domain, label } = await readJsonBody(request);
      const cleanLocal = normalizeAddress(localPart || '');
      const cleanDomain = normalizeAddress(domain || config.defaultDomain);
      if (!/^[a-z0-9._+-]+$/.test(cleanLocal)) {
        return json({ error: 'Alias inválido. Usa apenas letras minúsculas, números, ponto, hífen ou underscore.' }, 400);
      }
      if (!(await db.getDomain(cleanDomain))) {
        return json({ error: `Domínio "${cleanDomain}" não encontrado.` }, 400);
      }
      const address = `${cleanLocal}@${cleanDomain}`;
      if (await db.getUserWithPasswordByEmail(address)) {
        return json({ error: 'Já existe uma conta principal com esse endereço.' }, 409);
      }
      try {
        return json({ alias: await db.createAlias({ address, userId: reqUser.id, label: label || '' }) }, 201);
      } catch {
        return json({ error: 'Esse alias já existe.' }, 409);
      }
    }
    const aliasMatch = path.match(/^\/api\/aliases\/(\d+)$/);
    if (aliasMatch && request.method === 'DELETE') {
      const res = await db.deleteAlias(Number(aliasMatch[1]), reqUser.id);
      if (res.changes === 0) return json({ error: 'Alias não encontrado.' }, 404);
      return json({ ok: true });
    }

    // Admin routes
    if (path.startsWith('/api/admin/')) {
      if (reqUser.role !== 'admin') {
        return json({ error: 'Apenas administradores podem aceder a esta área.' }, 403);
      }
      if (path === '/api/admin/overview' && request.method === 'GET') {
        const [domainsRaw, settings, users] = await Promise.all([db.listDomains(), db.getSettings(), db.listUsers()]);
        const domains = domainsRaw.map((d) => ({
          ...d,
          dnsRecords: [
            { type: 'MX', name: '@', value: 'route1.mx.cloudflare.net', priority: 10, note: 'Cloudflare Email Routing ativo' },
            { type: 'TXT', name: '@', value: 'v=spf1 include:_spf.mx.cloudflare.net ~all', note: 'SPF Cloudflare Email Routing' },
            { type: 'TXT', name: `${d.dkim_selector}._domainkey`, value: `v=DKIM1; k=rsa; p=${d.dkim_public_key}`, note: 'DKIM NovaMail' },
          ],
        }));
        return json({
          domains,
          users,
          dbDriver: 'd1-worker',
          smtp: { running: false, port: 2525, error: 'Cloudflare Workers HTTPS + Email Routing' },
          cloudflare: { quickTunnel: { running: true, url: url.origin, error: null }, tokenTunnel: { running: false, connected: false } },
          cfPull: { running: Boolean(env.MAIL_QUEUE || settings.cf_pull_url), url: settings.cf_pull_url || config.cfPullUrl || '' },
          hasTunnelToken: false,
          webhookSecretConfigured: Boolean(config.webhookSecret),
          settings: {
            ...settings,
            relay_pass: settings.relay_pass ? '••••••••' : '',
            has_relay_pass: Boolean(settings.relay_pass),
          },
        });
      }
      if (path === '/api/admin/audit' && request.method === 'GET') {
        const [logs, users] = await Promise.all([
          db.listAuditLogs({
            query: String(url.searchParams.get('q') || ''),
            direction: String(url.searchParams.get('direction') || ''),
            limit: Math.min(Number(url.searchParams.get('limit') || 100), 250),
            offset: Math.max(Number(url.searchParams.get('offset') || 0), 0),
          }),
          db.listUsers(),
        ]);
        return json({ logs, users });
      }
      const auditMatch = path.match(/^\/api\/admin\/audit\/(\d+)$/);
      if (auditMatch && request.method === 'GET') {
        const entry = await db.getAuditLogById(Number(auditMatch[1]));
        if (!entry) return json({ error: 'Registo não encontrado.' }, 404);
        return json({ entry });
      }
      if (path === '/api/admin/cloudflare/pull-url' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const pullUrl = String(body?.url || '').trim().replace(/\/+$/, '');
        if (pullUrl && !/^https:\/\/.+/i.test(pullUrl)) {
          return json({ error: 'Indica um URL HTTPS válido do teu Cloudflare Worker.' }, 400);
        }
        await db.setSetting('cf_pull_url', pullUrl);
        return json({ cfPull: { running: Boolean(pullUrl || env.MAIL_QUEUE), url: pullUrl } });
      }
      if (path === '/api/admin/domains' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const domain = normalizeAddress(body?.domain || '');
        const catchAllUserId = body?.catchAllUserId ? Number(body.catchAllUserId) : reqUser.id;
        if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
          return json({ error: 'Domínio inválido.' }, 400);
        }
        if (await db.getDomain(domain)) return json({ error: 'Esse domínio já está configurado.' }, 409);
        return json({ domain: await db.addDomain({ domain, catchAllUserId }) }, 201);
      }
      const domMatch = path.match(/^\/api\/admin\/domains\/(\d+)$/);
      if (domMatch && request.method === 'PATCH') {
        const body = await readJsonBody(request);
        await db.updateDomainCatchAll(Number(domMatch[1]), body?.catchAllUserId ? Number(body.catchAllUserId) : null);
        return json({ ok: true });
      }
      if (domMatch && request.method === 'DELETE') {
        const domains = await db.listDomains();
        if (domains.length <= 1) return json({ error: 'Deves manter pelo menos 1 domínio ativo.' }, 400);
        await db.deleteDomain(Number(domMatch[1]));
        return json({ ok: true });
      }
      if (path === '/api/admin/users' && request.method === 'POST') {
        const { email, name, password, role } = await readJsonBody(request);
        const clean = normalizeAddress(email || '');
        if (!clean.includes('@') || !name || !password || password.length < 6) {
          return json({ error: 'Dados inválidos para criar utilizador.' }, 400);
        }
        const dom = clean.split('@')[1];
        if (!(await db.getDomain(dom))) return json({ error: `Adiciona primeiro o domínio "${dom}".` }, 400);
        if (await db.getUserWithPasswordByEmail(clean)) return json({ error: 'Esse utilizador já existe.' }, 409);
        return json({ user: await db.createUser({ email: clean, name, password, role: role === 'admin' ? 'admin' : 'user' }) }, 201);
      }
      if (path === '/api/admin/settings' && request.method === 'POST') {
        const body = await readJsonBody(request);
        const allowed = ['outbound_mode', 'relay_host', 'relay_port', 'relay_secure', 'relay_user', 'relay_pass'];
        for (const key of allowed) {
          if (key in body) {
            if (key === 'relay_pass' && body[key] === '••••••••') continue;
            await db.setSetting(key, body[key]);
          }
        }
        return json({ ok: true });
      }
    }

    return json({ error: 'Rota não encontrada.' }, 404);
  },
};
