const state = {
  user: null,
  accounts: [],
  domains: [],
  aliases: [],
  labels: [],
  contacts: [],
  rules: [],
  counts: {},
  emails: [],
  selectedIds: new Set(),
  selectedEmail: null,
  view: 'mail',
  folder: 'inbox',
  category: '',
  activeLabelId: null,
  filter: '',
  sort: 'newest',
  searchQuery: '',
  eventSource: null,
  showPlainText: false,
  showRawHeaders: false,
  compose: {
    open: false,
    minimized: false,
    expanded: false,
    draftId: null,
    inReplyTo: '',
    attachments: [],
    minimizedDrafts: [],
  },
  linkingSso: false,
  addingAccount: false,
};

const FOLDER_TITLES = {
  inbox: 'Caixa de entrada',
  starred: 'Com estrela',
  snoozed: 'Suspenso',
  important: 'Importante',
  sent: 'Enviado',
  drafts: 'Rascunhos',
  all: 'Todo o correio',
  archive: 'Arquivo',
  spam: 'Spam',
  trash: 'Lixo',
};

const $ = (id) => document.getElementById(id);
const ms = (name, cls = 'sm') =>
  `<span class="material-symbols-rounded ${cls}">${name}</span>`;

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erro HTTP ${res.status}`);
  return data;
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString('pt-PT', { day: '2-digit', month: 'short' });
}

function getDateBucket(ts) {
  const d = new Date(ts);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterday = today - 86400000;
  const weekAgo = today - 7 * 86400000;
  if (d.getTime() >= today) return 'Hoje';
  if (d.getTime() >= yesterday) return 'Ontem';
  if (d.getTime() >= weekAgo) return 'Esta semana';
  return 'Mais antigos';
}

function copyText(text, label = 'Copiado!') {
  navigator.clipboard.writeText(text).then(
    () => showToast(label),
    () => showToast('Não foi possível copiar.')
  );
}

function syncThemeIcon() {
  const icon = $('theme-icon');
  if (icon) {
    icon.textContent = document.body.classList.contains('dark') ? 'light_mode' : 'dark_mode';
  }
}

// --- Boot & Account Services SSO ---
function setupAccountServicesSSO() {
  if (!window.AccountServicesSSO) {
    $('sso-divider')?.classList.add('hidden');
    return;
  }

  window.AccountServicesSSO.init({
    appName: 'NovaMail Studio',
    ssoOrigin: 'https://devilwolfpt.github.io/Account-Services/',
    mode: 'popup',
    scopes: ['profile', 'email'],
    onLogin: async (ssoUser) => {
      // Handle when logging in from Auth screen, adding another account, or explicitly linking from Profile
      if (state.user && !state.linkingSso && !state.addingAccount) return;
      const linkExisting = Boolean(state.user && state.linkingSso);
      state.linkingSso = false;
      state.addingAccount = false;

      let ssoToken = null;
      try {
        const cached = JSON.parse(localStorage.getItem('as_sso_session_cache') || 'null');
        if (cached?.token) ssoToken = cached.token;
      } catch {}

      try {
        await api('/api/auth/sso', {
          method: 'POST',
          body: JSON.stringify({ ssoToken, user: ssoUser, linkExisting }),
        });
        const me = await api('/api/auth/me');
        enterApp(me);
        if (linkExisting) {
          switchView('profile');
          showToast(`Conta ligada a Account Services (${ssoUser.email})!`);
        } else {
          showToast(`Sessão iniciada como ${ssoUser.name || ssoUser.email}!`);
        }
      } catch (err) {
        if ($('auth-error')) {
          $('auth-error').textContent = err.message;
          $('auth-error').classList.remove('hidden');
        }
        showToast(err.message);
      }
    },
  });

  window.AccountServicesSSO.renderButton('#account-services-btn', {
    text: 'Entrar com Account Services',
  });
}

async function init() {
  if (localStorage.getItem('novamail_theme') === 'dark') {
    document.body.classList.add('dark');
  }
  if (localStorage.getItem('novamail_rail_expanded') === '1') {
    document.body.classList.add('rail-expanded');
  }
  syncThemeIcon();

  try {
    const pub = await api('/api/public-config');
    state.domains = pub.domains || [];
    $('reg-domain').innerHTML = state.domains
      .map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`)
      .join('');
    if (!pub.allowPublicSignup) $('tab-register').classList.add('hidden');
  } catch {}

  let loggedIn = false;
  try {
    const me = await api('/api/auth/me');
    enterApp(me);
    loggedIn = true;
  } catch {
    showAuthScreen();
  }

  setupAccountServicesSSO();
  if (!loggedIn && window.AccountServicesSSO?.isLoggedIn()) {
    // Wait for post-redirect or cached SSO if user wasn't logged into NovaMail
  }
}

function showAuthScreen({ allowBack = false } = {}) {
  if (!allowBack && state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  state.addingAccount = allowBack;
  $('btn-auth-back')?.classList.toggle('hidden', !allowBack);
  $('account-popover')?.classList.add('hidden');
  $('app-screen').classList.add('hidden');
  $('auth-screen').classList.remove('hidden');
}

function enterApp(meData) {
  state.user = meData.user;
  state.accounts = meData.accounts || [meData.user];
  state.addingAccount = false;
  state.selectedIds.clear();
  state.selectedEmail = null;
  state.counts = meData.counts || {};
  state.aliases = meData.aliases || [];
  state.labels = meData.labels || [];
  state.contacts = meData.contacts || [];
  state.rules = meData.rules || [];
  if (meData.domains) state.domains = meData.domains;

  $('auth-screen').classList.add('hidden');
  $('app-screen').classList.remove('hidden');
  $('account-popover')?.classList.add('hidden');
  const avatarBtn = $('btn-open-profile');
  if (state.user.avatar_url) {
    avatarBtn.innerHTML = `<img src="${escapeHtml(state.user.avatar_url)}" alt="Avatar" />`;
  } else {
    avatarBtn.innerHTML = `<span id="user-avatar-letter">${escapeHtml((state.user.name?.[0] || state.user.email[0] || 'U').toUpperCase())}</span>`;
  }
  $('sidebar-account-email').textContent = state.user.email;
  $('compose-from-display').textContent = `${state.user.name} <${state.user.email}>`;

  const isAdmin = state.user.role === 'admin';
  $('rail-admin-btn').classList.toggle('hidden', !isAdmin);
  $('rail-audit-btn').classList.toggle('hidden', !isAdmin);
  $('waffle-admin-btn')?.classList.toggle('hidden', !isAdmin);
  $('waffle-audit-btn')?.classList.toggle('hidden', !isAdmin);

  renderContactsDatalist();
  renderCounts();
  renderLabelsSidebar();
  renderReadingPane();
  switchView('mail');
  connectEvents();
}

async function logoutAccount(all = false) {
  const res = await api('/api/auth/logout', {
    method: 'POST',
    body: JSON.stringify({ all }),
  });
  window.AccountServicesSSO?.logout(false);
  if (res.remainingUserId) {
    const me = await api('/api/auth/me');
    enterApp(me);
    showToast(`Sessão terminada. Agora estás em ${me.user.email}`);
  } else {
    state.user = null;
    state.accounts = [];
    showAuthScreen({ allowBack: false });
    showToast('Sessão terminada.');
  }
}

function renderAccountPopover() {
  const pop = $('account-popover');
  const u = state.user;
  if (!u || !pop) return;

  const avatarHtml = u.avatar_url
    ? `<img src="${escapeHtml(u.avatar_url)}" alt="" />`
    : escapeHtml((u.name?.[0] || u.email[0] || 'U').toUpperCase());

  const totalKb = Math.max(1, Math.round((state.counts?.totalBytes || 0) / 1024));
  const totalEmails = state.counts?.totalEmails || 0;
  const publicDom = state.domains.find((d) => !d.endsWith('.local')) || state.domains[0] || 'mail.local';

  const othersHtml = (state.accounts || [])
    .map((acc) => {
      const isCurr = acc.id === u.id;
      const av = acc.avatar_url
        ? `<img src="${escapeHtml(acc.avatar_url)}" alt="" />`
        : escapeHtml((acc.name?.[0] || acc.email[0] || 'U').toUpperCase());
      return `
        <button type="button" class="acct-item ${isCurr ? 'active' : ''}" data-switch-uid="${acc.id}">
          <div style="display:flex;align-items:center;gap:10px;min-width:0">
            <div class="pop-avatar" style="width:32px;height:32px;font-size:12px">${av}</div>
            <div style="min-width:0">
              <div style="font-weight:700;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(acc.name)}</div>
              <div style="font-size:11.5px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(acc.email)}</div>
            </div>
          </div>
          ${acc.unreadInbox ? `<span class="f-badge">${acc.unreadInbox}</span>` : isCurr ? ms('check', 'sm') : ''}
        </button>`;
    })
    .join('');

  pop.innerHTML = `
    <div class="pop-top-close">
      <span>${escapeHtml(u.sso_email ? `Account Services · ${u.sso_email}` : u.role === 'admin' ? 'Conta Local Admin' : 'NovaMail')}</span>
      <button id="pop-close-btn" class="icon-mini-btn" type="button" title="Fechar">${ms('close', 'sm')}</button>
    </div>

    <div class="pop-card">
      <div class="pop-profile-row">
        <div class="pop-avatar-wrap">
          <div class="pop-avatar">${avatarHtml}</div>
          <button id="pop-edit-avatar" class="pop-avatar-edit" type="button" title="Editar perfil">
            ${ms('edit', 'xs')}
          </button>
        </div>
        <div style="min-width:0;flex:1">
          <div style="font-weight:700;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(u.name)}</div>
          <div id="pop-copy-email" style="font-size:12.5px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer" title="Clica para copiar">
            ${escapeHtml(u.email)}
          </div>
        </div>
        <button id="pop-toggle-accounts" class="icon-btn" type="button" title="Ver contas ligadas" style="background:var(--bg)">
          ${ms('keyboard_arrow_up', 'sm')}
        </button>
      </div>

      <div id="pop-accounts-drawer" class="pop-accounts-drawer">
        ${othersHtml}
      </div>

      <button id="pop-manage-profile" class="pop-manage-pill" type="button">
        ${ms('manage_accounts', 'sm')}
        <span>Gerir Conta NovaMail</span>
      </button>
    </div>

    <div class="pop-card list-group">
      <button id="pop-add-account" class="pop-action-row" type="button">
        <span class="pop-circle-icon">${ms('add', 'sm')}</span>
        <span>Adicionar outra conta</span>
      </button>
      <button id="pop-logout-one" class="pop-action-row" type="button">
        <span class="pop-circle-icon" style="color:var(--text-muted);background:transparent">${ms('logout', 'sm')}</span>
        <span>Terminar sessão</span>
      </button>
      ${state.accounts.length > 1 ? `
        <button id="pop-logout-all" class="pop-action-row" type="button" style="color:var(--danger)">
          <span class="pop-circle-icon" style="color:var(--danger);background:transparent">${ms('logout', 'sm')}</span>
          <span>Terminar sessão de todas (${state.accounts.length})</span>
        </button>` : ''}
    </div>

    <div class="pop-card list-group">
      <button id="pop-open-domain" class="pop-action-row" type="button">
        <span class="c-blue">${ms('cloud_done', 'sm')}</span>
        <span>Domínio ativo: <strong>${escapeHtml(publicDom)}</strong></span>
      </button>
    </div>

    <div class="pop-card list-group">
      <div class="pop-action-row" style="cursor:default">
        <span class="c-green">${ms('cloud', 'sm')}</span>
        <span>Guardados ${totalEmails} emails (${totalKb} KB locais)</span>
      </div>
    </div>

    <div class="pop-footer">
      <span>NovaMail Studio</span>
      <span>•</span>
      <span>Privacidade &amp; Isolamento</span>
    </div>`;

  $('pop-close-btn').addEventListener('click', () => pop.classList.add('hidden'));
  $('pop-copy-email').addEventListener('click', () => copyText(u.email, `Email copiado: ${u.email}`));
  $('pop-edit-avatar').addEventListener('click', () => {
    pop.classList.add('hidden');
    switchView('profile');
  });
  $('pop-toggle-accounts').addEventListener('click', () => {
    const drawer = $('pop-accounts-drawer');
    const isHidden = drawer.classList.toggle('hidden');
    $('pop-toggle-accounts').innerHTML = ms(isHidden ? 'keyboard_arrow_down' : 'keyboard_arrow_up', 'sm');
  });

  pop.querySelectorAll('[data-switch-uid]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const uid = Number(btn.dataset.switchUid);
      if (uid === u.id) {
        pop.classList.add('hidden');
        return;
      }
      await api('/api/auth/switch', {
        method: 'POST',
        body: JSON.stringify({ userId: uid }),
      });
      const me = await api('/api/auth/me');
      enterApp(me);
      showToast(`Conta alterada para ${me.user.email}`);
    });
  });

  $('pop-add-account').addEventListener('click', () => {
    showAuthScreen({ allowBack: true });
  });
  $('pop-manage-profile').addEventListener('click', () => {
    pop.classList.add('hidden');
    switchView('profile');
  });
  $('pop-open-domain').addEventListener('click', () => {
    pop.classList.add('hidden');
    switchView(u.role === 'admin' ? 'admin' : 'aliases');
  });
  $('pop-logout-one').addEventListener('click', () => logoutAccount(false));
  if ($('pop-logout-all')) {
    $('pop-logout-all').addEventListener('click', () => logoutAccount(true));
  }
}

