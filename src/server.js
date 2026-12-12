import { getConfig } from './config.js';
import { MailDatabase } from './db.js';
import { createInboundSmtpServer } from './smtp.js';
import { createApp } from './app.js';
import { cloudflareManager } from './cloudflare.js';
import { cfPoller } from './cf-poller.js';

async function main() {
  const config = getConfig();
  const dbSource =
    config.dbDriver === 'd1'
      ? {
          driver: 'd1',
          url: config.accountServicesDbUrl,
          secret: config.accountServicesDbSecret,
        }
      : config.dbPath;
  const db = new MailDatabase(dbSource, config);
  await db.init();
  console.log(
    `[DB] Driver ativo: ${db.driverName === 'd1' ? 'Account Services Cloud D1' : `SQLite local (${config.dbPath})`}`
  );

  const smtpStatus = {
    running: false,
    port: config.smtpPort,
    host: config.smtpHost,
    error: null,
  };

  let smtpServer = null;
  if (!config.disableSmtpServer) {
    smtpServer = createInboundSmtpServer({
      db,
      host: config.smtpHost,
      port: config.smtpPort,
    });

    try {
      const info = await smtpServer.start();
      smtpStatus.running = true;
      smtpStatus.port = info.port;
      console.log(`[SMTP] Servidor SMTP a escutar em ${config.smtpHost}:${info.port}`);
    } catch (err) {
      smtpStatus.running = false;
      smtpStatus.error = err.message;
      console.warn(
        `[SMTP] Aviso: Não foi possível iniciar SMTP na porta ${config.smtpPort} (${err.message}). O Webmail e o Webhook /api/inbound continuam ativos!`
      );
    }
  } else {
    smtpStatus.error = 'Desativado em modo HTTP PaaS (Render)';
    console.log('[SMTP] Desativado (modo PaaS HTTP — receção ativa via Cloudflare Worker/Webhook).');
  }

  const app = createApp({ db, config, smtpStatus });
  const httpServer = app.listen(config.webPort, config.webHost, () => {
    console.log(`[Webmail] NovaMail disponível em http://localhost:${config.webPort}`);
    console.log(`[Auth] Conta admin inicial: ${config.adminEmail} / ${config.adminPassword}`);
    console.log(`[Webhook] Endpoint para Cloudflare Email Worker: POST /api/inbound`);
  });

  const settings = await db.getSettings();
  const savedCfToken = process.env.CLOUDFLARE_TUNNEL_TOKEN || settings.cf_tunnel_token;
  if (savedCfToken && !process.env.RENDER) {
    cloudflareManager
      .startTokenTunnel(savedCfToken)
      .then((st) => {
        console.log(
          `[Cloudflare] Túnel permanente ${st.connected ? 'conectado!' : 'iniciado.'}`
        );
      })
      .catch((err) => console.warn('[Cloudflare] Erro ao iniciar túnel:', err.message));
  }

  const pullUrl = process.env.CF_PULL_URL || settings.cf_pull_url;
  if (pullUrl) {
    if (process.env.CF_PULL_URL && settings.cf_pull_url !== process.env.CF_PULL_URL) {
      await db.setSetting('cf_pull_url', process.env.CF_PULL_URL);
    }
    await cfPoller.start({ db, config });
    console.log(`[Cloudflare] Modo Pull HTTPS ativo (${pullUrl})`);
  }

  const shutdown = async () => {
    console.log('\nA encerrar NovaMail...');
    cfPoller.stop();
    cloudflareManager.stopQuickTunnel();
    cloudflareManager.stopTokenTunnel();
    if (smtpServer) await smtpServer.stop();
    httpServer.closeAllConnections?.();
    httpServer.close(async () => {
      await db.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Erro fatal ao iniciar NovaMail:', err);
  process.exit(1);
});
