import dns from 'node:dns/promises';
import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { buildSnippet } from './otp.js';
import { normalizeAddress } from './db.js';
import { mailEvents } from './events.js';

function parseRecipientList(raw) {
  if (Array.isArray(raw)) return raw.map(normalizeAddress).filter((a) => a.includes('@'));
  return String(raw || '')
    .split(/[,;]+/)
    .map(normalizeAddress)
    .filter((addr) => addr.includes('@'));
}

async function deliverDirectMx({ mailOptions, recipientDomain, dkimConfig }) {
  const mxRecords = await dns.resolveMx(recipientDomain);
  if (!mxRecords || mxRecords.length === 0) {
    throw new Error(`Sem registos MX encontrados para ${recipientDomain}`);
  }
  mxRecords.sort((a, b) => a.priority - b.priority);

  let lastError;
  for (const mx of mxRecords) {
    try {
      const transporter = nodemailer.createTransport({
        host: mx.exchange,
        port: 25,
        secure: false,
        tls: { rejectUnauthorized: false },
        connectionTimeout: 10000,
        ...(dkimConfig ? { dkim: dkimConfig } : {}),
      });
      const info = await transporter.sendMail(mailOptions);
      return { mode: 'direct', host: mx.exchange, info };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error(`Falha ao entregar por MX para ${recipientDomain}`);
}

export async function sendOutboundEmail({
  db,
  senderUser,
  to,
  cc = '',
  bcc = '',
  subject = '(Sem assunto)',
  text = '',
  html = '',
  inReplyTo = '',
  attachments = [],
  draftId = null,
}) {
  const toList = parseRecipientList(to);
  const ccList = parseRecipientList(cc);
  const bccList = parseRecipientList(bcc);
  if (toList.length === 0) {
    throw new Error('Indica pelo menos um destinatário válido.');
  }

  const parsedAttachments = (attachments || []).map((att) => ({
    filename: att.filename || 'anexo.bin',
    contentType: att.contentType || 'application/octet-stream',
    content: Buffer.isBuffer(att.content)
      ? att.content
      : Buffer.from(att.contentBase64 || '', 'base64'),
  }));

  const allRecipients = [...new Set([...toList, ...ccList, ...bccList])];
  const senderDomainName = senderUser.email.split('@')[1];
  const senderDomain = await db.getDomain(senderDomainName);
  const messageId = `<${crypto.randomUUID()}@${senderDomainName}>`;
  const settings = await db.getSettings();
  const outboundMode = (settings.outbound_mode || 'local').toLowerCase();

  const dkimConfig =
    senderDomain && senderDomain.dkim_private_key
      ? {
          domainName: senderDomain.domain,
          keySelector: senderDomain.dkim_selector || 'novamail',
          privateKey: senderDomain.dkim_private_key,
        }
      : undefined;

  const mailOptions = {
    from: `"${senderUser.name}" <${senderUser.email}>`,
    to: toList.join(', '),
    ...(ccList.length ? { cc: ccList.join(', ') } : {}),
    ...(bccList.length ? { bcc: bccList.join(', ') } : {}),
    subject,
    text,
    ...(html ? { html } : {}),
    ...(parsedAttachments.length ? { attachments: parsedAttachments } : {}),
    messageId,
    ...(inReplyTo ? { inReplyTo } : {}),
  };

  const deliveryResults = [];
  const externalRecipients = [];

  for (const rcpt of allRecipients) {
    await db.upsertContact({ userId: senderUser.id, email: rcpt });
    const resolved = await db.resolveRecipient(rcpt);
    if (resolved) {
      const savedInbox = await db.insertEmail({
        userId: resolved.user.id,
        folder: 'inbox',
        messageId,
        inReplyTo,
        fromAddress: senderUser.email,
        fromName: senderUser.name,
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
      mailEvents.emitToUser(resolved.user.id, 'new_email', {
        email: savedInbox,
        counts: await db.getFolderCounts(resolved.user.id),
      });
      await db.recordAuditLog({
        direction: 'internal',
        fromAddress: senderUser.email,
        fromName: senderUser.name,
        toAddresses: toList,
        recipientAddress: rcpt,
        senderUserId: senderUser.id,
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
      if (!settings.relay_host) {
        throw new Error(
          'Modo Relay ativo, mas RELAY_HOST não está configurado nas definições Admin.'
        );
      }
      const transporter = nodemailer.createTransport({
        host: settings.relay_host,
        port: Number(settings.relay_port || 587),
        secure: settings.relay_secure === 'true',
        auth:
          settings.relay_user && settings.relay_pass
            ? { user: settings.relay_user, pass: settings.relay_pass }
            : undefined,
        ...(dkimConfig ? { dkim: dkimConfig } : {}),
      });
      await transporter.sendMail({
        ...mailOptions,
        to: externalRecipients.filter((r) => toList.includes(r)).join(', ') || externalRecipients.join(', '),
        cc: externalRecipients.filter((r) => ccList.includes(r)).join(', ') || undefined,
        bcc: externalRecipients.filter((r) => bccList.includes(r)).join(', ') || undefined,
      });
      for (const rcpt of externalRecipients) {
        deliveryResults.push({ recipient: rcpt, status: 'sent-via-relay' });
      }
    } else if (outboundMode === 'direct') {
      const byDomain = new Map();
      for (const rcpt of externalRecipients) {
        const dom = rcpt.split('@')[1];
        if (!byDomain.has(dom)) byDomain.set(dom, []);
        byDomain.get(dom).push(rcpt);
      }
      for (const [dom, rcpts] of byDomain.entries()) {
        await deliverDirectMx({
          mailOptions: { ...mailOptions, to: rcpts.join(', '), cc: undefined, bcc: undefined },
          recipientDomain: dom,
          dkimConfig,
        });
        for (const rcpt of rcpts) {
          deliveryResults.push({ recipient: rcpt, status: 'sent-direct-mx' });
        }
      }
    } else {
      for (const rcpt of externalRecipients) {
        deliveryResults.push({ recipient: rcpt, status: 'simulated-local-only' });
      }
    }
  }

  if (externalRecipients.length > 0) {
    for (const rcpt of externalRecipients) {
      await db.recordAuditLog({
        direction: 'outbound',
        fromAddress: senderUser.email,
        fromName: senderUser.name,
        toAddresses: toList,
        recipientAddress: rcpt,
        senderUserId: senderUser.id,
        subject,
        snippet: buildSnippet(text, html),
        textBody: text,
        htmlBody: html,
        source: `outbound-${outboundMode}`,
      });
    }
  }

  if (draftId) {
    await db.deleteEmailPermanently(Number(draftId), senderUser.id);
  }

  const sentEmail = await db.insertEmail({
    userId: senderUser.id,
    folder: 'sent',
    messageId,
    inReplyTo,
    fromAddress: senderUser.email,
    fromName: senderUser.name,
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

  return { sentEmail, deliveryResults, outboundMode };
}