function connectEvents() {
  if (state.eventSource) state.eventSource.close();
  const es = new EventSource('/api/events');
  es.addEventListener('new_email', (ev) => {
    const payload = JSON.parse(ev.data);
    state.counts = payload.counts || state.counts;
    renderCounts();
    if (state.view === 'mail' && state.folder === 'inbox') {
      loadEmails();
    }
    const otp = payload.email?.otp_code ? ` • Código: ${payload.email.otp_code}` : '';
    showToast(`Novo email: ${payload.email?.subject || ''}${otp}`);
  });
  state.eventSource = es;
}

// --- View Switching ---
function closeMobileSidebar() {
  $('folder-sidebar')?.classList.remove('open');
  $('mobile-sidebar-backdrop')?.classList.add('hidden');
}

function closeMobileReading() {
  document.body.classList.remove('mobile-reading');
}

function switchView(viewName) {
  state.view = viewName;
  closeMobileSidebar();
  if (viewName !== 'mail') closeMobileReading();
  document.querySelectorAll('.rail-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === viewName);
  });
  if (viewName === 'mail') {
    $('view-mail').classList.remove('hidden');
    $('view-secondary').classList.add('hidden');
    loadEmails();
  } else {
    $('view-mail').classList.add('hidden');
    $('view-secondary').classList.remove('hidden');
    renderSecondaryView(viewName);
  }
}

// --- Counts & Labels ---
function renderCounts() {
  const c = state.counts || {};
  $('cnt-unread-inbox').textContent = c.unreadInbox || 0;
  $('cnt-unread-inbox').style.display = c.unreadInbox ? 'inline-block' : 'none';
  $('cnt-sent').textContent = c.sent || 0;
  $('cnt-drafts').textContent = c.drafts || 0;
  $('cnt-starred').textContent = c.starred || 0;
  $('cnt-snoozed').textContent = c.snoozed || 0;
  $('cnt-important').textContent = c.important || 0;
  $('cnt-archive').textContent = c.archive || 0;
  $('cnt-all').textContent = c.all || 0;
  $('cnt-spam').textContent = c.spam || 0;
  $('cnt-trash').textContent = c.trash || 0;

  const cats = c.categories || {};
  $('cat-cnt-primary').textContent = cats.primary ? `${cats.primary}` : '';
  $('cat-cnt-updates').textContent = cats.updates ? `${cats.updates} novas` : '';
  $('cat-cnt-promotions').textContent = cats.promotions ? `${cats.promotions} novas` : '';
  $('cat-cnt-social').textContent = cats.social ? `${cats.social} novas` : '';
}

function renderLabelsSidebar() {
  const container = $('labels-sidebar-list');
  container.innerHTML = state.labels
    .map(
      (l) => `
      <button class="folder-item ${state.activeLabelId === l.id ? 'active' : ''}" data-label-id="${l.id}">
        <span class="f-label"><span class="label-dot" style="background:${escapeHtml(l.color)}"></span>${escapeHtml(l.name)}</span>
      </button>`
    )
    .join('');

  container.querySelectorAll('[data-label-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeLabelId = Number(btn.dataset.labelId);
      state.folder = 'all';
      state.category = '';
      closeMobileReading();
      switchView('mail');
      updateFolderUI();
    });
  });

  const menu = $('label-menu');
  menu.innerHTML = state.labels.length
    ? state.labels
        .map(
          (l) => `
        <button type="button" data-apply-label="${l.id}">
          <span class="label-dot" style="background:${escapeHtml(l.color)}"></span>
          ${escapeHtml(l.name)}
        </button>`
        )
        .join('')
    : '<div style="padding:8px;font-size:12px;color:var(--text-muted)">Sem marcadores</div>';

  menu.querySelectorAll('[data-apply-label]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      menu.classList.add('hidden');
      const labelId = Number(btn.dataset.applyLabel);
      const ids = getTargetIds();
      if (!ids.length) return showToast('Seleciona ou abre um email primeiro.');
      await api('/api/emails/bulk', {
        method: 'POST',
        body: JSON.stringify({ ids, action: 'addLabel', value: labelId }),
      });
      loadEmails();
      if (state.selectedEmail) openEmail(state.selectedEmail.id, false);
      showToast('Etiqueta aplicada!');
    });
  });
}

function renderContactsDatalist() {
  $('contacts-datalist').innerHTML = state.contacts
    .map((c) => `<option value="${escapeHtml(c.email)}">${escapeHtml(c.name || c.email)}</option>`)
    .join('');
}

function updateFolderUI() {
  document.querySelectorAll('.folder-item[data-folder]').forEach((b) => {
    b.classList.toggle('active', !state.activeLabelId && b.dataset.folder === state.folder);
  });
  $('category-tabs').classList.toggle('hidden', state.folder !== 'inbox' || Boolean(state.activeLabelId));
  const activeLbl = state.labels.find((l) => l.id === state.activeLabelId);
  $('list-folder-heading').textContent = activeLbl
    ? `Marcador: ${activeLbl.name}`
    : FOLDER_TITLES[state.folder] || state.folder;
}

// --- Emails List ---
async function loadEmails() {
  updateFolderUI();
  const params = new URLSearchParams({
    folder: state.folder,
    category: state.category,
    filter: state.filter,
    sort: state.sort,
    q: state.searchQuery,
  });
  if (state.activeLabelId) params.set('labelId', String(state.activeLabelId));

  const data = await api(`/api/emails?${params.toString()}`);
  state.emails = data.emails || [];
  state.counts = data.counts || state.counts;
  renderCounts();
  renderEmailList();
}

