import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import nodemailer from 'nodemailer';
import { extractVerificationInfo } from '../src/otp.js';
import { verifyFirebaseIdToken } from '../src/auth.js';
import { MailDatabase } from '../src/db.js';
import { createInboundSmtpServer } from '../src/smtp.js';
import { createApp } from '../src/app.js';

async function createTestEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novamail-test-'));
  const config = {
    webPort: 0,
    webHost: '127.0.0.1',
    smtpPort: 0,
    smtpHost: '127.0.0.1',
    defaultDomain: 'testmail.local',
    sessionSecret: 'test-session-secret-123456',
    webhookSecret: 'test-webhook-secret-999',
    dbPath: path.join(tmpDir, 'test.db'),
    outboundMode: 'local',
    relay: { host: '', port: 587, secure: false, user: '', pass: '' },
    adminEmail: 'admin@testmail.local',
    adminPassword: 'password123',
    adminName: 'Admin Teste',
    allowPublicSignup: true,
    defaultCatchAll: true,
  };
  const db = new MailDatabase(config.dbPath, config);
  await db.init();
  return {
    tmpDir,
    config,
    db,
    async cleanup() {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('extractVerificationInfo detects Anthropic/Claude OTP and magic links without year false positives', () => {
  const res1 = extractVerificationInfo({
    subject: 'Your Claude verification code is 739204',
    text: 'Copyright 2026 Anthropic. Enter verification code: 739204\nhttps://claude.ai/magic-link?token=abc123',
  });
  assert.equal(res1.otpCode, '739204');
  assert.equal(res1.verificationUrl, 'https://claude.ai/magic-link?token=abc123');

  const res2 = extractVerificationInfo({
    subject: 'Newsletter 2026',
    text: 'Copyright 2026 Company Inc. No codes here.',
  });
  assert.equal(res2.otpCode, null);
  assert.equal(res2.verificationUrl, null);
});

test('database resolves direct, +subaddress, alias, and catch-all recipients', async () => {
  const env = await createTestEnv();
  try {
    const user = await env.db.createUser({
      email: 'joao@testmail.local',
      name: 'João',
      password: 'secretpassword',
    });
    await env.db.createAlias({
      address: 'claude@testmail.local',
      userId: user.id,
      label: 'Anthropic',
    });

    assert.equal((await env.db.resolveRecipient('joao@testmail.local'))?.via, 'direct');
    assert.equal((await env.db.resolveRecipient('joao+anthropic@testmail.local'))?.via, 'subaddress');
    assert.equal((await env.db.resolveRecipient('claude@testmail.local'))?.user.id, user.id);
    assert.equal((await env.db.resolveRecipient('qualquer@testmail.local'))?.via, 'catch_all');
    assert.equal(await env.db.resolveRecipient('outro@desconhecido.com'), null);
  } finally {
    await env.cleanup();
  }
});

test('end-to-end SMTP reception, webhook ingestion, auth, aliases, and outbound delivery', async () => {
  const env = await createTestEnv();
  const smtp = createInboundSmtpServer({
    db: env.db,
    host: '127.0.0.1',
    port: 0,
    logger: { log() {}, error() {} },
  });
  const smtpInfo = await smtp.start();

  const app = createApp({
    db: env.db,
    config: env.config,
    smtpStatus: { running: true, port: smtpInfo.port },
  });

  const httpServer = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  try {
    // 1. Register a new user via API
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        localPart: 'maria',
        domain: 'testmail.local',
        name: 'Maria',
        password: 'password123',
      }),
    });
    assert.equal(regRes.status, 201);
    const cookie = regRes.headers.get('set-cookie').split(';')[0];

    // 2. Create an alias for Claude signup
    const aliasRes = await fetch(`${baseUrl}/api/aliases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        localPart: 'claude-maria',
        domain: 'testmail.local',
        label: 'Claude AI',
      }),
    });
    assert.equal(aliasRes.status, 201);

    // 3. Send a REAL SMTP email to that alias with an attachment and OTP code
    const transporter = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpInfo.port,
      secure: false,
      tls: { rejectUnauthorized: false },
    });

    await transporter.sendMail({
      from: '"Anthropic" <no-reply@mail.anthropic.com>',
      to: 'claude-maria@testmail.local',
      subject: 'Your Claude login code',
      text: 'Your one-time verification code is 918273.',
      html: '<p>Your one-time verification code is <b>918273</b>.</p>',
      attachments: [{ filename: 'info.txt', content: 'Anthropic receipt' }],
    });
    transporter.close();

    // 4. Verify Maria received the email with OTP 918273 and attachment
    const inboxRes = await fetch(`${baseUrl}/api/emails?folder=inbox`, {
      headers: { Cookie: cookie },
    });
    const inboxData = await inboxRes.json();
    assert.equal(inboxData.emails.length, 1);
    assert.equal(inboxData.emails[0].otp_code, '918273');
    assert.equal(inboxData.emails[0].recipient_address, 'claude-maria@testmail.local');
    assert.equal(inboxData.emails[0].attachment_count, 1);

    // 5. Reject unauthorized webhook calls
    const badHook = await fetch(`${baseUrl}/api/inbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'wrong' },
      body: JSON.stringify({ raw: 'Subject: Hi\r\n\r\nHello', to: 'maria@testmail.local' }),
    });
    assert.equal(badHook.status, 401);

    // 6. Accept authorized Cloudflare-style raw RFC822 webhook
    const rawRfc822 = [
      'From: "GitHub" <noreply@github.com>',
      'To: maria+github@testmail.local',
      'Subject: [GitHub] Sudo verification code: 551099',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Verification code: 551099',
    ].join('\r\n');

    const goodHook = await fetch(`${baseUrl}/api/inbound`, {
      method: 'POST',
      headers: {
        'Content-Type': 'message/rfc822',
        'X-Webhook-Secret': env.config.webhookSecret,
        'X-Envelope-To': 'maria+github@testmail.local',
        'X-Envelope-From': 'noreply@github.com',
      },
      body: rawRfc822,
    });
    assert.equal(goodHook.status, 201);
    const hookJson = await goodHook.json();
    assert.equal(hookJson.otpCode, '551099');

    // 7. Send local email from Maria to Admin with attachment
    const sendRes = await fetch(`${baseUrl}/api/emails/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        to: 'admin@testmail.local',
        subject: 'Olá Admin',
        text: 'A testar envio interno!',
        attachments: [
          {
            filename: 'hello.txt',
            contentType: 'text/plain',
            contentBase64: Buffer.from('Conteudo anexo').toString('base64'),
          },
        ],
      }),
    });
    assert.equal(sendRes.status, 201);
    const sendJson = await sendRes.json();
    assert.equal(sendJson.deliveryResults[0].status, 'delivered-local');

    // 8. Labels, Rules, Drafts, Snooze & Bulk operations
    const lblRes = await fetch(`${baseUrl}/api/labels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'IA & Claude', color: '#0f6cbd' }),
    });
    assert.equal(lblRes.status, 201);
    const { label } = await lblRes.json();

    const ruleRes = await fetch(`${baseUrl}/api/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Anthropic Auto-Label',
        matchField: 'from',
        matchValue: 'anthropic.com',
        actionLabelId: label.id,
        actionImportant: true,
      }),
    });
    assert.equal(ruleRes.status, 201);

    // Trigger simulated Anthropic email and confirm rule applied label
    const simRes = await fetch(`${baseUrl}/api/emails/simulate-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({}),
    });
    assert.equal(simRes.status, 201);

    const listAfterRule = await (
      await fetch(`${baseUrl}/api/emails?folder=inbox&labelId=${label.id}`, {
        headers: { Cookie: cookie },
      })
    ).json();
    assert.equal(listAfterRule.emails.length, 1);
    assert.equal(listAfterRule.emails[0].is_important, true);

    // Save draft and verify drafts folder
    const draftRes = await fetch(`${baseUrl}/api/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        to: 'admin@testmail.local',
        subject: 'Rascunho Teste',
        textBody: 'Corpo do rascunho',
      }),
    });
    assert.equal(draftRes.status, 201);
    const { draft } = await draftRes.json();
    assert.equal(draft.folder, 'drafts');

    // Snooze first email and verify snoozed folder
    const snoozeRes = await fetch(`${baseUrl}/api/emails/${listAfterRule.emails[0].id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ snoozedUntil: Date.now() + 3600000 }),
    });
    assert.equal(snoozeRes.status, 200);
    assert.equal((await snoozeRes.json()).email.folder, 'snoozed');

    // Bulk mark all read in inbox
    const bulkRes = await fetch(`${baseUrl}/api/emails/mark-all-read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ folder: 'inbox' }),
    });
    assert.equal(bulkRes.status, 200);
    assert.equal((await bulkRes.json()).counts.unreadInbox, 0);

    // 9. Account Services SSO: auto-provision mailbox and subsequent sign-in
    const ssoPayload = {
      v: 1,
      exp: Date.now() + 86400000,
      name: 'Ian Silva',
      email: 'ian.silva@external.edu',
      provider: 'account-services',
      picture: 'https://example.com/avatar.png',
    };
    const ssoToken = Buffer.from(JSON.stringify(ssoPayload), 'utf8').toString('base64');
    const ssoRes1 = await fetch(`${baseUrl}/api/auth/sso`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ssoToken, user: ssoPayload }),
    });
    assert.equal(ssoRes1.status, 200);
    const ssoData1 = await ssoRes1.json();
    assert.equal(ssoData1.user.email, 'ian.silva@testmail.local');
    assert.equal(ssoData1.user.sso_email, 'ian.silva@external.edu');

    // Second SSO login resolves to same mailbox
    const ssoRes2 = await fetch(`${baseUrl}/api/auth/sso`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ssoToken, user: ssoPayload }),
    });
    assert.equal(ssoRes2.status, 200);
    assert.equal((await ssoRes2.json()).user.id, ssoData1.user.id);
    const cookieIan = ssoRes1.headers.get('set-cookie').split(';')[0];

    // 10. Second Account Services user (strict isolation + local admin global audit)
    const ssoPayload2 = {
      v: 1,
      exp: Date.now() + 86400000,
      name: 'Pedro Costa',
      email: 'pedro.costa@external.edu',
      provider: 'account-services',
    };
    const ssoResPedro = await fetch(`${baseUrl}/api/auth/sso`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: ssoPayload2 }),
    });
    assert.equal(ssoResPedro.status, 200);
    const pedroData = await ssoResPedro.json();
    assert.equal(pedroData.user.email, 'pedro.costa@testmail.local');
    const cookiePedro = ssoResPedro.headers.get('set-cookie').split(';')[0];

    // Ian sends private email to Pedro
    const pvtSend = await fetch(`${baseUrl}/api/emails/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieIan },
      body: JSON.stringify({
        to: 'pedro.costa@testmail.local',
        subject: 'Mensagem Privada Ian->Pedro',
        text: 'Segredo apenas para o Pedro',
      }),
    });
    assert.equal(pvtSend.status, 201);

    // Pedro sees it in his inbox; Maria does not
    const pedroInbox = await (
      await fetch(`${baseUrl}/api/emails?folder=inbox`, { headers: { Cookie: cookiePedro } })
    ).json();
    const pedroMsg = pedroInbox.emails.find((e) => e.subject === 'Mensagem Privada Ian->Pedro');
    assert.ok(pedroMsg);

    const mariaTryReadPedro = await fetch(`${baseUrl}/api/emails/${pedroMsg.id}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(mariaTryReadPedro.status, 404);

    // Non-admin cannot access global audit
    const pedroAuditAttempt = await fetch(`${baseUrl}/api/admin/audit`, {
      headers: { Cookie: cookiePedro },
    });
    assert.equal(pedroAuditAttempt.status, 403);

    // Local admin account CAN inspect all emails exchanged between users
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: env.config.adminEmail, password: env.config.adminPassword }),
    });
    const cookieAdmin = adminLogin.headers.get('set-cookie').split(';')[0];
    const auditRes = await fetch(`${baseUrl}/api/admin/audit?direction=internal`, {
      headers: { Cookie: cookieAdmin },
    });
    assert.equal(auditRes.status, 200);
    const auditJson = await auditRes.json();
    assert.ok(
      auditJson.logs.some(
        (l) =>
          l.from_address === 'ian.silva@testmail.local' &&
          l.recipient_address === 'pedro.costa@testmail.local' &&
          l.subject === 'Mensagem Privada Ian->Pedro'
      )
    );

    // 11. Multi-account session: add SSO account while admin is logged in, switch, partial logout
    const multiSso = await fetch(`${baseUrl}/api/auth/sso`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieAdmin },
      body: JSON.stringify({ user: ssoPayload }),
    });
    assert.equal(multiSso.status, 200);
    const multiCookie = multiSso.headers.get('set-cookie').split(';')[0];
    const multiData = await multiSso.json();
    assert.equal(multiData.user.email, 'ian.silva@testmail.local');
    assert.equal(multiData.accounts.length, 2);

    // Switch back to admin
    const switchRes = await fetch(`${baseUrl}/api/auth/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: multiCookie },
      body: JSON.stringify({ userId: 1 }),
    });
    assert.equal(switchRes.status, 200);
    const switchedCookie = switchRes.headers.get('set-cookie').split(';')[0];
    assert.equal((await switchRes.json()).user.email, env.config.adminEmail);

    // Logout admin only -> drops back to Ian
    const partLogout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: switchedCookie },
      body: JSON.stringify({}),
    });
    assert.equal(partLogout.status, 200);
    const partJson = await partLogout.json();
    assert.equal(partJson.remainingUserId, ssoData1.user.id);
  } finally {
    await smtp.stop();
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => httpServer.close(resolve));
    await env.cleanup();
  }
});

