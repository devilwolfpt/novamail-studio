import nodemailer from 'nodemailer';
import { getConfig } from '../src/config.js';

const config = getConfig();
const target = process.argv[2] || config.adminEmail;
const code = String(Math.floor(100000 + Math.random() * 900000));

async function main() {
  const transporter = nodemailer.createTransport({
    host: '127.0.0.1',
    port: config.smtpPort,
    secure: false,
    tls: { rejectUnauthorized: false },
  });

  const info = await transporter.sendMail({
    from: '"Anthropic" <no-reply@mail.anthropic.com>',
    to: target,
    subject: `Your Claude verification code is ${code}`,
    text: `Your verification code is: ${code}\n\nVerify here: https://claude.ai/magic-link?token=test-${code}`,
    html: `
      <div style="font-family:sans-serif;padding:20px">
        <h2>Sign in to Claude</h2>
        <p>Your login code is:</p>
        <p style="font-size:28px;font-weight:bold;letter-spacing:4px">${code}</p>
      </div>
    `,
  });

  console.log(`Email SMTP enviado para ${target} (porta ${config.smtpPort})!`);
  console.log(`Código OTP enviado: ${code}`);
  console.log(`MessageId: ${info.messageId}`);
}

main().catch((err) => {
  console.error('Erro ao enviar email SMTP de teste:', err.message);
  process.exit(1);
});
