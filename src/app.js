import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  clearSessionCookie,
  getSessionFromRequest,
  setSessionCookie,
  signSessionToken,
  verifyFirebaseIdToken,
  verifyPassword,
} from './auth.js';
import { normalizeAddress } from './db.js';
import { ingestRawEmail } from './ingest.js';
import { sendOutboundEmail } from './mailer.js';
import { mailEvents } from './events.js';
import { cloudflareManager } from './cloudflare.js';
import { cfPoller } from './cf-poller.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

function safeTimingEqual(a = '', b = '') {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createApp({ db, config, smtpStatus = { running: false, port: config.smtpPort } }) {
  const app = express();

  app.set('trust proxy', 1);

  app.use(
    '/api/inbound',
    express.raw({ type: ['message/rfc822', 'application/octet-stream', 'text/plain'], limit: '25mb' })
  );
  app.use(express.json({ limit: '25mb' }));

  async function attachUser(req, _res, next) {
    const session = getSessionFromRequest(req, config.sessionSecret);
    if (session && session.userId) {
      const rawIds = Array.isArray(session.userIds) ? session.userIds : [session.userId];
      const validIds = [];
      for (const id of rawIds) {
        const num = Number(id);
        if (num && !validIds.includes(num) && (await db.getUserById(num))) {
          validIds.push(num);
        }
      }
      req.sessionUserIds = validIds;
      req.user = (await db.getUserById(Number(session.userId))) || null;
      if (req.user && !req.sessionUserIds.includes(req.user.id)) {
        req.sessionUserIds.unshift(req.user.id);
      }
    } else {
      req.sessionUserIds = [];
      req.user = null;
    }
    next();
  }

  async function getSignedInAccounts(userIds) {
    const users = await Promise.all((userIds || []).map((id) => db.getUserById(id)));
    const valid = users.filter(Boolean);
    return Promise.all(
      valid.map(async (u) => ({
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

  function issueMultiAccountSession(req, res, targetUserId) {
    const mergedIds = [...new Set([...(req.sessionUserIds || []), Number(targetUserId)])];
    const token = signSessionToken(
      { userId: Number(targetUserId), userIds: mergedIds },
      config.sessionSecret
    );
    setSessionCookie(res, token, req);
    return mergedIds;
  }

  function requireAuth(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: 'Sessão expirada ou não iniciada.' });
    }
    next();
  }

  function requireAdmin(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: 'Não autenticado.' });
    }
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Apenas administradores podem aceder a esta área.' });
    }
    next();
  }

  app.use('/api', attachUser);

  // --- Public & Health ---
  app.get('/api/health', async (_req, res) => {
    res.json({
      ok: true,
      dbDriver: db.driverName,
      smtp: smtpStatus,
      domains: (await db.listDomains()).map((d) => d.domain),
      cloudflare: cloudflareManager.getStatus().quickTunnel,
    });
  });

  app.get('/api/public-config', async (_req, res) => {
    const domains = (await db.listDomains()).map((d) => d.domain);
    res.json({
      allowPublicSignup: config.allowPublicSignup,
      domains,
      defaultDomain: domains[0] || config.defaultDomain,
    });
  });

  // --- Auth Endpoints ---
  app.post('/api/auth/login', async (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Indica o email e a palavra-passe.' });
    }
    const user = await db.getUserWithPasswordByEmail(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Email ou palavra-passe incorretos.' });
    }
    const mergedIds = issueMultiAccountSession(req, res, user.id);
    res.json({
      user: await db.getUserById(user.id),
      accounts: await getSignedInAccounts(mergedIds),
      counts: await db.getFolderCounts(user.id),
    });
  });

  app.post('/api/auth/register', async (req, res) => {
    if (!config.allowPublicSignup) {
      return res.status(403).json({ error: 'O registo público está desativado pelo administrador.' });
    }
    const { localPart, domain, email: rawEmail, name, password } = req.body || {};
    const targetDomain = normalizeAddress(domain || config.defaultDomain);
    const email = rawEmail
      ? normalizeAddress(rawEmail)
      : `${normalizeAddress(localPart)}@${targetDomain}`;

    if (!email || !email.includes('@') || !name || !password || password.length < 6) {
      return res.status(400).json({
        error: 'Preenche o nome, endereço válido e palavra-passe (mínimo 6 caracteres).',
      });
    }

    const emailDomain = email.split('@')[1];
    const domainRecord = await db.getDomain(emailDomain);
    if (!domainRecord) {
      return res.status(400).json({
        error: `O domínio "${emailDomain}" não está registado neste servidor.`,
      });
    }

    const local = email.split('@')[0];
    if (!/^[a-z0-9._-]+$/.test(local)) {
      return res.status(400).json({
        error: 'O nome de email só pode conter letras minúsculas, números, ponto, hífen e underscore.',
      });
    }

    if (await db.getUserWithPasswordByEmail(email)) {
      return res.status(409).json({ error: 'Esse endereço de email já existe.' });
    }

    const user = await db.createUser({ email, name, password, role: 'user' });
    const mergedIds = issueMultiAccountSession(req, res, user.id);
    res.status(201).json({
      user,
      accounts: await getSignedInAccounts(mergedIds),
      counts: await db.getFolderCounts(user.id),
    });
  });

  app.post('/api/auth/sso', async (req, res) => {
    try {
      const { ssoToken, user: rawUser, firebaseIdToken: topFirebaseToken, linkExisting } = req.body || {};
      let ssoPayload = null;

      if (ssoToken) {
        try {
          const decoded = JSON.parse(Buffer.from(String(ssoToken), 'base64').toString('utf8'));
          if (decoded && decoded.v === 1 && decoded.email && (!decoded.exp || decoded.exp > Date.now())) {
            ssoPayload = decoded;
          }
        } catch {
          return res.status(400).json({ error: 'Token SSO inválido.' });
        }
      }

      const sourceUser = ssoPayload || rawUser;
      const firebaseToken = topFirebaseToken || rawUser?.firebaseIdToken || ssoPayload?.firebaseIdToken || '';
      let verifiedClaims = null;
      if (firebaseToken) {
        try {
          verifiedClaims = await verifyFirebaseIdToken(firebaseToken, config.firebaseProjectId);
        } catch (err) {
          return res.status(401).json({ error: `Falha ao validar token Firebase: ${err.message}` });
        }
      }

      const effectiveEmail = verifiedClaims?.email || sourceUser?.email;
      if (!effectiveEmail || !String(effectiveEmail).includes('@')) {
        return res.status(400).json({ error: 'Dados de utilizador Account Services inválidos.' });
      }

      const ssoInfo = {
        ssoEmail: normalizeAddress(effectiveEmail),
        ssoUid: String(verifiedClaims?.sub || sourceUser?.uid || ''),
        name: String(sourceUser?.name || verifiedClaims?.name || effectiveEmail.split('@')[0]),
        provider: String(sourceUser?.provider || 'account-services'),
        avatarUrl: typeof sourceUser?.picture === 'string' ? sourceUser.picture : '',
      };

      let user;
      if (linkExisting && req.user) {
        user = await db.linkSsoToUser(req.user.id, ssoInfo);
      } else {
        user = await db.findOrCreateSsoUser(ssoInfo);
      }

      const mergedIds = issueMultiAccountSession(req, res, user.id);
      res.json({
        user,
        accounts: await getSignedInAccounts(mergedIds),
        counts: await db.getFolderCounts(user.id),
      });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Erro na autenticação Account Services.' });
    }
  });

  app.post('/api/auth/switch', requireAuth, async (req, res) => {
    const targetId = Number(req.body?.userId);
    if (!req.sessionUserIds.includes(targetId)) {
      return res.status(403).json({ error: 'Conta não autenticada nesta sessão.' });
    }
    const mergedIds = issueMultiAccountSession(req, res, targetId);
    const user = await db.getUserById(targetId);
    res.json({
      user,
      accounts: await getSignedInAccounts(mergedIds),
      counts: await db.getFolderCounts(targetId),
    });
  });

  app.post('/api/auth/sso/unlink', requireAuth, async (req, res) => {
    const user = await db.unlinkSsoFromUser(req.user.id);
    res.json({ user });
  });

  app.post('/api/auth/logout', async (req, res) => {
    const logoutAll = Boolean(req.body?.all);
    if (logoutAll || !req.user) {
      clearSessionCookie(res);
      return res.json({ ok: true, remainingUserId: null });
    }
    const removeId = Number(req.body?.userId || req.user.id);
    const remaining = (req.sessionUserIds || []).filter((id) => id !== removeId);
    if (remaining.length === 0) {
      clearSessionCookie(res);
      return res.json({ ok: true, remainingUserId: null });
    }
    const nextActiveId = removeId === req.user.id ? remaining[0] : req.user.id;
    const token = signSessionToken(
      { userId: nextActiveId, userIds: remaining },
      config.sessionSecret
    );
    setSessionCookie(res, token, req);
    return res.json({
      ok: true,
      remainingUserId: nextActiveId,
      accounts: await getSignedInAccounts(remaining),
    });
  });

  app.get('/api/auth/me', requireAuth, async (req, res) => {
    const [accounts, counts, aliases, labels, contacts, rules, domains] = await Promise.all([
      getSignedInAccounts(req.sessionUserIds),
      db.getFolderCounts(req.user.id),
      db.listAliasesForUser(req.user.id),
      db.listLabelsForUser(req.user.id),
      db.listContactsForUser(req.user.id),
      db.listRulesForUser(req.user.id),
      db.listDomains(),
    ]);
    res.json({
      user: req.user,
      accounts,
      counts,
      aliases,
      labels,
      contacts,
      rules,
      domains: domains.map((d) => d.domain),
    });
  });

  app.patch('/api/auth/profile', requireAuth, async (req, res) => {
    const updated = await db.updateUserProfile(req.user.id, req.body || {});
    res.json({ user: updated });
  });

  // --- SSE Realtime Stream ---
  app.get('/api/events', requireAuth, (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ userId: req.user.id })}\n\n`);
    mailEvents.subscribe(req.user.id, res);

    const heartbeat = setInterval(() => {
      res.write(': ping\n\n');
    }, 25000);

    res.on('close', () => clearInterval(heartbeat));
  });

  // --- Emails ---
  app.get('/api/emails', requireAuth, async (req, res) => {
    const folder = String(req.query.folder || 'inbox');
    const category = String(req.query.category || '');
    const labelId = req.query.labelId ? Number(req.query.labelId) : null;
    const filter = String(req.query.filter || '');
    const sort = String(req.query.sort || 'newest');
    const query = String(req.query.q || '');
    const limit = Math.min(Number(req.query.limit || 80), 150);
    const offset = Math.max(Number(req.query.offset || 0), 0);

    const emails = await db.listEmails({
      userId: req.user.id,
      folder,
      category,
      labelId,
      filter,
      sort,
      query,
      limit,
      offset,
    });
    const counts = await db.getFolderCounts(req.user.id);
    res.json({ emails, counts });
  });

  app.post('/api/emails/bulk', requireAuth, async (req, res) => {
    const { ids, action, value } = req.body || {};
    if (!Array.isArray(ids) || !action) {
      return res.status(400).json({ error: 'Indica ids e action.' });
    }
    await db.bulkUpdateEmails(req.user.id, ids, action, value);
    res.json({ ok: true, counts: await db.getFolderCounts(req.user.id) });
  });

  app.post('/api/emails/mark-all-read', requireAuth, async (req, res) => {
    const folder = String(req.body?.folder || 'inbox');
    await db.markAllRead(req.user.id, folder);
    res.json({ ok: true, counts: await db.getFolderCounts(req.user.id) });
  });

  app.post('/api/drafts', requireAuth, async (req, res) => {
    const { draftId, to = [], cc = [], bcc = [], subject = '', textBody = '', htmlBody = '' } =
      req.body || {};
    const toList = Array.isArray(to) ? to : String(to).split(/[,;]+/).map(normalizeAddress).filter(Boolean);
    const ccList = Array.isArray(cc) ? cc : String(cc).split(/[,;]+/).map(normalizeAddress).filter(Boolean);
    const bccList = Array.isArray(bcc) ? bcc : String(bcc).split(/[,;]+/).map(normalizeAddress).filter(Boolean);

    const draft = await db.saveDraft(req.user.id, {
      draftId: draftId ? Number(draftId) : null,
      to: toList,
      cc: ccList,
      bcc: bccList,
      subject,
      textBody,
      htmlBody,
    });
    res.status(201).json({ draft, counts: await db.getFolderCounts(req.user.id) });
  });

  app.get('/api/emails/:id', requireAuth, async (req, res) => {
    const emailId = Number(req.params.id);
    let email = await db.getEmailById(emailId, req.user.id);
    if (!email) {
      return res.status(404).json({ error: 'Email não encontrado.' });
    }
    if (!email.is_read && req.query.markRead !== 'false') {
      email = await db.updateEmailFlags(emailId, req.user.id, { isRead: true });
    }
    res.json({
      email,
      counts: await db.getFolderCounts(req.user.id),
    });
  });

  app.patch('/api/emails/:id', requireAuth, async (req, res) => {
    const emailId = Number(req.params.id);
    const { isRead, isStarred, isImportant, isPinned, folder, snoozedUntil, labels, category } = req.body || {};
    const existing = await db.getEmailById(emailId, req.user.id);
    if (!existing) {
      return res.status(404).json({ error: 'Email não encontrado.' });
    }
    const updated = await db.updateEmailFlags(emailId, req.user.id, {
      isRead,
      isStarred,
      isImportant,
      isPinned,
      folder,
      snoozedUntil,
      labels,
      category,
    });
    res.json({
      email: updated,
      counts: await db.getFolderCounts(req.user.id),
    });
  });

  app.delete('/api/emails/:id', requireAuth, async (req, res) => {
    const emailId = Number(req.params.id);
    const existing = await db.getEmailById(emailId, req.user.id);
    if (!existing) {
      return res.status(404).json({ error: 'Email não encontrado.' });
    }
    if (existing.folder === 'trash' || existing.folder === 'drafts' || req.query.permanent === 'true') {
      await db.deleteEmailPermanently(emailId, req.user.id);
      return res.json({ deleted: true, counts: await db.getFolderCounts(req.user.id) });
    }
    const moved = await db.updateEmailFlags(emailId, req.user.id, { folder: 'trash' });
    res.json({ email: moved, counts: await db.getFolderCounts(req.user.id) });
  });

  app.get('/api/attachments/:id', requireAuth, async (req, res) => {
    const att = await db.getAttachment(Number(req.params.id), req.user.id);
    if (!att) {
      return res.status(404).json({ error: 'Anexo não encontrado.' });
    }
    res.setHeader('Content-Type', att.content_type || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${String(att.filename).replace(/"/g, '')}"`
    );
    res.send(Buffer.from(att.content));
  });

  app.post('/api/emails/send', requireAuth, async (req, res) => {
    try {
      const { to, cc, bcc, subject, text, html, inReplyTo, attachments, draftId } = req.body || {};
      const result = await sendOutboundEmail({
        db,
        senderUser: req.user,
        to,
        cc,
        bcc,
        subject,
        text,
        html,
        inReplyTo,
        attachments,
        draftId,
      });
      res.status(201).json({
        ...result,
        counts: await db.getFolderCounts(req.user.id),
      });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Erro ao enviar email.' });
    }
  });

  app.post('/api/emails/simulate-otp', requireAuth, async (req, res) => {
    try {
      const targetAddress = normalizeAddress(req.body?.to || req.user.email);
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
        `<p style="color:#6b7280;font-size:12px">Simulação local para testar a receção e extração automática de códigos OTP.</p>`,
        `</div>`,
      ].join('\r\n');

      const result = await ingestRawEmail({
        db,
        rawBuffer: Buffer.from(rawEmail, 'utf8'),
        envelopeRecipients: [targetAddress],
        envelopeFrom: 'no-reply@mail.anthropic.com',
        source: 'local-simulator',
        authStatus: { spf: 'simulated', dkim: 'simulated' },
      });

      if (result.delivered.length === 0) {
        return res.status(400).json({
          error: `O endereço ${targetAddress} não resolve para nenhuma caixa local.`,
        });
      }
      res.status(201).json({ ok: true, code, delivered: result.delivered });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Labels ---
  app.get('/api/labels', requireAuth, async (req, res) => {
    res.json({ labels: await db.listLabelsForUser(req.user.id) });
  });

  app.post('/api/labels', requireAuth, async (req, res) => {
    const { name, color } = req.body || {};
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Indica o nome do marcador.' });
    }
    try {
      const label = await db.createLabel({ userId: req.user.id, name, color: color || '#1a73e8' });
      res.status(201).json({ label });
    } catch {
      res.status(409).json({ error: 'Já existe um marcador com esse nome.' });
    }
  });

  app.delete('/api/labels/:id', requireAuth, async (req, res) => {
    await db.deleteLabel(Number(req.params.id), req.user.id);
    res.json({ ok: true });
  });

  // --- Rules ---
  app.get('/api/rules', requireAuth, async (req, res) => {
    res.json({ rules: await db.listRulesForUser(req.user.id) });
  });

  app.post('/api/rules', requireAuth, async (req, res) => {
    const { name, matchField, matchValue, actionFolder, actionLabelId, actionImportant } = req.body || {};
    if (!name || !matchValue) {
      return res.status(400).json({ error: 'Indica o nome da regra e o texto a corresponder.' });
    }
    const rule = await db.createRule({
      userId: req.user.id,
      name,
      matchField,
      matchValue,
      actionFolder,
      actionLabelId: actionLabelId ? Number(actionLabelId) : null,
      actionImportant: Boolean(actionImportant),
    });
    res.status(201).json({ rule });
  });

  app.delete('/api/rules/:id', requireAuth, async (req, res) => {
    await db.deleteRule(Number(req.params.id), req.user.id);
    res.json({ ok: true });
  });

  // --- Contacts ---
  app.get('/api/contacts', requireAuth, async (req, res) => {
    res.json({ contacts: await db.listContactsForUser(req.user.id) });
  });

  app.post('/api/contacts', requireAuth, async (req, res) => {
    const { email, name, notes } = req.body || {};
    if (!email || !email.includes('@')) {
      return res.status(400).json({ error: 'Email inválido.' });
    }
    const contact = await db.upsertContact({ userId: req.user.id, email, name: name || '', notes: notes || '' });
    res.status(201).json({ contact });
  });

  app.delete('/api/contacts/:id', requireAuth, async (req, res) => {
    await db.deleteContact(Number(req.params.id), req.user.id);
    res.json({ ok: true });
  });

  // --- Aliases ---
  app.get('/api/aliases', requireAuth, async (req, res) => {
    res.json({ aliases: await db.listAliasesForUser(req.user.id) });
  });

  app.post('/api/aliases', requireAuth, async (req, res) => {
    const { localPart, domain, label } = req.body || {};
    const cleanLocal = normalizeAddress(localPart || '');
    const cleanDomain = normalizeAddress(domain || config.defaultDomain);

    if (!/^[a-z0-9._+-]+$/.test(cleanLocal)) {
      return res.status(400).json({
        error: 'Alias inválido. Usa apenas letras minúsculas, números, ponto, hífen ou underscore.',
      });
    }
    if (!(await db.getDomain(cleanDomain))) {
      return res.status(400).json({ error: `Domínio "${cleanDomain}" não encontrado.` });
    }
    const address = `${cleanLocal}@${cleanDomain}`;
    if (await db.getUserWithPasswordByEmail(address)) {
      return res.status(409).json({ error: 'Já existe uma conta principal com esse endereço.' });
    }
    try {
      const alias = await db.createAlias({ address, userId: req.user.id, label: label || '' });
      res.status(201).json({ alias });
    } catch {
      res.status(409).json({ error: 'Esse alias já existe.' });
    }
  });

  app.delete('/api/aliases/:id', requireAuth, async (req, res) => {
    const result = await db.deleteAlias(Number(req.params.id), req.user.id);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Alias não encontrado.' });
    }
    res.json({ ok: true });
  });

  // --- Inbound HTTP Webhook ---
  app.post('/api/inbound', async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const headerSecret = req.headers['x-webhook-secret'] || bearerToken || '';

    if (!safeTimingEqual(headerSecret, config.webhookSecret)) {
      return res.status(401).json({ error: 'Webhook secret inválido.' });
    }

    try {
      let rawBuffer;
      let envelopeRecipients = [];
      let envelopeFrom = '';
      let source = 'webhook';

      if (Buffer.isBuffer(req.body)) {
        rawBuffer = req.body;
        const toHeader = req.headers['x-envelope-to'] || req.query.to || '';
        envelopeRecipients = String(toHeader)
          .split(',')
          .map(normalizeAddress)
          .filter(Boolean);
        envelopeFrom = normalizeAddress(req.headers['x-envelope-from'] || req.query.from || '');
      } else if (req.body && typeof req.body === 'object') {
        const { raw, rawBase64, to, from, source: bodySource } = req.body;
        if (rawBase64) {
          rawBuffer = Buffer.from(rawBase64, 'base64');
        } else if (raw) {
          rawBuffer = Buffer.from(raw, 'utf8');
        } else {
          return res.status(400).json({ error: 'Envia "raw" ou "rawBase64" no payload.' });
        }
        envelopeRecipients = Array.isArray(to)
          ? to.map(normalizeAddress).filter(Boolean)
          : to
          ? [normalizeAddress(to)]
          : [];
        envelopeFrom = normalizeAddress(from || '');
        if (bodySource) source = String(bodySource);
      } else {
        return res.status(400).json({ error: 'Payload RFC822 em falta.' });
      }

      const result = await ingestRawEmail({
        db,
        rawBuffer,
        envelopeRecipients,
        envelopeFrom,
        source,
        authStatus: { webhookVerified: true },
      });

      if (result.delivered.length === 0) {
        return res.status(404).json({
          error: 'Nenhum destinatário local correspondeu a este email.',
          recipients: envelopeRecipients,
        });
      }

      res.status(201).json({ ok: true, delivered: result.delivered, otpCode: result.otpCode });
    } catch (err) {
      console.error('[Webhook] Erro ao ingerir email:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // --- Admin & Cloudflare Endpoints ---
  app.get('/api/admin/overview', requireAdmin, async (_req, res) => {
    const domains = (await db.listDomains()).map((d) => ({
      ...d,
      dnsRecords: [
        {
          type: 'MX',
          name: '@',
          value: `mail.${d.domain}`,
          priority: 10,
          note: 'Aponta para o IP do servidor (ou ativa Cloudflare Email Routing se o ISP bloquear a porta 25)',
        },
        {
          type: 'TXT',
          name: '@',
          value: 'v=spf1 mx a ~all',
          note: 'Autoriza o teu servidor a enviar emails em nome deste domínio',
        },
        {
          type: 'TXT',
          name: `${d.dkim_selector}._domainkey`,
          value: `v=DKIM1; k=rsa; p=${d.dkim_public_key}`,
          note: 'Assinatura criptográfica DKIM gerada automaticamente pelo NovaMail',
        },
        {
          type: 'TXT',
          name: '_dmarc',
          value: `v=DMARC1; p=none; rua=mailto:admin@${d.domain}`,
          note: 'Política DMARC recomendada',
        },
      ],
    }));

    const [settings, users] = await Promise.all([db.getSettings(), db.listUsers()]);
    res.json({
      domains,
      users,
      dbDriver: db.driverName,
      smtp: smtpStatus,
      cloudflare: cloudflareManager.getStatus(),
      cfPull: { ...cfPoller.getStatus(), url: settings.cf_pull_url || '' },
      hasTunnelToken: Boolean(settings.cf_tunnel_token),
      webhookSecretConfigured: Boolean(config.webhookSecret && config.webhookSecret !== 'change-me-webhook-secret'),
      settings: {
        ...settings,
        cf_tunnel_token: settings.cf_tunnel_token ? '••••••••' : '',
        relay_pass: settings.relay_pass ? '••••••••' : '',
        has_relay_pass: Boolean(settings.relay_pass),
      },
    });
  });

  app.get('/api/admin/audit', requireAdmin, async (req, res) => {
    const query = String(req.query.q || '');
    const direction = String(req.query.direction || '');
    const limit = Math.min(Number(req.query.limit || 100), 250);
    const offset = Math.max(Number(req.query.offset || 0), 0);
    const [logs, users] = await Promise.all([
      db.listAuditLogs({ query, direction, limit, offset }),
      db.listUsers(),
    ]);
    res.json({ logs, users });
  });

  app.get('/api/admin/audit/:id', requireAdmin, async (req, res) => {
    const entry = await db.getAuditLogById(Number(req.params.id));
    if (!entry) return res.status(404).json({ error: 'Registo não encontrado.' });
    res.json({ entry });
  });

  app.post('/api/admin/cloudflare/pull-url', requireAdmin, async (req, res) => {
    const pullUrl = String(req.body?.url || '').trim().replace(/\/+$/, '');
    if (pullUrl && !/^https:\/\/.+/i.test(pullUrl)) {
      return res.status(400).json({ error: 'Indica um URL HTTPS válido do teu Cloudflare Worker.' });
    }
    await db.setSetting('cf_pull_url', pullUrl);
    if (pullUrl) await cfPoller.start({ db, config });
    else cfPoller.stop();
    res.json({ cfPull: { ...cfPoller.getStatus(), url: pullUrl } });
  });

  app.post('/api/emails/sync', requireAuth, async (req, res) => {
    const cfPull = await cfPoller.pullNow();
    res.json({ ok: true, cfPull, counts: await db.getFolderCounts(req.user.id) });
  });

  app.post('/api/admin/cloudflare/quick-tunnel/start', requireAdmin, async (_req, res) => {
    try {
      const quickTunnel = await cloudflareManager.startQuickTunnel(config.webPort);
      res.json({ quickTunnel });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/admin/cloudflare/quick-tunnel/stop', requireAdmin, (_req, res) => {
    const quickTunnel = cloudflareManager.stopQuickTunnel();
    res.json({ quickTunnel });
  });

  app.post('/api/admin/cloudflare/token-tunnel/start', requireAdmin, async (req, res) => {
    try {
      const provided = String(req.body?.token || '').trim();
      const saved = (await db.getSettings()).cf_tunnel_token || '';
      const tokenToUse = provided && provided !== '••••••••' ? provided : saved;
      if (!tokenToUse) {
        return res.status(400).json({ error: 'Cola o token do teu túnel Cloudflare Zero Trust.' });
      }
      if (provided && provided !== '••••••••') {
        await db.setSetting('cf_tunnel_token', provided);
      }
      const tokenTunnel = await cloudflareManager.startTokenTunnel(tokenToUse);
      res.json({ tokenTunnel });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/admin/cloudflare/token-tunnel/stop', requireAdmin, (_req, res) => {
    const tokenTunnel = cloudflareManager.stopTokenTunnel();
    res.json({ tokenTunnel });
  });

  app.post('/api/admin/domains', requireAdmin, async (req, res) => {
    const domain = normalizeAddress(req.body?.domain || '');
    const catchAllUserId = req.body?.catchAllUserId ? Number(req.body.catchAllUserId) : req.user.id;
    if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
      return res.status(400).json({
        error: 'Domínio inválido. Exemplo: omeumail.dedyn.io ou omeudominio.pt',
      });
    }
    if (await db.getDomain(domain)) {
      return res.status(409).json({ error: 'Esse domínio já está configurado.' });
    }
    const created = await db.addDomain({ domain, catchAllUserId });
    res.status(201).json({ domain: created });
  });

  app.patch('/api/admin/domains/:id', requireAdmin, async (req, res) => {
    const catchAllUserId = req.body?.catchAllUserId ? Number(req.body.catchAllUserId) : null;
    await db.updateDomainCatchAll(Number(req.params.id), catchAllUserId);
    res.json({ ok: true });
  });

  app.delete('/api/admin/domains/:id', requireAdmin, async (req, res) => {
    const domains = await db.listDomains();
    if (domains.length <= 1) {
      return res.status(400).json({ error: 'Deves manter pelo menos 1 domínio ativo.' });
    }
    await db.deleteDomain(Number(req.params.id));
    res.json({ ok: true });
  });

  app.post('/api/admin/users', requireAdmin, async (req, res) => {
    const { email, name, password, role } = req.body || {};
    const clean = normalizeAddress(email || '');
    if (!clean.includes('@') || !name || !password || password.length < 6) {
      return res.status(400).json({ error: 'Dados inválidos para criar utilizador.' });
    }
    const dom = clean.split('@')[1];
    if (!(await db.getDomain(dom))) {
      return res.status(400).json({ error: `Adiciona primeiro o domínio "${dom}".` });
    }
    if (await db.getUserWithPasswordByEmail(clean)) {
      return res.status(409).json({ error: 'Esse utilizador já existe.' });
    }
    const user = await db.createUser({
      email: clean,
      name,
      password,
      role: role === 'admin' ? 'admin' : 'user',
    });
    res.status(201).json({ user });
  });

  app.post('/api/admin/settings', requireAdmin, async (req, res) => {
    const allowed = ['outbound_mode', 'relay_host', 'relay_port', 'relay_secure', 'relay_user', 'relay_pass'];
    for (const key of allowed) {
      if (key in (req.body || {})) {
        if (key === 'relay_pass' && req.body[key] === '••••••••') continue;
        await db.setSetting(key, req.body[key]);
      }
    }
    res.json({ ok: true });
  });

  app.use(express.static(PUBLIC_DIR));
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  return app;
}