function renderEmailList() {
  const list = $('email-list');
  updateBulkIndicator();

  if (!state.emails.length) {
    list.innerHTML = `
      <div class="reading-empty" style="padding:56px 16px">
        <div class="empty-illustration" style="width:60px;height:60px;border-radius:18px">
          ${ms('inbox', '')}
        </div>
        <p style="margin:0;font-size:13.5px">Sem mensagens nesta vista.</p>
      </div>`;
    return;
  }

  const labelMap = new Map(state.labels.map((l) => [l.id, l]));
  let lastBucket = null;
  const htmlParts = [];

  for (const em of state.emails) {
    const bucket = em.is_pinned ? 'Fixados' : getDateBucket(em.received_at);
    if (bucket !== lastBucket) {
      htmlParts.push(`<div class="date-group-header">${bucket}</div>`);
      lastBucket = bucket;
    }

    const sender = state.folder === 'sent'
      ? `Para: ${(em.to_addresses || []).join(', ')}`
      : em.from_name || em.from_address;
    const initial = (sender[0] || '?').toUpperCase();
    const isChecked = state.selectedIds.has(em.id);
    const isSelected = state.selectedEmail?.id === em.id;

    const labelChips = (em.labels || [])
      .map((lid) => labelMap.get(lid))
      .filter(Boolean)
      .map((l) => `<span class="chip chip-label" style="background:${escapeHtml(l.color)}">${escapeHtml(l.name)}</span>`)
      .join('');

    htmlParts.push(`
      <div class="email-row ${em.is_read ? '' : 'unread'} ${isSelected ? 'selected' : ''}" data-id="${em.id}">
        <div class="row-controls">
          <input type="checkbox" class="row-check" data-check-id="${em.id}" ${isChecked ? 'checked' : ''} />
          <button type="button" class="icon-mini-btn row-star ${em.is_starred ? 'starred' : ''}" data-star-id="${em.id}" title="Estrela">
            ${ms('star', 'sm')}
          </button>
        </div>
        <div class="row-avatar">${escapeHtml(initial)}</div>
        <div class="row-content">
          <div class="row-top">
            <span class="row-sender">${escapeHtml(sender)}</span>
            <span class="row-time">${em.is_pinned ? ms('push_pin', 'xs c-blue') : ''}${em.attachment_count ? ms('attach_file', 'xs') : ''}${formatTime(em.received_at)}</span>
          </div>
          <div class="row-subject">${em.folder === 'drafts' ? '<span style="color:var(--danger)">[Rascunho] </span>' : ''}${escapeHtml(em.subject)}</div>
          <div class="row-snippet">${escapeHtml(em.snippet)}</div>
          <div class="row-chips">
            ${em.otp_code ? `<span class="chip chip-otp" data-copy-otp="${escapeHtml(em.otp_code)}" title="Clica para copiar">${ms('key', 'xs')} ${escapeHtml(em.otp_code)}</span>` : ''}
            ${em.recipient_address && em.recipient_address !== state.user.email && state.folder !== 'sent' ? `<span class="chip chip-alias">${ms('arrow_forward', 'xs')} ${escapeHtml(em.recipient_address)}</span>` : ''}
            ${labelChips}
          </div>
        </div>
      </div>`);
  }

  list.innerHTML = htmlParts.join('');

  list.querySelectorAll('.row-check').forEach((cb) => {
    cb.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = Number(cb.dataset.checkId);
      if (cb.checked) state.selectedIds.add(id);
      else state.selectedIds.delete(id);
      updateBulkIndicator();
    });
  });

  list.querySelectorAll('.row-star').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = Number(btn.dataset.starId);
      const em = state.emails.find((x) => x.id === id);
      await api(`/api/emails/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isStarred: !em?.is_starred }),
      });
      loadEmails();
    });
  });

  list.querySelectorAll('[data-copy-otp]').forEach((chip) => {
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      copyText(chip.dataset.copyOtp, `Código ${chip.dataset.copyOtp} copiado!`);
    });
  });

  list.querySelectorAll('.email-row').forEach((row) => {
    row.addEventListener('click', () => {
      const id = Number(row.dataset.id);
      const em = state.emails.find((x) => x.id === id);
      if (em?.folder === 'drafts') {
        openDraftInCompose(id);
      } else {
        openEmail(id);
      }
    });
  });
}

function updateBulkIndicator() {
  const count = state.selectedIds.size;
  $('bulk-indicator').classList.toggle('hidden', count === 0);
  $('bulk-count-text').textContent = `${count} selecionado(s)`;
}

function getTargetIds() {
  if (state.selectedIds.size > 0) return [...state.selectedIds];
  if (state.selectedEmail) return [state.selectedEmail.id];
  return [];
}

async function runBulkAction(action, value = null) {
  const ids = getTargetIds();
  if (!ids.length) return showToast('Seleciona ou abre um email primeiro.');
  const res = await api('/api/emails/bulk', {
    method: 'POST',
    body: JSON.stringify({ ids, action, value }),
  });
  state.selectedIds.clear();
  if (['trash', 'archive', 'spam'].includes(action) && state.selectedEmail && ids.includes(state.selectedEmail.id)) {
    state.selectedEmail = null;
    renderReadingPane();
  }
  state.counts = res.counts;
  renderCounts();
  loadEmails();
}

// --- Reading Pane ---
async function openEmail(id, markRead = true) {
  const data = await api(`/api/emails/${id}?markRead=${markRead ? 'true' : 'false'}`);
  state.selectedEmail = data.email;
  state.counts = data.counts;
  state.showPlainText = false;
  state.showRawHeaders = false;
  document.body.classList.add('mobile-reading');
  renderCounts();
  const item = state.emails.find((e) => e.id === id);
  if (item && markRead) item.is_read = true;
  renderEmailList();
  renderReadingPane();
}

function renderReadingPane() {
  const em = state.selectedEmail;
  if (!em) {
    $('reading-empty').classList.remove('hidden');
    $('reading-content').classList.add('hidden');
    return;
  }
  $('reading-empty').classList.add('hidden');
  $('reading-content').classList.remove('hidden');

  const labelMap = new Map(state.labels.map((l) => [l.id, l]));
  const labelsHtml = (em.labels || [])
    .map((id) => labelMap.get(id))
    .filter(Boolean)
    .map((l) => `<span class="chip chip-label" style="background:${escapeHtml(l.color)}">${escapeHtml(l.name)}</span>`)
    .join(' ');

  const safeDoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><base target="_blank"><style>body{font-family:Inter,-apple-system,Segoe UI,Roboto,sans-serif;margin:16px;color:#111827;line-height:1.55;word-break:break-word}img{max-width:100%;height:auto}</style></head><body>${em.html_body || ''}</body></html>`;

  const attachmentsHtml = (em.attachments || []).length
    ? `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
        ${em.attachments
          .map(
            (a) =>
              `<a class="btn btn-secondary btn-sm" href="/api/attachments/${a.id}" download>${ms('attach_file', 'sm')} ${escapeHtml(
                a.filename
              )} (${Math.max(1, Math.round(a.size_bytes / 1024))} KB)</a>`
          )
          .join('')}
      </div>`
    : '';

  $('reading-content').innerHTML = `
    <div class="mobile-reading-bar">
      <button id="btn-mobile-back-list" class="btn btn-secondary btn-sm" type="button">
        ${ms('arrow_back', 'sm')} Voltar
      </button>
      <div class="mobile-reading-actions">
        <button id="btn-mobile-reply" class="icon-btn" type="button" title="Responder">${ms('reply')}</button>
        <button id="btn-mobile-star" class="icon-btn" type="button" title="Estrela">${ms(em.is_starred ? 'star' : 'star_outline')}</button>
        <button id="btn-mobile-archive" class="icon-btn" type="button" title="Arquivar">${ms('inventory_2')}</button>
        <button id="btn-mobile-delete" class="icon-btn" type="button" title="Eliminar">${ms('delete')}</button>
      </div>
    </div>

    <div class="reading-subject-row">
      <div>
        <h1>${escapeHtml(em.subject)}</h1>
        <div style="margin-top:6px">${labelsHtml}</div>
      </div>
      <div style="display:flex;gap:6px">
        ${em.html_body ? `<button id="btn-read-mode" class="btn btn-secondary btn-sm">${ms(state.showPlainText ? 'code' : 'notes', 'sm')}${state.showPlainText ? 'Ver HTML' : 'Ver Texto'}</button>` : ''}
        <button id="btn-read-headers" class="btn btn-secondary btn-sm">${ms('info', 'sm')}Cabeçalhos</button>
      </div>
    </div>

    <div class="reading-sender-card">
      <div style="display:flex;gap:12px;align-items:center">
        <div class="row-avatar">${escapeHtml((em.from_name || em.from_address)[0]?.toUpperCase() || '?')}</div>
        <div>
          <div style="font-weight:700">${escapeHtml(em.from_name || em.from_address)} &lt;${escapeHtml(em.from_address)}&gt;</div>
          <div style="font-size:12px;color:var(--text-muted)">
            Para: ${escapeHtml((em.to_addresses || []).join(', ') || em.recipient_address)}
            ${em.cc_addresses?.length ? ` • Cc: ${escapeHtml(em.cc_addresses.join(', '))}` : ''}
            ${em.recipient_address ? ` • Caixa: <code>${escapeHtml(em.recipient_address)}</code>` : ''}
          </div>
        </div>
      </div>
      <div style="font-size:12px;color:var(--text-muted)">${new Date(em.received_at).toLocaleString('pt-PT')}</div>
    </div>

    ${
      em.otp_code || em.verification_url
        ? `<div class="otp-hero">
            <div>
              <div style="font-size:11px;font-weight:700;text-transform:uppercase;color:var(--success);display:flex;align-items:center;gap:4px">
                ${ms('verified_user', 'xs')} Código / Verificação Detetada
              </div>
              ${em.otp_code ? `<div class="otp-big">${escapeHtml(em.otp_code)}</div>` : ''}
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              ${em.otp_code ? `<button id="btn-copy-hero-otp" class="btn btn-primary btn-sm">${ms('content_copy', 'sm')}Copiar Código</button>` : ''}
              ${em.verification_url ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(em.verification_url)}" target="_blank" rel="noopener noreferrer">${ms('open_in_new', 'sm')}Abrir Link</a>` : ''}
            </div>
          </div>`
        : ''
    }

    ${
      state.showRawHeaders
        ? `<pre class="plain-box" style="font-size:12px">${escapeHtml(
            `Auth: ${JSON.stringify(em.auth_status, null, 2)}\n\n${em.raw_headers || ''}`
          )}</pre>`
        : ''
    }

    ${
      em.html_body && !state.showPlainText
        ? `<iframe id="read-iframe" class="email-iframe" sandbox="allow-popups allow-popups-to-escape-sandbox"></iframe>`
        : `<pre class="plain-box">${escapeHtml(em.text_body || '(Sem conteúdo de texto)')}</pre>`
    }

    ${attachmentsHtml}

    <div class="quick-reply-box">
      <div style="font-size:12px;font-weight:700;color:var(--text-muted);display:flex;align-items:center;gap:5px">
        ${ms('reply', 'xs')} Resposta rápida para ${escapeHtml(em.from_address)}
      </div>
      <textarea id="quick-reply-text" rows="2" placeholder="Escreve uma resposta rápida..."></textarea>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button id="btn-quick-reply-send" class="btn btn-primary btn-sm">${ms('send', 'sm')}Enviar Resposta</button>
      </div>
    </div>
  `;

  if ($('read-iframe')) $('read-iframe').srcdoc = safeDoc;
  if ($('btn-mobile-back-list')) {
    $('btn-mobile-back-list').addEventListener('click', () => {
      closeMobileReading();
    });
  }
  if ($('btn-mobile-reply')) {
    $('btn-mobile-reply').addEventListener('click', () => {
      openCompose({
        to: em.from_address,
        subject: em.subject.startsWith('Re:') ? em.subject : `Re: ${em.subject}`,
        inReplyTo: em.message_id,
      });
    });
  }
  if ($('btn-mobile-star')) {
    $('btn-mobile-star').addEventListener('click', async () => {
      const res = await api(`/api/emails/${em.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isStarred: !em.is_starred }),
      });
      state.selectedEmail = res.email;
      state.counts = res.counts;
      renderCounts();
      loadEmails();
      renderReadingPane();
    });
  }
  if ($('btn-mobile-archive')) {
    $('btn-mobile-archive').addEventListener('click', async () => {
      await api(`/api/emails/${em.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ folder: 'archive' }),
      });
      state.selectedEmail = null;
      closeMobileReading();
      renderReadingPane();
      loadEmails();
      showToast('Arquivado!');
    });
  }
  if ($('btn-mobile-delete')) {
    $('btn-mobile-delete').addEventListener('click', async () => {
      await api(`/api/emails/${em.id}`, { method: 'DELETE' });
      state.selectedEmail = null;
      closeMobileReading();
      renderReadingPane();
      loadEmails();
      showToast('Movido para o Lixo');
    });
  }
  if ($('btn-copy-hero-otp')) {
    $('btn-copy-hero-otp').addEventListener('click', () => copyText(em.otp_code, `Código ${em.otp_code} copiado!`));
  }
  if ($('btn-read-mode')) {
    $('btn-read-mode').addEventListener('click', () => {
      state.showPlainText = !state.showPlainText;
      renderReadingPane();
    });
  }
  $('btn-read-headers').addEventListener('click', () => {
    state.showRawHeaders = !state.showRawHeaders;
    renderReadingPane();
  });
  $('btn-quick-reply-send').addEventListener('click', async () => {
    const text = $('quick-reply-text').value.trim();
    if (!text) return;
    await api('/api/emails/send', {
      method: 'POST',
      body: JSON.stringify({
        to: em.from_address,
        subject: em.subject.startsWith('Re:') ? em.subject : `Re: ${em.subject}`,
        text,
        inReplyTo: em.message_id,
      }),
    });
    $('quick-reply-text').value = '';
    showToast('Resposta enviada!');
    loadEmails();
  });
}

