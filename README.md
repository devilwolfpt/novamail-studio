# NovaMail — Serviço de Email Gratuito e Auto-Hospedado

Um serviço completo de email (estilo Gmail / Outlook) para correr no teu próprio computador ou servidor doméstico de forma **100% gratuita**, preparado para receber emails de verificação (códigos OTP de plataformas como a Anthropic / Claude, GitHub, Discord, etc.) e enviar mensagens.

## Funcionalidades

- **Interface Webmail moderna** (Caixa de entrada, Enviados, Com Estrela, Arquivo, Spam, Lixo, Pesquisa e Tempo Real via SSE).
- **Extração automática de códigos OTP e links mágicos** no topo dos emails e na lista.
- **Aliases ilimitados + subendereçamento `+tag`** (ex: `claude@oteudominio`, `joao+claude@oteudominio`) e **Catch-all** por domínio.
- **Servidor SMTP de receção integrado** (porta configurável, ex: `25` ou `2525`).
- **Webhook HTTP (`/api/inbound`) + Cloudflare Email Worker** (`cloudflare/email-worker.js`) para receber emails **mesmo quando o teu ISP bloqueia a porta 25**.
- **Geração automática de chaves DKIM (RSA 2048)** e tabela de registos DNS (`MX`, `SPF`, `DKIM`, `DMARC`) no painel Admin.
- **Envio de emails** em modo `local` (testes), `relay` (Brevo 300/dia grátis, Mailjet 200/dia grátis, Gmail App Password) ou `direct` (SMTP porta 25).

---

## Arranque Rápido (Local)

1. Copia `.env.example` para `.env`:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Instala as dependências e inicia o servidor:
   ```powershell
   npm install
   npm start
   ```
3. Abre `http://localhost:3000` no navegador.
4. Entra com a conta inicial definida no `.env` (`admin@mail.local` / `admin1234`) e clica em **⚡ Simular Email Claude** no topo para ver a receção e extração do código OTP em ação.

Para testar receção real via protocolo SMTP local:
```powershell
npm run test:smtp
```

---

## Como Receber Emails Reais da Anthropic / Claude de Forma Gratuita (No Teu 2.º Computador)

Para que plataformas externas (como a Anthropic/Claude) consigam entregar emails no teu servidor, precisas de duas coisas: **um nome de domínio com registos MX** e **uma forma de o tráfego chegar ao teu 2.º computador**.

### 1. Nome de Domínio (Opções Gratuitas vs. Limitações Reais)

Um email precisa sempre de um domínio após o `@`:
- **Opções 100% gratuitas**:
  - **deSEC (`seu-nome.dedyn.io`)**: Gratuito, suporta registos MX/TXT/A.
  - **ClouDNS (`seu-nome.cloudns.be` / `.ip-ddns.com`)**: Gratuito, suporta registos MX.
  - **NIC.eu.org (`seu-nome.eu.org`)**: Domínio gratuito completo (compatível com Cloudflare!), mas a aprovação manual pode demorar algumas semanas.
  - **GitHub Student Developer Pack** (se fores estudante): inclui domínios gratuitos (`.me`, `.tech`, `.live`) por 1 ano.
- **Aviso importante sobre plataformas como a Anthropic/Claude**: Muitos serviços grandes usam listas anti-spam/anti-descartáveis que podem bloquear subdomínios gratuitos muito conhecidos (como `afraid.org` ou certos DDNS). Se um subdomínio gratuito for recusado no registo, um domínio próprio barato (ex: `.ovh` ou `.pt` promoções ~1€–5€/ano) ou um domínio `.eu.org` aprovado na Cloudflare resolve o problema de reputação.

### 2. Receber Emails no Teu 2.º Computador (Mesmo Com Porta 25 Bloqueada pelo ISP)

A maioria dos operadores em Portugal (MEO, NOS, Vodafone) bloqueia a porta `25` em ligações residenciais. Tens **2 formas gratuitas** de ligar o NovaMail ao mundo:

#### Opção A (Recomendada, 100% Gratuita, Funciona Atrás de Qualquer Router/ISP): Cloudflare Email Routing + Cloudflare Tunnel
Não precisas de abrir portas no router nem de ter porta 25 aberta!
1. Adiciona o teu domínio à **Cloudflare** (plano Free).
2. No teu 2.º computador (o servidor), instala o **`cloudflared`** (gratuito) e aponta `https://mail.oteudominio` para `http://localhost:3000` (o NovaMail).
3. Na Cloudflare, ativa **Email -> Email Routing** (100% gratuito) e cria um **Email Worker** usando o ficheiro [`cloudflare/email-worker.js`](cloudflare/email-worker.js) com:
   - `NOVAMAIL_WEBHOOK_URL` = `https://mail.oteudominio/api/inbound`
   - `NOVAMAIL_WEBHOOK_SECRET` = o valor de `WEBHOOK_SECRET` no teu `.env`
