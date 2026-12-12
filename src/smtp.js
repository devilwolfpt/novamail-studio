import { SMTPServer } from 'smtp-server';
import { ingestRawEmail } from './ingest.js';
import { normalizeAddress } from './db.js';

const MAX_EMAIL_BYTES = 25 * 1024 * 1024; // 25 MB

export function createInboundSmtpServer({ db, host = '0.0.0.0', port = 2525, logger = console }) {
  const server = new SMTPServer({
    name: 'NovaMail SMTP',
    banner: 'NovaMail ESMTP Service Ready',
    authOptional: true,
    disabledCommands: ['AUTH'],
    size: MAX_EMAIL_BYTES,
    onRcptTo(address, _session, callback) {
      Promise.resolve(db.resolveRecipient(address.address))
        .then((resolved) => {
          if (!resolved) {
            const err = new Error(`550 5.1.1 Mailbox unavailable: ${address.address}`);
            err.responseCode = 550;
            return callback(err);
          }
          return callback();
        })
        .catch((err) => callback(err));
    },
    onData(stream, session, callback) {
      const chunks = [];
      let totalBytes = 0;

      stream.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes <= MAX_EMAIL_BYTES) {
          chunks.push(chunk);
        }
      });

      stream.on('end', async () => {
        if (totalBytes > MAX_EMAIL_BYTES) {
          const err = new Error('552 5.3.4 Message size exceeds fixed maximum message size');
          err.responseCode = 552;
          return callback(err);
        }
        try {
          const rawBuffer = Buffer.concat(chunks);
          const envelopeRecipients = (session.envelope.rcptTo || []).map((r) =>
            normalizeAddress(r.address)
          );
          const envelopeFrom = session.envelope.mailFrom
            ? normalizeAddress(session.envelope.mailFrom.address)
            : '';

          const result = await ingestRawEmail({
            db,
            rawBuffer,
            envelopeRecipients,
            envelopeFrom,
            source: 'smtp',
            authStatus: {
              remoteAddress: session.remoteAddress || '',
              hostNameAppearsAs: session.hostNameAppearsAs || '',
              tls: Boolean(session.secure),
            },
          });

          if (result.delivered.length === 0) {
            const err = new Error('550 5.1.1 No valid local recipients');
            err.responseCode = 550;
            return callback(err);
          }

          logger.log(
            `[SMTP] Email recebido "${result.subject}" -> ${result.delivered
              .map((d) => d.recipient)
              .join(', ')}${result.otpCode ? ` [OTP: ${result.otpCode}]` : ''}`
          );
          return callback();
        } catch (err) {
          logger.error('[SMTP] Erro ao processar email:', err);
          const smtpErr = new Error('451 4.3.0 Temporary local error processing message');
          smtpErr.responseCode = 451;
          return callback(smtpErr);
        }
      });
    },
  });

  server.on('error', (err) => {
    logger.error('[SMTP] Erro no servidor:', err.message);
  });

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err) => {
          reject(err);
        };
        server.once('error', onError);
        server.listen(port, host, () => {
          server.removeListener('error', onError);
          const addr = server.server.address();
          resolve({ port: typeof addr === 'object' && addr ? addr.port : port, host });
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