test('Account Services Cloud D1 gateway driver persists users, sso_uid, emails, and binary attachments', async () => {
  const migrationPath = path.resolve(
    process.cwd(),
    '..',
    'Account Services',
    'migrations',
    '0002_novamail_cloud.sql'
  );
  const d1Sqlite = new DatabaseSync(':memory:');
  d1Sqlite.exec('PRAGMA foreign_keys = ON;');
  if (fs.existsSync(migrationPath)) {
    d1Sqlite.exec(fs.readFileSync(migrationPath, 'utf8'));
  }

  const secret = 'cloud-d1-test-secret-xyz';
  const gatewayServer = http.createServer((req, res) => {
    const provided = req.headers['x-mail-server-secret'];
    if (provided !== secret) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Segredo inválido' }));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (Array.isArray(body.statements)) {
          const results = body.statements.map((st) => {
            const stmt = d1Sqlite.prepare(st.sql);
            const info = stmt.run(...(st.params || []));
            return { results: [], meta: { last_row_id: Number(info.lastInsertRowid || 0), changes: Number(info.changes || 0) } };
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, results }));
          return;
        }
        const stmt = d1Sqlite.prepare(body.sql);
        const params = body.params || [];
        if (body.op === 'get') {
          const row = stmt.get(...params) ?? null;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, row }));
        } else if (body.op === 'run') {
          const info = stmt.run(...params);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            meta: { last_row_id: Number(info.lastInsertRowid || 0), changes: Number(info.changes || 0) },
          }));
        } else {
          const results = stmt.all(...params);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, results }));
        }
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
  });

  await new Promise((resolve) => gatewayServer.listen(0, '127.0.0.1', resolve));
  const gatewayUrl = `http://127.0.0.1:${gatewayServer.address().port}`;

  const config = {
    webPort: 0,
    webHost: '127.0.0.1',
    smtpPort: 0,
    smtpHost: '127.0.0.1',
    defaultDomain: 'naile.dpdns.org',
    sessionSecret: 'd1-session-secret',
    webhookSecret: 'd1-webhook-secret',
    outboundMode: 'local',
    relay: { host: '', port: 587, secure: false, user: '', pass: '' },
    adminEmail: 'admin@naile.dpdns.org',
    adminPassword: 'password123',
    adminName: 'Admin Cloud',
    allowPublicSignup: true,
    defaultCatchAll: true,
  };

  const cloudDb = new MailDatabase({ driver: 'd1', url: gatewayUrl, secret }, config);
  await cloudDb.init();

  const app = createApp({ db: cloudDb, config, smtpStatus: { running: false, port: 2525 } });
  const appServer = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${appServer.address().port}`;

  try {
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.dbDriver, 'd1');

    // SSO login with sso_uid provisions user in mail_users
    const ssoRes = await fetch(`${baseUrl}/api/auth/sso`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user: {
          uid: 'firebase_uid_abc',
          email: 'cloud.user@accountservices.local',
          name: 'Cloud User',
          provider: 'account-services',
        },
      }),
    });
    assert.equal(ssoRes.status, 200);
    const ssoData = await ssoRes.json();
    assert.equal(ssoData.user.sso_uid, 'firebase_uid_abc');
    assert.equal(ssoData.user.email, 'cloud.user@naile.dpdns.org');
    const cookie = ssoRes.headers.get('set-cookie').split(';')[0];

    // Verify stored directly in D1 mail_users table
    const d1UserRow = d1Sqlite
      .prepare('SELECT email, sso_uid, sso_email FROM mail_users WHERE sso_uid = ?')
      .get('firebase_uid_abc');
    assert.equal(d1UserRow.email, 'cloud.user@naile.dpdns.org');
    assert.equal(d1UserRow.sso_email, 'cloud.user@accountservices.local');

    // Binary attachment round-trip through D1 HTTP JSON
    const binaryPayload = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xfe, 0xff]);
    const sendRes = await fetch(`${baseUrl}/api/emails/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        to: 'cloud.user@naile.dpdns.org',
        subject: 'Teste Anexo Cloud D1',
        text: 'Anexo binário na cloud',
        attachments: [
          {
            filename: 'doc.pdf',
            contentType: 'application/pdf',
            contentBase64: binaryPayload.toString('base64'),
          },
        ],
      }),
    });
    assert.equal(sendRes.status, 201);
    const sentJson = await sendRes.json();
    const attId = sentJson.sentEmail.attachments[0].id;
    const dlRes = await fetch(`${baseUrl}/api/attachments/${attId}`, { headers: { Cookie: cookie } });
    assert.equal(dlRes.status, 200);
    const downloaded = Buffer.from(await dlRes.arrayBuffer());
    assert.deepEqual(downloaded, binaryPayload);
  } finally {
    appServer.closeAllConnections?.();
    await new Promise((resolve) => appServer.close(resolve));
    await cloudDb.close();
    gatewayServer.closeAllConnections?.();
    await new Promise((resolve) => gatewayServer.close(resolve));
    d1Sqlite.close();
  }
});