4. Adiciona o domínio no painel **⚙️ Domínios, DNS & Servidor** do NovaMail. Todos os emails enviados para `*@oteudominio` entram pela Cloudflare, passam pelo Worker e caem em segundos na tua caixa de entrada local!

#### Opção B (SMTP Direto na Porta 25)
Se o teu 2.º computador estiver numa rede sem bloqueio de porta 25 (ou numa VPS gratuita como **Oracle Cloud Always Free**):
1. Define `SMTP_PORT=25` no `.env` (em Linux, usa `setcap` ou corre com permissões de porta privilegiada / redireciona porta `25 -> 2525` na firewall).
2. Abre a porta TCP `25` no router/firewall para o IP desse computador.
3. No DNS do teu domínio (ex: `dedyn.io` ou ClouDNS), cria:
   - Registo `A`: `mail.oteudominio` -> `<Teu IP Público>`
   - Registo `MX`: `@` -> `10 mail.oteudominio`

### 3. Enviar Emails Sem Cair no Spam (Relay Gratuito)
IPs residenciais são quase sempre bloqueados ao enviar diretamente para Gmail/Outlook. Para enviar emails gratuitamente com alta entregabilidade:
1. Cria uma conta gratuita na **Brevo** (300 emails/dia grátis), **Mailjet** (200/dia grátis) ou **Resend** (100/dia grátis).
2. No painel **⚙️ Domínios, DNS & Servidor** do NovaMail, muda o Modo de Envio para **Relay SMTP Gratuito** e coloca as credenciais SMTP fornecidas.


---

## Alojamento Gratuito na Cloud (Render Free + Account Services D1)

Como o plano gratuito da **Render** reinicia o contentor após 15 minutos de inatividade (apagando discos locais), o **NovaMail** suporta agora guardar **todas as caixas de email, mensagens, anexos, aliases, regras, contactos e auditoria** na base de dados **Cloudflare D1** do teu projeto **Account Services**, associadas ao `sso_uid` (Firebase UID) e `sso_email` de cada utilizador.

### Passo 1 — Aplicar a migração D1 e atualizar o Worker no `Account Services`
Na pasta `Account Services`:
```powershell
npx wrangler d1 migrations apply account-services-billing --remote
npx wrangler secret put NOVAMAIL_DB_SECRET
npx wrangler deploy
```
*(Guarda a chave que definiste em `NOVAMAIL_DB_SECRET` — vais colocá-la na Render como `ACCOUNT_SERVICES_DB_SECRET`.)*

### Passo 2 — Publicar o NovaMail na Render (Plano Free)
1. Sobe este repositório (`mail services`) para o GitHub (certifica-te que `.env` e `data/` estão ignorados pelo `.gitignore`).
2. Na [Render](https://render.com), cria um **Blueprint** (lê automaticamente o `render.yaml`) ou um **Web Service** (`npm install` / `npm start`, Health Check `/api/health`).
3. Nas **Environment Variables** da Render, confirma:
   - `DB_DRIVER=d1`
   - `DISABLE_SMTP_SERVER=true`
   - `ACCOUNT_SERVICES_DB_URL=https://account-services-mail-admin.<teu-subdominio>.workers.dev`
   - `ACCOUNT_SERVICES_DB_SECRET=<o segredo definido no wrangler>`
   - `FIREBASE_PROJECT_ID=account-services-3e9da`
   - `CF_PULL_URL=https://novamail-worker.nai-account-services.workers.dev`
   - `WEBHOOK_SECRET=<o mesmo WEBHOOK_SECRET do novamail-worker>`
   - `DEFAULT_DOMAIN=naile.dpdns.org`
4. *(Opcional — entrega instantânea em tempo real na Render)*: no teu `novamail-worker` da Cloudflare, configura `NOVAMAIL_WEBHOOK_URL` para `https://<tua-app>.onrender.com/api/inbound`. Mesmo que a Render esteja a dormir, a fila KV `NOVAMAIL_QUEUE` guarda os emails e sincroniza assim que abres o NovaMail!
