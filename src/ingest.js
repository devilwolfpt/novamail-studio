import { simpleParser } from 'mailparser';
import { buildSnippet, extractVerificationInfo } from './otp.js';
import { mailEvents } from './events.js';
import { normalizeAddress } from './db.js';

function extractAddresses(addressObj) {
  if (!addressObj || !Array.isArray(addressObj.value)) return [];
  return addressObj.value
    .map((entry) => normalizeAddress(entry.address || ''))
    .filter(Boolean);
}

function formatHeaders(headersMap) {
  if (!headersMap) return '';
  const lines = [];
  for (const [key, val] of headersMap.entries()) {
    const strVal = typeof val === 'string' ? val : JSON.stringify(val);
    lines.push(`${key}: ${strVal}`);
  }
  return lines.join('\n');
}

/**
 * Parses a raw RFC822 email and delivers it to every resolved local mailbox.
 */
export async function ingestRawEmail({
  db,
  rawBuffer,
  envelopeRecipients = [],
  envelopeFrom = '',
  source = 'smtp',
  authStatus = {},
}) {
  const parsed = await simpleParser(rawBuffer);

  const fromEntry = parsed.from?.value?.[0];
  const fromAddress = normalizeAddress(fromEntry?.address || envelopeFrom || 'unknown@unknown');
  const fromName = fromEntry?.name || '';

  const toAddresses = extractAddresses(parsed.to);
  const ccAddresses = extractAddresses(parsed.cc);

  // Use envelope recipients if available (important for Bcc / aliases), otherwise To + Cc headers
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
    contentType: att.contentType || 'application/octet-stream',
    content: att.content,
  }));

  const rawHeaders = formatHeaders(parsed.headers);
  const authResultsHeader = parsed.headers?.get('authentication-results');
  const mergedAuthStatus = {
    source,
    ...authStatus,
    ...(authResultsHeader ? { authenticationResults: String(authResultsHeader) } : {}),
  };

  const delivered = [];
  const seenUserIds = new Set();

  for (const rcpt of candidateRecipients) {
    const resolved = await db.resolveRecipient(rcpt);
    if (!resolved) continue;
    // Avoid duplicating the same email into the same user's inbox if multiple aliases target them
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
      authStatus: { ...mergedAuthStatus, matchedVia: resolved.via },
      rawHeaders,
      isRead: false,
      sizeBytes: Buffer.byteLength(rawBuffer),
      attachments,
      receivedAt: parsed.date ? parsed.date.getTime() : Date.now(),
    });

    mailEvents.emitToUser(resolved.user.id, 'new_email', {
      email: saved,
      counts: await db.getFolderCounts(resolved.user.id),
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