function resetComposePosition() {
  const win = $('compose-window');
  win.classList.remove('floating-moved');
  win.style.left = '';
  win.style.top = '';
  win.style.right = '';
  win.style.bottom = '';
  win.style.transform = '';
}

// --- Rich Floating Compose ---
function openCompose({ to = '', cc = '', subject = '', html = '', inReplyTo = '', draftId = null } = {}) {
  state.compose.open = true;
  state.compose.minimized = false;
  state.compose.draftId = draftId;
  state.compose.inReplyTo = inReplyTo;
  state.compose.attachments = [];

  resetComposePosition();
  $('compose-window').classList.remove('expanded');

  $('compose-to').value = to;
  $('compose-cc').value = cc;
  $('compose-bcc').value = '';
  $('compose-subject').value = subject;
  $('compose-editor').innerHTML = html || (state.user?.signature ? `<br><br><div style="color:#64748b">${escapeHtml(state.user.signature).replace(/\n/g, '<br>')}</div>` : '');
  $('compose-win-title').textContent = subject || 'Nova mensagem';
  $('compose-draft-status').textContent = '';
  $('compose-cc-wrap').classList.toggle('hidden', !cc);
  renderComposeAttachments();

  $('compose-window').classList.remove('hidden');
}

async function openDraftInCompose(draftId) {
  const data = await api(`/api/emails/${draftId}?markRead=false`);
  const d = data.email;
  openCompose({
    to: (d.to_addresses || []).join(', '),
    cc: (d.cc_addresses || []).join(', '),
    subject: d.subject === '(Sem assunto)' ? '' : d.subject,
    html: d.html_body || escapeHtml(d.text_body || '').replace(/\n/g, '<br>'),
    draftId: d.id,
  });
}

function renderComposeAttachments() {
  const el = $('compose-attachments-list');
  if (!state.compose.attachments.length) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.classList.remove('hidden');
  el.innerHTML = state.compose.attachments
    .map(
      (a, idx) =>
        `<span class="compose-att-chip">${ms('attach_file', 'xs')} ${escapeHtml(a.filename)} <button type="button" class="mini-link" data-rm-att="${idx}">${ms('close', 'xs')}</button></span>`
    )
    .join('');
  el.querySelectorAll('[data-rm-att]').forEach((b) => {
    b.addEventListener('click', () => {
      state.compose.attachments.splice(Number(b.dataset.rmAtt), 1);
      renderComposeAttachments();
    });
  });
}

async function saveCurrentDraft() {
  const res = await api('/api/drafts', {
    method: 'POST',
    body: JSON.stringify({
      draftId: state.compose.draftId,
      to: $('compose-to').value,
      cc: $('compose-cc').value,
      bcc: $('compose-bcc').value,
      subject: $('compose-subject').value,
      textBody: $('compose-editor').innerText,
      htmlBody: $('compose-editor').innerHTML,
    }),
  });
  state.compose.draftId = res.draft.id;
  state.counts = res.counts;
  renderCounts();
  $('compose-draft-status').textContent = 'Rascunho guardado';
  showToast('Rascunho guardado!');
}

function renderComposeDock() {
  $('compose-dock').innerHTML = state.compose.minimizedDrafts
    .map(
      (d, idx) => `
      <div class="dock-pill" data-restore-dock="${idx}">
        ${ms('draft', 'sm')}
        <span>${escapeHtml(d.subject || 'Nova mensagem')}</span>
        <button type="button" class="mini-link" data-close-dock="${idx}">${ms('close', 'xs')}</button>
      </div>`
    )
    .join('');

  $('compose-dock').querySelectorAll('[data-restore-dock]').forEach((pill) => {
    pill.addEventListener('click', () => {
      const idx = Number(pill.dataset.restoreDock);
      const item = state.compose.minimizedDrafts.splice(idx, 1)[0];
      renderComposeDock();
      openCompose(item);
    });
  });
  $('compose-dock').querySelectorAll('[data-close-dock]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.compose.minimizedDrafts.splice(Number(btn.dataset.closeDock), 1);
      renderComposeDock();
    });
  });
}