test('verifyFirebaseIdToken validates RS256 tokens against JWKS and rejects bad tokens', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  jwk.kid = 'test-kid-1';

  const mockFetch = async () => ({
    ok: true,
    json: async () => ({ keys: [jwk] }),
  });

  const now = Math.floor(Date.now() / 1000);
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-kid-1' })).toString('base64url');
  const payloadB64 = Buffer.from(
    JSON.stringify({
      aud: 'account-services-3e9da',
      iss: 'https://securetoken.google.com/account-services-3e9da',
      sub: 'uid-999',
      email: 'teste@aepombal.edu.pt',
      iat: now - 10,
      exp: now + 3600,
    })
  ).toString('base64url');
  const sigB64 = crypto.sign('RSA-SHA256', Buffer.from(`${headerB64}.${payloadB64}`), privateKey).toString('base64url');
  const validJwt = `${headerB64}.${payloadB64}.${sigB64}`;

  const claims = await verifyFirebaseIdToken(validJwt, 'account-services-3e9da', mockFetch);
  assert.equal(claims.sub, 'uid-999');
  assert.equal(claims.email, 'teste@aepombal.edu.pt');

  await assert.rejects(
    verifyFirebaseIdToken(`${headerB64}.${payloadB64}.invalidsig`, 'account-services-3e9da', mockFetch)
  );
});