// --- Secondary Views ---
async function renderSecondaryView(viewName) {
  const container = $('view-secondary');
  if (viewName === 'contacts') {
    const data = await api('/api/contacts');
    state.contacts = data.contacts || [];
    renderContactsDatalist();
    container.innerHTML = `
      <h2 class="sec-title">${ms('group', '')} Contactos</h2>
      <div class="sec-grid">
        <div class="card">
          <h3>${ms('person_add', 'sm')} Adicionar Contacto</h3>
          <form id="sec-add-contact" style="display:flex;flex-direction:column;gap:10px">
            <input id="c-name" type="text" placeholder="Nome" />
            <input id="c-email" type="email" placeholder="email@exemplo.com" required />
            <input id="c-notes" type="text" placeholder="Notas (opcional)" />
            <button class="btn btn-primary btn-sm" type="submit">${ms('save', 'sm')}Guardar Contacto</button>
          </form>
        </div>
        <div class="card">
          <h3>${ms('contacts', 'sm')} Lista (${state.contacts.length})</h3>
          ${state.contacts.length ? state.contacts.map((c) => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border)">
              <div>
                <strong>${escapeHtml(c.name || c.email)}</strong>
                <div style="font-size:12px;color:var(--text-muted)">${escapeHtml(c.email)}</div>
              </div>
              <div style="display:flex;gap:6px">
                <button class="btn btn-secondary btn-sm" data-mail-contact="${escapeHtml(c.email)}">${ms('edit', 'xs')}Escrever</button>
                <button class="btn btn-danger btn-sm" data-del-contact="${c.id}">${ms('delete', 'xs')}</button>
              </div>
            </div>`).join('') : '<p style="font-size:13px;color:var(--text-muted)">Os remetentes dos emails recebidos aparecem aqui automaticamente.</p>'}
        </div>
      </div>`;
    $('sec-add-contact').addEventListener('submit', async (e) => {
      e.preventDefault();
      await api('/api/contacts', {
        method: 'POST',
        body: JSON.stringify({ name: $('c-name').value, email: $('c-email').value, notes: $('c-notes').value }),
      });
      renderSecondaryView('contacts');
    });
    container.querySelectorAll('[data-mail-contact]').forEach((b) =>
      b.addEventListener('click', () => openCompose({ to: b.dataset.mailContact }))
    );
    container.querySelectorAll('[data-del-contact]').forEach((b) =>
      b.addEventListener('click', async () => {
        await api(`/api/contacts/${b.dataset.delContact}`, { method: 'DELETE' });
        renderSecondaryView('contacts');
      })
    );
  } else if (viewName === 'rules') {
    const data = await api('/api/rules');
    state.rules = data.rules || [];
    container.innerHTML = `
      <h2 class="sec-title">${ms('tune', '')} Regras Automáticas (Estilo Outlook)</h2>
      <div class="sec-grid">
        <div class="card">
          <h3>${ms('add_circle', 'sm')} Nova Regra de Entrada</h3>
          <form id="sec-add-rule" style="display:flex;flex-direction:column;gap:10px">
            <input id="r-name" type="text" placeholder="Nome (ex: Emails Anthropic)" required />
            <select id="r-field">
              <option value="any">Qualquer campo contém</option>
              <option value="from">Remetente contém</option>
              <option value="subject">Assunto contém</option>
              <option value="to">Destinatário / Alias contém</option>
            </select>
            <input id="r-value" type="text" placeholder="Ex: anthropic.com" required />
            <select id="r-label">
              <option value="">(Opcional) Aplicar marcador...</option>
              ${state.labels.map((l) => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join('')}
            </select>
            <select id="r-folder">
              <option value="">Manter na Caixa de entrada</option>
              <option value="archive">Mover para Arquivo</option>
              <option value="trash">Mover para Lixo</option>
            </select>
            <label style="display:flex;align-items:center;gap:8px;font-size:13px">
              <input id="r-important" type="checkbox" /> Marcar como Importante
            </label>
            <button class="btn btn-primary btn-sm" type="submit">${ms('check', 'sm')}Criar Regra</button>
          </form>
        </div>
        <div class="card">
          <h3>${ms('rule', 'sm')} Regras Ativas</h3>
          ${state.rules.length ? state.rules.map((r) => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border)">
              <div>
                <strong>${escapeHtml(r.name)}</strong>
                <div style="font-size:12px;color:var(--text-muted)">Se <code>${escapeHtml(r.match_field)}</code> contém <code>${escapeHtml(r.match_value)}</code></div>
              </div>
              <button class="btn btn-danger btn-sm" data-del-rule="${r.id}">${ms('delete', 'xs')}Remover</button>
            </div>`).join('') : '<p style="font-size:13px;color:var(--text-muted)">Sem regras criadas.</p>'}
        </div>
      </div>`;
    $('sec-add-rule').addEventListener('submit', async (e) => {
      e.preventDefault();
      await api('/api/rules', {
        method: 'POST',
        body: JSON.stringify({
          name: $('r-name').value,
          matchField: $('r-field').value,
          matchValue: $('r-value').value,
          actionLabelId: $('r-label').value || null,
          actionFolder: $('r-folder').value || null,
          actionImportant: $('r-important').checked,
        }),
      });
      renderSecondaryView('rules');
    });
    container.querySelectorAll('[data-del-rule]').forEach((b) =>
      b.addEventListener('click', async () => {
        await api(`/api/rules/${b.dataset.delRule}`, { method: 'DELETE' });
        renderSecondaryView('rules');
      })
    );
  } else if (viewName === 'aliases') {
    const data = await api('/api/aliases');
    state.aliases = data.aliases || [];
    const baseLocal = state.user.email.split('@')[0];
    const baseDomain = state.user.email.split('@')[1];
    container.innerHTML = `
      <h2 class="sec-title">${ms('alternate_email', '')} Aliases Rápidos &amp; +Tags</h2>
      <div class="sec-grid">
        <div class="card">
          <h3>${ms('add_link', 'sm')} Criar Alias Dedicado</h3>
          <p style="font-size:13px;color:var(--text-muted)">Também podes usar subendereçamento instantâneo sem criar nada: <code>${escapeHtml(baseLocal)}+claude@${escapeHtml(baseDomain)}</code></p>
          <form id="sec-add-alias" style="display:flex;flex-direction:column;gap:10px">
            <div class="email-input-group">
              <input id="al-local" type="text" placeholder="claude" pattern="[a-zA-Z0-9._+-]+" required />
              <span>@</span>
              <select id="al-domain">${state.domains.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('')}</select>
            </div>
            <input id="al-label" type="text" placeholder="Etiqueta (ex: Conta Claude)" />
            <button class="btn btn-primary btn-sm" type="submit">${ms('add', 'sm')}Criar Alias</button>
          </form>
        </div>
        <div class="card">
          <h3>${ms('list_alt', 'sm')} Os teus Aliases (${state.aliases.length})</h3>
          ${state.aliases.length ? state.aliases.map((a) => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border)">
              <div>
                <strong>${escapeHtml(a.address)}</strong>
                ${a.label ? `<div style="font-size:12px;color:var(--text-muted)">${escapeHtml(a.label)}</div>` : ''}
              </div>
              <div style="display:flex;gap:6px">
                <button class="btn btn-secondary btn-sm" data-copy-al="${escapeHtml(a.address)}">${ms('content_copy', 'xs')}Copiar</button>
                <button class="btn btn-danger btn-sm" data-del-al="${a.id}">${ms('delete', 'xs')}</button>
              </div>
            </div>`).join('') : '<p style="font-size:13px;color:var(--text-muted)">Ainda sem aliases.</p>'}
        </div>
      </div>`;
    $('sec-add-alias').addEventListener('submit', async (e) => {
      e.preventDefault();
      await api('/api/aliases', {
        method: 'POST',
        body: JSON.stringify({ localPart: $('al-local').value, domain: $('al-domain').value, label: $('al-label').value }),
      });
      renderSecondaryView('aliases');
    });
    container.querySelectorAll('[data-copy-al]').forEach((b) =>
      b.addEventListener('click', () => copyText(b.dataset.copyAl, `Copiado: ${b.dataset.copyAl}`))
    );
    container.querySelectorAll('[data-del-al]').forEach((b) =>
      b.addEventListener('click', async () => {
        await api(`/api/aliases/${b.dataset.delAl}`, { method: 'DELETE' });
        renderSecondaryView('aliases');
      })
    );
  } else if (viewName === 'profile') {
    container.innerHTML = `
      <h2 class="sec-title">${ms('account_circle', '')} Conta &amp; Assinatura</h2>
      <div class="sec-grid">
        <div class="card">
          <h3>${ms('badge', 'sm')} Perfil</h3>
          <form id="sec-profile-form" style="display:flex;flex-direction:column;gap:10px">
            <label>Nome <input id="p-name" type="text" value="${escapeHtml(state.user.name)}" required /></label>
            <label>Email da Caixa <input type="text" value="${escapeHtml(state.user.email)}" disabled /></label>
            <label>Assinatura de Email <textarea id="p-sig" rows="4">${escapeHtml(state.user.signature || '')}</textarea></label>
            <div style="display:flex;gap:8px;justify-content:space-between">
              <button class="btn btn-primary btn-sm" type="submit">${ms('save', 'sm')}Guardar Perfil</button>
              <button id="sec-logout-btn" class="btn btn-danger btn-sm" type="button">${ms('logout', 'sm')}Terminar Sessão</button>
            </div>
          </form>
        </div>

        <div class="card">
          <h3>${ms('verified_user', 'sm')} Account Services (SSO)</h3>
          ${state.user.sso_email
            ? `<div style="display:flex;align-items:center;gap:12px;margin-bottom:12px">
                 ${state.user.avatar_url ? `<img src="${escapeHtml(state.user.avatar_url)}" alt="" style="width:44px;height:44px;border-radius:50%;object-fit:cover;border:1px solid var(--border)" />` : ''}
                 <div>
                   <div style="font-weight:700">${escapeHtml(state.user.sso_email)}</div>
                   <div style="font-size:12px;color:var(--text-muted)">Ligado via ${escapeHtml(state.user.sso_provider || 'Account Services')}</div>
                 </div>
               </div>
               <div style="display:flex;gap:8px;flex-wrap:wrap">
                 <button id="btn-link-sso" class="btn btn-secondary btn-sm" type="button">${ms('sync', 'sm')}Trocar Conta SSO</button>
                 <button id="btn-unlink-sso" class="btn btn-danger btn-sm" type="button">${ms('link_off', 'sm')}Desligar</button>
               </div>`
            : `<p style="font-size:13px;color:var(--text-muted);margin-top:0">Liga esta caixa de email ao teu <strong>Account Services</strong> para entrares com 1 clique usando a tua identidade central.</p>
               <button id="btn-link-sso" class="btn btn-primary btn-sm" type="button">${ms('login', 'sm')}Ligar com Account Services</button>`}
        </div>
      </div>`;
    $('sec-profile-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const res = await api('/api/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({ name: $('p-name').value, signature: $('p-sig').value }),
      });
      state.user = res.user;
      showToast('Perfil e assinatura atualizados!');
    });
    $('btn-link-sso').addEventListener('click', () => {
      if (!window.AccountServicesSSO) {
        return showToast('SDK Account Services indisponível (verifica a ligação à internet).');
      }
      state.linkingSso = true;
      window.AccountServicesSSO.login();
    });
    if ($('btn-unlink-sso')) {
      $('btn-unlink-sso').addEventListener('click', async () => {
        const res = await api('/api/auth/sso/unlink', { method: 'POST' });
        state.user = res.user;
        window.AccountServicesSSO?.logout(false);
        showToast('Conta Account Services desligada.');
        renderSecondaryView('profile');
      });
    }
    $('sec-logout-btn').addEventListener('click', () => logoutAccount(false));
  } else if (viewName === 'audit') {
    const data = await api('/api/admin/audit');
    const logs = data.logs || [];
    const dirLabel = {
      internal: 'Interno (entre utilizadores)',
      inbound: 'Recebido (Externo)',
      outbound: 'Enviado (Externo)',
    };
    container.innerHTML = `
      <h2 class="sec-title">${ms('shield', '')} Auditoria Global (Apenas Admin Local)</h2>
      <p style="font-size:13px;color:var(--text-muted);margin-top:-10px;margin-bottom:16px">
        Cada utilizador só acede à sua própria caixa de entrada. Esta vista exclusiva da conta local de administração mostra todas as mensagens trocadas entre utilizadores e com o exterior.
      </p>
      <div class="card" style="margin-bottom:16px;display:flex;gap:10px;flex-wrap:wrap;align-items:center">
        <input id="audit-q" type="search" placeholder="Filtrar por remetente, destinatário ou assunto..." style="flex:1;min-width:220px" />
        <select id="audit-dir">
          <option value="">Todas as direções</option>
          <option value="internal">Entre Utilizadores (Interno)</option>
          <option value="inbound">Recebidos (Inbound)</option>
          <option value="outbound">Enviados (Outbound)</option>
        </select>
        <button id="audit-refresh-btn" class="btn btn-primary btn-sm" type="button">${ms('refresh', 'sm')}Atualizar</button>
      </div>
      <div class="sec-grid">
        <div class="card">
          <h3>${ms('fact_check', 'sm')} Registo (${logs.length})</h3>
          <div id="audit-list">
            ${logs.length ? logs.map((l) => `
              <div class="audit-row" data-audit-id="${l.id}" style="padding:10px 6px;border-bottom:1px solid var(--border);cursor:pointer">
                <div style="display:flex;justify-content:space-between;gap:8px;font-size:12px">
                  <span class="chip chip-alias">${escapeHtml(dirLabel[l.direction] || l.direction)}</span>
                  <span style="color:var(--text-muted)">${new Date(l.created_at).toLocaleString('pt-PT')}</span>
                </div>
                <div style="font-weight:700;font-size:13px;margin-top:4px">${escapeHtml(l.subject)}</div>
                <div style="font-size:12px;color:var(--text-muted)">
                  <strong>De:</strong> ${escapeHtml(l.from_address)} → <strong>Para:</strong> ${escapeHtml(l.recipient_address || l.to_addresses.join(', '))}
                </div>
              </div>`).join('') : '<p style="font-size:13px;color:var(--text-muted)">Sem registos de auditoria.</p>'}
          </div>
        </div>
        <div class="card" id="audit-detail">
          <h3>${ms('mail', 'sm')} Detalhe da Mensagem</h3>
          <p style="font-size:13px;color:var(--text-muted)">Clica num registo à esquerda para ler o conteúdo completo.</p>
        </div>
      </div>`;

    const reloadAudit = async () => {
      const q = encodeURIComponent($('audit-q').value || '');
      const dir = encodeURIComponent($('audit-dir').value || '');
      const res = await api(`/api/admin/audit?q=${q}&direction=${dir}`);
      const list = res.logs || [];
      $('audit-list').innerHTML = list.length ? list.map((l) => `
        <div class="audit-row" data-audit-id="${l.id}" style="padding:10px 6px;border-bottom:1px solid var(--border);cursor:pointer">
          <div style="display:flex;justify-content:space-between;gap:8px;font-size:12px">
            <span class="chip chip-alias">${escapeHtml(dirLabel[l.direction] || l.direction)}</span>
            <span style="color:var(--text-muted)">${new Date(l.created_at).toLocaleString('pt-PT')}</span>
          </div>
          <div style="font-weight:700;font-size:13px;margin-top:4px">${escapeHtml(l.subject)}</div>
          <div style="font-size:12px;color:var(--text-muted)">
            <strong>De:</strong> ${escapeHtml(l.from_address)} → <strong>Para:</strong> ${escapeHtml(l.recipient_address || l.to_addresses.join(', '))}
          </div>
        </div>`).join('') : '<p style="font-size:13px;color:var(--text-muted)">Sem resultados.</p>';
      bindAuditClicks();
    };

    const bindAuditClicks = () => {
      container.querySelectorAll('[data-audit-id]').forEach((row) => {
        row.addEventListener('click', async () => {
          const { entry } = await api(`/api/admin/audit/${row.dataset.auditId}`);
          $('audit-detail').innerHTML = `
            <h3>${escapeHtml(entry.subject)}</h3>
            <p style="font-size:12.5px;color:var(--text-muted)">
              <strong>Direção:</strong> ${escapeHtml(dirLabel[entry.direction] || entry.direction)}<br/>
              <strong>De:</strong> ${escapeHtml(entry.from_address)}<br/>
              <strong>Para:</strong> ${escapeHtml(entry.recipient_address || entry.to_addresses.join(', '))}<br/>
              <strong>Data:</strong> ${new Date(entry.created_at).toLocaleString('pt-PT')}
            </p>
            ${entry.otp_code ? `<div style="margin-bottom:10px"><span class="chip chip-otp">OTP: ${escapeHtml(entry.otp_code)}</span></div>` : ''}
            <pre class="plain-box" style="max-height:360px;overflow:auto">${escapeHtml(entry.text_body || entry.html_body || '(Sem corpo)')}</pre>`;
        });
      });
    };

    bindAuditClicks();
    $('audit-refresh-btn').addEventListener('click', reloadAudit);
    $('audit-dir').addEventListener('change', reloadAudit);
    $('audit-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') reloadAudit(); });
  } else if (viewName === 'admin') {
    const data = await api('/api/admin/overview');
    const cf = data.cloudflare || {};
    const qt = cf.quickTunnel || {};
    const tt = cf.tokenTunnel || {};
    const userOptions = data.users.map((u) => `<option value="${u.id}">${escapeHtml(u.email)}</option>`).join('');
    container.innerHTML = `
      <h2 class="sec-title">${ms('dns', '')} Cloudflare, Domínios DNS &amp; Servidor</h2>
      <div class="sec-grid">
        <div class="card">
          <h3>${ms('cloud', 'sm')} Cloudflare neste PC</h3>
          <p style="font-size:13px;line-height:1.7">
            <strong>cloudflared:</strong> ${cf.binary?.installed ? `<span class="status-dot ok"></span>Instalado (<code>${escapeHtml(cf.binary.version)}</code>)` : `<span class="status-dot err"></span>Não encontrado`}<br/>
            <strong>Túnel Permanente (Token):</strong> ${tt.connected ? `<span class="status-dot ok"></span>Conectado (HTTP/2)` : tt.running ? `<span class="status-dot warn"></span>A ligar...` : `<span class="status-dot warn"></span>Inativo`}<br/>
            <strong>SMTP Local:</strong> ${data.smtp.running ? `<span class="status-dot ok"></span>Porta ${data.smtp.port}` : `<span class="status-dot warn"></span>${escapeHtml(data.smtp.error || 'Inativo')}`}
          </p>

          <div style="background:var(--surface-alt);padding:12px;border-radius:10px;border:1px solid var(--border);margin-top:10px">
            <div style="font-weight:700;font-size:13px;margin-bottom:6px;display:flex;align-items:center;gap:6px">
              ${ms('vpn_key', 'sm')} Túnel Zero Trust (Cola o teu Token)
            </div>
            <p style="font-size:12px;color:var(--text-muted);margin:0 0 8px">
              No painel Cloudflare, copia o token que começa por <code>eyJh...</code> e cola aqui (sem precisar de CMD como Administrador).
            </p>
            <form id="adm-tt-form" style="display:flex;gap:8px;flex-wrap:wrap">
              <input id="adm-tt-token" type="password" placeholder="${data.hasTunnelToken ? 'Token guardado (cola novo para atualizar)' : 'eyJhIjoi...'}" style="flex:1;min-width:180px" />
              ${tt.running
                ? `<button id="btn-tt-stop" type="button" class="btn btn-danger btn-sm">${ms('stop_circle', 'sm')}Parar</button>`
                : `<button type="submit" class="btn btn-primary btn-sm">${ms('link', 'sm')}Ligar Túnel</button>`}
            </form>
            ${tt.error ? `<div style="font-size:12px;color:var(--danger);margin-top:6px">${escapeHtml(tt.error)}</div>` : ''}
          </div>

          <div style="background:var(--surface-alt);padding:12px;border-radius:10px;border:1px solid var(--border);margin-top:10px">
            <div style="font-weight:700;font-size:13px;margin-bottom:6px;display:flex;align-items:center;gap:6px">
              ${ms('sync', 'sm')} Modo Pull HTTPS 443 (Funciona em Redes que Bloqueiam a Porta 7844!)
            </div>
            <p style="font-size:12px;color:var(--text-muted);margin:0 0 8px">
              Publica <code>cloudflare/email-worker.js</code> na Cloudflare com o KV binding <code>MAIL_QUEUE</code> e cola o URL <code>https://....workers.dev</code> aqui.
            </p>
            <form id="adm-pull-form" style="display:flex;gap:8px;flex-wrap:wrap">
              <input id="adm-pull-url" type="url" placeholder="https://novamail-worker.conta.workers.dev" value="${escapeHtml(data.cfPull?.url || '')}" style="flex:1;min-width:180px" />
              <button type="submit" class="btn btn-primary btn-sm">${ms('save', 'sm')}Ativar Pull</button>
            </form>
            ${data.cfPull?.running ? `<div style="font-size:12px;color:var(--success);margin-top:6px">Ativo (porta 443) • Recebidos: ${data.cfPull.ingestedCount || 0}${data.cfPull.lastError ? ` • Erro: ${escapeHtml(data.cfPull.lastError)}` : ''}</div>` : ''}
          </div>

          <div style="background:var(--surface-alt);padding:12px;border-radius:10px;border:1px solid var(--border);margin-top:10px">
            <div style="font-weight:700;font-size:13px;margin-bottom:6px;display:flex;align-items:center;gap:6px">
              ${ms('rocket_launch', 'sm')} Túnel Rápido Cloudflare (Sem Conta)
            </div>
            ${qt.running
              ? `<p style="font-size:12.5px;margin:4px 0">URL Público: ${qt.url ? `<a href="${escapeHtml(qt.url)}" target="_blank">${escapeHtml(qt.url)}</a>` : 'A iniciar...'}</p>
                 ${qt.url ? `<p style="font-size:12px">Webhook: <code>${escapeHtml(qt.url)}/api/inbound</code></p>` : ''}
                 <button id="btn-qt-stop" class="btn btn-danger btn-sm">${ms('stop_circle', 'sm')}Parar Túnel</button>`
              : `<p style="font-size:12px;color:var(--text-muted);margin:4px 0 8px">Gera um URL HTTPS temporário sem conta Cloudflare.</p>
                 <button id="btn-qt-start" class="btn btn-secondary btn-sm">${ms('play_circle', 'sm')}Iniciar Túnel Rápido</button>`}
          </div>
        </div>

        <div class="card">
          <h3>${ms('domain_add', 'sm')} Domínios &amp; Contas</h3>
          <form id="adm-dom-form" style="display:flex;gap:8px;margin-bottom:14px">
            <input id="adm-new-dom" type="text" placeholder="omeumail.dedyn.io" style="flex:1" required />
            <button class="btn btn-primary btn-sm" type="submit">${ms('add', 'sm')}Adicionar</button>
          </form>
          <form id="adm-usr-form" style="display:flex;flex-direction:column;gap:8px">
            <input id="adm-u-name" type="text" placeholder="Nome" required />
            <input id="adm-u-email" type="email" placeholder="conta@dominio" required />
            <input id="adm-u-pass" type="password" placeholder="Palavra-passe" minlength="6" required />
            <button class="btn btn-secondary btn-sm" type="submit">${ms('person_add', 'sm')}Criar Conta</button>
          </form>
        </div>

        <div class="card">
          <h3>${ms('outgoing_mail', 'sm')} Envio SMTP (Outbound)</h3>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
            <button type="button" class="btn btn-secondary btn-sm relay-preset" data-host="smtp-relay.brevo.com" data-port="587">Brevo (300/dia grátis)</button>
            <button type="button" class="btn btn-secondary btn-sm relay-preset" data-host="smtp.resend.com" data-port="465">Resend (100/dia grátis)</button>
            <button type="button" class="btn btn-secondary btn-sm relay-preset" data-host="in-v3.mailjet.com" data-port="587">Mailjet (200/dia grátis)</button>
            <button type="button" class="btn btn-secondary btn-sm relay-preset" data-host="smtp.gmail.com" data-port="587">Gmail SMTP</button>
          </div>
          <form id="adm-set-form" style="display:flex;flex-direction:column;gap:8px">
            <select id="adm-mode">
              <option value="local" ${data.settings.outbound_mode === 'local' ? 'selected' : ''}>Local (simulação)</option>
              <option value="relay" ${data.settings.outbound_mode === 'relay' ? 'selected' : ''}>Relay SMTP Gratuito (Brevo/Mailjet/Gmail)</option>
              <option value="direct" ${data.settings.outbound_mode === 'direct' ? 'selected' : ''}>SMTP Direto (porta 25)</option>
            </select>
            <input id="adm-r-host" type="text" placeholder="Host Relay (smtp-relay.brevo.com)" value="${escapeHtml(data.settings.relay_host || '')}" />
            <input id="adm-r-port" type="number" placeholder="587" value="${escapeHtml(data.settings.relay_port || '587')}" />
            <input id="adm-r-user" type="text" placeholder="Utilizador Relay" value="${escapeHtml(data.settings.relay_user || '')}" />
            <input id="adm-r-pass" type="password" placeholder="Password / API Key" value="${escapeHtml(data.settings.relay_pass || '')}" />
            <button class="btn btn-primary btn-sm" type="submit">${ms('save', 'sm')}Guardar Envio</button>
          </form>
        </div>
      </div>

      <div style="margin-top:16px;display:flex;flex-direction:column;gap:14px">
        ${data.domains.map((d) => `
          <div class="card">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
              <h3 style="margin:0">${ms('language', 'sm')} ${escapeHtml(d.domain)}</h3>
              <div style="display:flex;gap:8px;align-items:center">
                <span style="font-size:12px">Catch-all:</span>
                <select class="adm-ca" data-did="${d.id}"><option value="">Desativado</option>${userOptions}</select>
                <button class="btn btn-danger btn-sm adm-del-dom" data-did="${d.id}">${ms('delete', 'xs')}Remover</button>
              </div>
            </div>
            <table class="dns-table">
              <thead><tr><th>Tipo</th><th>Nome</th><th>Valor</th></tr></thead>
              <tbody>
                ${d.dnsRecords.map((r) => `
                  <tr>
                    <td><strong>${r.type}</strong></td>
                    <td><code>${escapeHtml(r.name)}</code></td>
                    <td><code>${escapeHtml(r.priority ? `${r.priority} ${r.value}` : r.value)}</code></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`).join('')}
      </div>`;

    $('adm-tt-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        showToast('A ligar túnel permanente Cloudflare...');
        await api('/api/admin/cloudflare/token-tunnel/start', {
          method: 'POST',
          body: JSON.stringify({ token: $('adm-tt-token').value }),
        });
        showToast('Túnel Cloudflare iniciado!');
        renderSecondaryView('admin');
      } catch (err) {
        showToast(err.message);
      }
    });
    if ($('btn-tt-stop')) {
      $('btn-tt-stop').addEventListener('click', async () => {
        await api('/api/admin/cloudflare/token-tunnel/stop', { method: 'POST' });
        renderSecondaryView('admin');
      });
    }
    $('adm-pull-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/cloudflare/pull-url', {
          method: 'POST',
          body: JSON.stringify({ url: $('adm-pull-url').value }),
        });
        showToast('Modo Pull HTTPS 443 atualizado!');
        renderSecondaryView('admin');
      } catch (err) {
        showToast(err.message);
      }
    });
    if ($('btn-qt-start')) {
      $('btn-qt-start').addEventListener('click', async () => {
        showToast('A iniciar Túnel Cloudflare...');
        await api('/api/admin/cloudflare/quick-tunnel/start', { method: 'POST' });
        renderSecondaryView('admin');
      });
    }
    if ($('btn-qt-stop')) {
      $('btn-qt-stop').addEventListener('click', async () => {
        await api('/api/admin/cloudflare/quick-tunnel/stop', { method: 'POST' });
        renderSecondaryView('admin');
      });
    }
    data.domains.forEach((d) => {
      const sel = container.querySelector(`.adm-ca[data-did="${d.id}"]`);
      if (sel) {
        sel.value = d.catch_all_user_id ? String(d.catch_all_user_id) : '';
        sel.addEventListener('change', async () => {
          await api(`/api/admin/domains/${d.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ catchAllUserId: sel.value || null }),
          });
          showToast('Catch-all atualizado.');
        });
      }
    });
    container.querySelectorAll('.adm-del-dom').forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          await api(`/api/admin/domains/${b.dataset.did}`, { method: 'DELETE' });
          renderSecondaryView('admin');
        } catch (err) {
          showToast(err.message);
        }
      })
    );
    $('adm-dom-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await api('/api/admin/domains', { method: 'POST', body: JSON.stringify({ domain: $('adm-new-dom').value }) });
      const pub = await api('/api/public-config');
      state.domains = pub.domains;
      renderSecondaryView('admin');
    });
    $('adm-usr-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await api('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({ name: $('adm-u-name').value, email: $('adm-u-email').value, password: $('adm-u-pass').value }),
      });
      showToast('Utilizador criado!');
      renderSecondaryView('admin');
    });
    $('adm-set-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await api('/api/admin/settings', {
        method: 'POST',
        body: JSON.stringify({
          outbound_mode: $('adm-mode').value,
          relay_host: $('adm-r-host').value,
          relay_port: $('adm-r-port').value,
          relay_secure: $('adm-r-port').value === '465' ? 'true' : 'false',
          relay_user: $('adm-r-user').value,
          relay_pass: $('adm-r-pass').value,
        }),
      });
      showToast('Definições guardadas!');
    });
    container.querySelectorAll('.relay-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('adm-mode').value = 'relay';
        $('adm-r-host').value = btn.dataset.host;
        $('adm-r-port').value = btn.dataset.port;
        showToast(`Preset ${btn.textContent} preenchido — coloca o teu User e API Key/Password.`);
      });
    });
  }
}

// --- Event Bindings ---
$('tab-login').addEventListener('click', () => {
  $('tab-login').classList.add('active');
  $('tab-register').classList.remove('active');
  $('login-form').classList.remove('hidden');
  $('register-form').classList.add('hidden');
});
$('tab-register').addEventListener('click', () => {
  $('tab-register').classList.add('active');
  $('tab-login').classList.remove('active');
  $('register-form').classList.remove('hidden');
  $('login-form').classList.add('hidden');
});

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('auth-error').classList.add('hidden');
  try {
    await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: $('login-email').value, password: $('login-password').value }),
    });
    enterApp(await api('/api/auth/me'));
  } catch (err) {
    $('auth-error').textContent = err.message;
    $('auth-error').classList.remove('hidden');
  }
});

$('register-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('auth-error').classList.add('hidden');
  try {
    await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: $('reg-name').value,
        localPart: $('reg-local').value,
        domain: $('reg-domain').value,
        password: $('reg-password').value,
      }),
    });
    enterApp(await api('/api/auth/me'));
  } catch (err) {
    $('auth-error').textContent = err.message;
    $('auth-error').classList.remove('hidden');
  }
});

document.querySelectorAll('.rail-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

$('btn-open-profile').addEventListener('click', (e) => {
  e.stopPropagation();
  $('waffle-menu')?.classList.add('hidden');
  const pop = $('account-popover');
  const opening = pop.classList.contains('hidden');
  if (opening) renderAccountPopover();
  pop.classList.toggle('hidden');
});
$('btn-waffle').addEventListener('click', (e) => {
  e.stopPropagation();
  $('account-popover')?.classList.add('hidden');
  $('waffle-menu').classList.toggle('hidden');
});
$('waffle-menu').querySelectorAll('[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('waffle-menu').classList.add('hidden');
    switchView(btn.dataset.view);
  });
});
document.addEventListener('click', (e) => {
  const pop = $('account-popover');
  if (pop && !pop.classList.contains('hidden') && !e.target.closest('.account-popover-wrap')) {
    pop.classList.add('hidden');
  }
  const waf = $('waffle-menu');
  if (waf && !waf.classList.contains('hidden') && !e.target.closest('.waffle-wrap')) {
    waf.classList.add('hidden');
  }
  if (!e.target.closest('.dropdown-wrap')) {
    document.querySelectorAll('.dropdown-menu').forEach((m) => m.classList.add('hidden'));
  }
});
$('btn-auth-back').addEventListener('click', () => {
  if (state.user) {
    state.addingAccount = false;
    $('auth-screen').classList.add('hidden');
    $('app-screen').classList.remove('hidden');
  }
});
$('btn-top-sync').addEventListener('click', async () => {
  await api('/api/emails/sync', { method: 'POST' }).catch(() => {});
  await loadEmails();
  showToast('Sincronizado!');
});
$('btn-top-settings').addEventListener('click', () => {
  switchView(state.user?.role === 'admin' ? 'admin' : 'profile');
});
$('btn-theme-toggle').addEventListener('click', () => {
  document.body.classList.toggle('dark');
  localStorage.setItem('novamail_theme', document.body.classList.contains('dark') ? 'dark' : 'light');
  syncThemeIcon();
});
$('btn-menu-toggle').addEventListener('click', () => {
  if (window.innerWidth <= 1024) {
    const willOpen = !$('folder-sidebar').classList.contains('open');
    $('folder-sidebar').classList.toggle('open', willOpen);
    $('mobile-sidebar-backdrop')?.classList.toggle('hidden', !willOpen);
  } else {
    const expanded = document.body.classList.toggle('rail-expanded');
    localStorage.setItem('novamail_rail_expanded', expanded ? '1' : '0');
  }
});
$('mobile-sidebar-backdrop')?.addEventListener('click', closeMobileSidebar);

async function triggerSimulateClaude() {
  const res = await api('/api/emails/simulate-otp', { method: 'POST', body: JSON.stringify({}) });
  showToast(`Email Anthropic simulado! Código: ${res.code}`);
  state.folder = 'inbox';
  state.activeLabelId = null;
  switchView('mail');
}
$('btn-simulate-otp').addEventListener('click', triggerSimulateClaude);

document.querySelectorAll('.folder-item[data-folder]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.folder = btn.dataset.folder;
    state.activeLabelId = null;
    state.selectedIds.clear();
    state.selectedEmail = null;
    closeMobileReading();
    renderReadingPane();
    switchView('mail');
  });
});

document.querySelectorAll('.cat-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.cat-tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    state.category = tab.dataset.category;
    loadEmails();
  });
});

let searchTimer;
$('search-input').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.searchQuery = e.target.value;
    if (state.view !== 'mail') switchView('mail');
    else loadEmails();
  }, 220);
});

$('btn-search-otp').addEventListener('click', () => {
  const active = $('btn-search-otp').classList.toggle('active');
  state.filter = active ? 'otp' : '';
  $('list-filter-select').value = state.filter;
  switchView('mail');
});

$('list-filter-select').addEventListener('change', (e) => {
  state.filter = e.target.value;
  $('btn-search-otp').classList.toggle('active', state.filter === 'otp');
  loadEmails();
});

$('btn-sort-toggle').addEventListener('click', () => {
  state.sort = state.sort === 'newest' ? 'oldest' : 'newest';
  loadEmails();
});

$('select-all-checkbox').addEventListener('change', (e) => {
  if (e.target.checked) state.emails.forEach((em) => state.selectedIds.add(em.id));
  else state.selectedIds.clear();
  renderEmailList();
});
$('btn-clear-selection').addEventListener('click', () => {
  state.selectedIds.clear();
  $('select-all-checkbox').checked = false;
  renderEmailList();
});

function toggleFixedDropdown(anchorBtn, menuEl) {
  const willOpen = menuEl.classList.contains('hidden');
  document.querySelectorAll('.dropdown-menu').forEach((m) => m.classList.add('hidden'));
  if (!willOpen) return;
  const rect = anchorBtn.getBoundingClientRect();
  menuEl.style.top = `${rect.bottom + 4}px`;
  menuEl.style.left = `${Math.min(rect.left, window.innerWidth - 210)}px`;
  menuEl.classList.remove('hidden');
}

// Ribbon Tabs & Collapse
document.querySelectorAll('.rib-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.rib-tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    const target = tab.dataset.ribtab;
    ['base', 'ver', 'ferramentas'].forEach((k) => {
      $(`ribbon-${k}`).classList.toggle('hidden', k !== target);
    });
  });
});
$('btn-collapse-ribbon').addEventListener('click', () => {
  const collapsed = document.querySelector('.outlook-ribbon:not(.hidden)')?.classList.toggle('collapsed');
  document.querySelectorAll('.outlook-ribbon').forEach((r) => r.classList.toggle('collapsed', collapsed));
  $('btn-collapse-ribbon').innerHTML = ms(collapsed ? 'expand_more' : 'expand_less', 'sm');
});

$('rib-new').addEventListener('click', () => openCompose());
$('rib-delete').addEventListener('click', () => runBulkAction('trash'));
$('rib-archive').addEventListener('click', () => runBulkAction('archive'));
$('rib-spam').addEventListener('click', () => runBulkAction('spam'));
$('rib-unread-only').addEventListener('click', () => {
  state.filter = state.filter === 'otp' ? '' : 'otp';
  $('list-filter-select').value = state.filter;
  $('btn-search-otp').classList.toggle('active', state.filter === 'otp');
  loadEmails();
});
$('rib-star').addEventListener('click', () => runBulkAction('star'));
$('rib-pin').addEventListener('click', async () => {
  const ids = getTargetIds();
  if (!ids.length) return showToast('Seleciona ou abre um email.');
  const first = state.emails.find((e) => e.id === ids[0]);
  await runBulkAction(first?.is_pinned ? 'unpin' : 'pin');
  showToast(first?.is_pinned ? 'Email desafixado.' : 'Email afixado no topo!');
});
$('rib-rules').addEventListener('click', () => switchView('rules'));
$('rib-sweep').addEventListener('click', async () => {
  const readIds = state.emails.filter((e) => e.is_read).map((e) => e.id);
  if (!readIds.length) return showToast('Não há emails lidos para arquivar.');
  await api('/api/emails/bulk', { method: 'POST', body: JSON.stringify({ ids: readIds, action: 'archive' }) });
  loadEmails();
  showToast(`${readIds.length} email(s) lido(s) arquivado(s)!`);
});
$('rib-move').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleFixedDropdown($('rib-move'), $('move-menu'));
});
document.querySelectorAll('[data-move-folder]').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('move-menu').classList.add('hidden');
    runBulkAction('move', btn.dataset.moveFolder);
  });
});
$('rib-quicksteps').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleFixedDropdown($('rib-quicksteps'), $('quicksteps-menu'));
});
$('qs-sync').addEventListener('click', async () => {
  $('quicksteps-menu').classList.add('hidden');
  await api('/api/emails/sync', { method: 'POST' }).catch(() => {});
  await loadEmails();
  showToast('Sincronizado!');
});
$('qs-sim-claude').addEventListener('click', () => {
  $('quicksteps-menu').classList.add('hidden');
  triggerSimulateClaude();
});
$('qs-mark-all').addEventListener('click', async () => {
  $('quicksteps-menu').classList.add('hidden');
  await api('/api/emails/mark-all-read', { method: 'POST', body: JSON.stringify({ folder: state.folder }) });
  loadEmails();
  showToast('Todos marcados como lidos.');
});
$('qs-sweep').addEventListener('click', () => {
  $('quicksteps-menu').classList.add('hidden');
  $('rib-sweep').click();
});

$('ver-density').addEventListener('click', () => {
  document.body.classList.toggle('compact');
  showToast(document.body.classList.contains('compact') ? 'Densidade compacta.' : 'Densidade confortável.');
});
$('ver-sort').addEventListener('click', () => $('btn-sort-toggle').click());
$('ver-mark-all').addEventListener('click', () => $('qs-mark-all').click());
$('tool-aliases').addEventListener('click', () => switchView('aliases'));
$('tool-contacts').addEventListener('click', () => switchView('contacts'));
$('tool-sim').addEventListener('click', triggerSimulateClaude);

$('rib-refresh').addEventListener('click', async () => {
  await api('/api/emails/sync', { method: 'POST' }).catch(() => {});
  await loadEmails();
  showToast('Caixa de entrada sincronizada!');
});
$('rib-print').addEventListener('click', () => window.print());
$('rib-toggle-read').addEventListener('click', () => {
  const ids = getTargetIds();
  if (!ids.length) return showToast('Seleciona um email.');
  const first = state.emails.find((e) => e.id === ids[0]);
  runBulkAction(first?.is_read ? 'markUnread' : 'markRead');
});
$('rib-reply').addEventListener('click', () => {
  const em = state.selectedEmail;
  if (!em) return showToast('Abre um email para responder.');
  openCompose({
    to: em.from_address,
    subject: em.subject.startsWith('Re:') ? em.subject : `Re: ${em.subject}`,
    html: `<br><br><blockquote>Em ${new Date(em.received_at).toLocaleString('pt-PT')}, ${escapeHtml(em.from_address)} escreveu:<br>${em.html_body || escapeHtml(em.text_body)}</blockquote>`,
    inReplyTo: em.message_id,
  });
});
$('rib-reply-all').addEventListener('click', () => {
  const em = state.selectedEmail;
  if (!em) return showToast('Abre um email para responder.');
  openCompose({
    to: em.from_address,
    cc: (em.cc_addresses || []).join(', '),
    subject: em.subject.startsWith('Re:') ? em.subject : `Re: ${em.subject}`,
    html: `<br><br><blockquote>${em.html_body || escapeHtml(em.text_body)}</blockquote>`,
    inReplyTo: em.message_id,
  });
});
$('rib-forward').addEventListener('click', () => {
  const em = state.selectedEmail;
  if (!em) return showToast('Abre um email para reencaminhar.');
  openCompose({
    subject: em.subject.startsWith('Fwd:') ? em.subject : `Fwd: ${em.subject}`,
    html: `<br><br><p>---------- Mensagem reencaminhada ----------<br>De: ${escapeHtml(em.from_address)}<br>Assunto: ${escapeHtml(em.subject)}</p>${em.html_body || escapeHtml(em.text_body)}`,
  });
});

$('rib-snooze').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleFixedDropdown($('rib-snooze'), $('snooze-menu'));
});
$('rib-label').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleFixedDropdown($('rib-label'), $('label-menu'));
});
document.querySelectorAll('[data-snooze-hours]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    $('snooze-menu').classList.add('hidden');
    const ids = getTargetIds();
    if (!ids.length) return showToast('Seleciona ou abre um email.');
    const snoozedUntil = Date.now() + Number(btn.dataset.snoozeHours) * 3600000;
    for (const id of ids) {
      await api(`/api/emails/${id}`, { method: 'PATCH', body: JSON.stringify({ snoozedUntil }) });
    }
    state.selectedIds.clear();
    state.selectedEmail = null;
    renderReadingPane();
    loadEmails();
    showToast('Email suspenso!');
  });
});

$('btn-compose').addEventListener('click', () => {
  closeMobileSidebar();
  openCompose();
});
$('mobile-fab-compose')?.addEventListener('click', () => {
  closeMobileSidebar();
  openCompose();
});
$('btn-toggle-cc').addEventListener('click', () => $('compose-cc-wrap').classList.toggle('hidden'));
$('btn-compose-close').addEventListener('click', () => $('compose-window').classList.add('hidden'));
$('btn-compose-expand').addEventListener('click', () => {
  resetComposePosition();
  $('compose-window').classList.toggle('expanded');
});

// Make floating compose window draggable by its header
(() => {
  const win = $('compose-window');
  const header = win.querySelector('.compose-header');
  let dragging = false;
  let offsetX = 0;
  let offsetY = 0;

  header.addEventListener('pointerdown', (e) => {
    if (window.innerWidth <= 768) return;
    if (e.target.closest('button') || e.button !== 0) return;
    const rect = win.getBoundingClientRect();
    dragging = true;
    offsetX = e.clientX - rect.left;
    offsetY = e.clientY - rect.top;
    win.classList.add('floating-moved');
    win.style.left = `${rect.left}px`;
    win.style.top = `${rect.top}px`;
    win.style.right = 'auto';
    win.style.bottom = 'auto';
    win.style.transform = 'none';
    header.setPointerCapture(e.pointerId);
  });

  header.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const maxLeft = Math.max(0, window.innerWidth - 140);
    const maxTop = Math.max(0, window.innerHeight - 60);
    const nextLeft = Math.min(maxLeft, Math.max(0, e.clientX - offsetX));
    const nextTop = Math.min(maxTop, Math.max(0, e.clientY - offsetY));
    win.style.left = `${nextLeft}px`;
    win.style.top = `${nextTop}px`;
  });

  const stopDrag = () => {
    dragging = false;
  };
  header.addEventListener('pointerup', stopDrag);
  header.addEventListener('pointercancel', stopDrag);
})();
$('btn-compose-minimize').addEventListener('click', () => {
  state.compose.minimizedDrafts.push({
    to: $('compose-to').value,
    cc: $('compose-cc').value,
    subject: $('compose-subject').value,
    html: $('compose-editor').innerHTML,
    draftId: state.compose.draftId,
    inReplyTo: state.compose.inReplyTo,
  });
  $('compose-window').classList.add('hidden');
  renderComposeDock();
});
$('btn-compose-save-draft').addEventListener('click', saveCurrentDraft);
$('btn-compose-discard').addEventListener('click', async () => {
  if (state.compose.draftId) {
    await api(`/api/emails/${state.compose.draftId}?permanent=true`, { method: 'DELETE' });
    loadEmails();
  }
  $('compose-window').classList.add('hidden');
  showToast('Rascunho descartado.');
});

document.querySelectorAll('.rich-toolbar [data-cmd]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.execCommand(btn.dataset.cmd, false, null);
    $('compose-editor').focus();
  });
});
$('btn-rt-link').addEventListener('click', () => {
  const url = prompt('Insere o URL (https://...):');
  if (url) document.execCommand('createLink', false, url);
});
$('btn-insert-signature').addEventListener('click', () => {
  if (!state.user?.signature) return;
  $('compose-editor').innerHTML += `<br><br><div>${escapeHtml(state.user.signature).replace(/\n/g, '<br>')}</div>`;
});
$('compose-file-input').addEventListener('change', async (e) => {
  for (const file of e.target.files) {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    state.compose.attachments.push({
      filename: file.name,
      contentType: file.type || 'application/octet-stream',
      contentBase64: btoa(bin),
    });
  }
  e.target.value = '';
  renderComposeAttachments();
});

$('compose-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api('/api/emails/send', {
      method: 'POST',
      body: JSON.stringify({
        to: $('compose-to').value,
        cc: $('compose-cc').value,
        bcc: $('compose-bcc').value,
        subject: $('compose-subject').value,
        text: $('compose-editor').innerText,
        html: $('compose-editor').innerHTML,
        inReplyTo: state.compose.inReplyTo,
        attachments: state.compose.attachments,
        draftId: state.compose.draftId,
      }),
    });
    $('compose-window').classList.add('hidden');
    const simOnly = (res.deliveryResults || []).some((r) => r.status === 'simulated-local-only');
    if (simOnly) {
      showToast('Guardado em Enviados! Para enviar para Gmail/Outlook, configura um Relay grátis em Servidor.');
    } else {
      showToast('Email enviado!');
    }
    loadEmails();
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-new-label').addEventListener('click', () => $('label-modal').classList.remove('hidden'));
$('btn-close-label-modal').addEventListener('click', () => $('label-modal').classList.add('hidden'));
$('label-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const res = await api('/api/labels', {
    method: 'POST',
    body: JSON.stringify({ name: $('label-name-input').value, color: $('label-color-input').value }),
  });
  state.labels.push(res.label);
  $('label-form').reset();
  $('label-modal').classList.add('hidden');
  renderLabelsSidebar();
  showToast('Marcador criado!');
});

init();
