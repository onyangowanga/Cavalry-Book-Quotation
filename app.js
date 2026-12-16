const API_URL = "https://script.google.com/macros/s/AKfycbx9xaPSdNyEa51Lws0iEBobfHrh4ZqAw4R5QO5YJi680D1B-S1HlRdrTxMi5QdXTccXEA/exec";
const CATALOG_API_URL = "https://api.cavalrypublishers.co.ke/api/v1/catalog";
const PUBLIC_API_URL = "https://api.cavalrypublishers.co.ke/api/v1";
const ADMIN_API_URL = "https://api.cavalrypublishers.co.ke/api/v1/admin";
const COMPANY_WHATSAPP = "254726953346"; // Replace with your primary business WhatsApp phone number
const TILL_NUMBER = "5675635"; // Buy Goods till for manual payments
let adminCacheInvalidation = Promise.resolve();
let preparedDocumentImage = null;
let preparedDocumentImagePromise = Promise.resolve(null);
let preparedDocumentImageKey = '';
let pendingWhatsAppShare = null;
let pendingCustomerInvoiceReference = '';
const ADMIN_MUTATION_ACTIONS = new Set([
  'add_book', 'add_expense', 'advance_production_stage', 'complete_order', 'confirm_invoice_payment',
  'confirm_reminder_sent', 'convert_quote_to_invoice', 'delete_quotation', 'manage_admin_record',
  'link_payment_sms_to_invoice', 'mark_order_item_printed', 'schedule_reminder',
  'set_production_stages', 'start_invoice_production', 'update_document',
  'update_book_cover', 'update_order_delivery_date', 'update_payment_sms_status'
]);

// Central fetch wrapper: surfaces a clear message instead of a raw JSON-parse crash when the
// Apps Script URL 404s, redirects to a sign-in page, or otherwise responds with non-JSON HTML.
async function postApi(payload) {
  let response;
  try {
    response = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload)
    });
  } catch (networkError) {
    throw new Error('Could not reach the server. Please check your internet connection.');
  }
  const text = await response.text();
  try {
    const result = JSON.parse(text);
    const sessionToken = String(payload.staffPassword || staffPassword);
    if (result.status === 'success' && ADMIN_MUTATION_ACTIONS.has(payload.action) && sessionToken.startsWith('SESSION-')) {
      const refreshCatalogue = payload.action === 'add_book' || payload.action === 'update_book_cover'
        || (payload.action === 'manage_admin_record' && payload.recordType === 'book');
      adminCacheInvalidation = adminCacheInvalidation.then(() => fetch(`${ADMIN_API_URL}/invalidate`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${sessionToken}` },
          body: JSON.stringify({ refreshCatalogue }),
          signal: AbortSignal.timeout(refreshCatalogue ? 25000 : 10000)
        }).then(response => {
          if (!response.ok) console.warn('Admin data cache invalidation returned HTTP', response.status);
        }).catch(error => {
          console.warn('Admin data cache could not be invalidated; fresh reads will still use Apps Script:', error);
        }));
    }
    return result;
  } catch (parseError) {
    throw new Error(`The server is unreachable right now (HTTP ${response.status}). The Apps Script deployment link may be outdated - please contact the admin.`);
  }
}

async function registerAdminApiSession(token, expiresAt) {
  const response = await fetch(`${ADMIN_API_URL}/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ staffPassword: token, expiresAt }),
    signal: AbortSignal.timeout(25000)
  });
  const result = await response.json();
  if (!response.ok || result.status !== 'success') {
    throw new Error(result.message || 'The VPS admin read session could not be registered.');
  }
  return result;
}

async function readAdminData(payload, forceRefresh = false) {
  await adminCacheInvalidation;
  if (!isStaff || !staffPassword.startsWith('SESSION-')) return postApi(payload);
  try {
    const response = await fetch(`${ADMIN_API_URL}/read`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${staffPassword}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ ...payload, forceRefresh }),
      signal: AbortSignal.timeout(25000)
    });
    const result = await response.json();
    if (!response.ok || result.status !== 'success') {
      throw new Error(result.message || `VPS admin read failed with HTTP ${response.status}.`);
    }
    return result;
  } catch (error) {
    console.warn('VPS admin read unavailable; falling back to Apps Script:', error);
    return postApi(payload);
  }
}

function getAdminReadStatus(result, label = 'Updated') {
  const updatedAt = result.cacheUpdatedAt ? new Date(result.cacheUpdatedAt) : new Date();
  const time = updatedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return result.cacheSource === 'postgresql-cache' ? `VPS cache · ${time}` : `${label} ${time}`;
}

function replaceAdminDocument(document) {
  if (!document || !document.type || !document.reference) return;
  const index = allDocuments.findIndex(entry =>
    entry.type === document.type && entry.reference === document.reference
  );
  if (index >= 0) allDocuments[index] = { ...allDocuments[index], ...document };
  else allDocuments.unshift(document);
  try {
    sessionStorage.setItem(DOCUMENTS_CACHE_KEY, JSON.stringify({
      documents: allDocuments,
      savedAt: new Date().toISOString()
    }));
  } catch (error) {
    console.warn('Updated document cache could not be saved in this tab:', error);
  }
  renderAccountingSummary();
  renderDocumentsTable();
}

function refreshAdminDocumentsInBackground() {
  window.setTimeout(() => {
    if (isStaff) loadDocumentsTracker(true);
  }, 1000);
}

function applyPaymentResult(result) {
  if (result.invoice) replaceAdminDocument(result.invoice);
  if (result.data) {
    const receipt = {
      ...result.data,
      type: 'receipt',
      reference: result.reference || result.data.reference,
      trackingUrl: result.trackingUrl || '',
      expectedDeliveryDate: result.expectedDeliveryDate || ''
    };
    replaceAdminDocument(receipt);
  }
  refreshAdminDocumentsInBackground();
}

// drive.google.com/thumbnail links are blocked by CORS; googleusercontent.com serves the same image without that restriction.
function formatDriveUrl(url) {
  if (!url) return url;
  const match = url.match(/\/d\/([a-zA-Z0-9_-]+)/) || url.match(/id=([a-zA-Z0-9_-]+)/);
  if (match && match[1]) {
    return `https://lh3.googleusercontent.com/d/${match[1]}=s1000`;
  }
  return url;
}

pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/2.16.105/pdf.worker.min.js';

// Labels are for display only; the backend remains authoritative for original prices.
const SIZE_LABELS = {
  "1": "A5 Size",
  "2": "A4 Size",
  "3": "A6 Size"
};

let rawCatalog = [];
let catalog = [];
let cart = [];
let catalogProgressTimer;
let catalogueView = 'grid';
const quotationNumber = `CAV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;
const MINIMUM_ORDER_AMOUNT = 500;
const IS_ADMIN_PORTAL = location.pathname.startsWith('/admin/');

let isStaff = false;
let staffPassword = '';
let staffUsername = '';
let offsetHistory = [];
let activeAppTab = 'catalogue';
let currentQuotationReference = '';
let quotationSignature = '';
let currentDocument = null;
let allDocuments = [];
let documentsFilter = 'all';
let customersDirectory = [];
const DOCUMENTS_CACHE_KEY = 'cavalry-admin-documents-v1';
let documentsRequest = null;
let customBookQuoteDraft = null;
let customBookPdf = null;
let customBookCoverDataUrl = '';
let customBookCoverRenderVersion = 0;
let activeBookCoverEdit = null;
let allExpenses = [];
let expensesRequest = null;
let paymentSmsEntries = [];
let paymentSmsRequest = null;
let linkingPaymentSmsId = '';
let paymentSmsFilter = 'PENDING';
let editingDocument = null;
let reminderInvoices = [];
let reminderHistory = [];
let activeReminder = null;

const OFFSET_PAPER_COSTS = {
  'Bond 70': 1100,
  'Bond 80': 1300,
  'Art 135': 2400,
  'Art 150': 2800,
  'Art 175': 2800
};
const OFFSET_PAPER_DIVISORS = { A3: 1, A4: 2, A5: 4, A6: 8 };
const OFFSET_MACHINE_COSTS = { 'GTO 46': 250, SM: 300 };
const OFFSET_SIDES = { 'Single sided': 1, 'Double sided': 2 };
const OFFSET_PLATE_COST = 250;
const MASS_PRODUCTION_THRESHOLD = 500;
const MASS_ART_CARD_COST = 5000;
const MASS_BOND_80_COST = 1300;
const MASS_GENERAL_OVERALL_PER_1000 = 1000;
const MASS_COVER_GENERAL_PER_COPY = { A5: 30, A4: 45, A6: 25 };
const CLIENT_PROFIT_MARKUP = 0.20;
const ADMIN_PROFIT_MARKUP = 0.20;

if (IS_ADMIN_PORTAL) {
  document.body.classList.add('admin-portal');
  document.title = 'Cavalry Publishers | Admin';
  document.querySelector('.intro h2').textContent = 'Admin workspace';
  document.querySelector('.intro p').textContent = 'Documents, payments and business operations.';
  document.getElementById('catalogueTabButton').textContent = 'Manage catalogue';
}

window.addEventListener('load', async () => {
  if (!IS_ADMIN_PORTAL) {
    restoreCartDraft();
    loadCatalog();
    calculateClientMassQuote('booklet');
  }
  updateStaffUI();
  const restored = await restoreStaffSession();
  if (IS_ADMIN_PORTAL && !restored) openStaffLoginModal();
  syncTopbarHeight();
});
window.addEventListener('resize', syncTopbarHeight);

function saveCartDraft() {
  try {
    localStorage.setItem('cavalry-cart-v1', JSON.stringify({ items: cart }));
  } catch (error) { console.warn('Cart could not be saved on this device:', error); }
}

function restoreCartDraft() {
  try {
    const draft = JSON.parse(localStorage.getItem('cavalry-cart-v1') || 'null');
    if (!draft) return;
    cart = Array.isArray(draft.items) ? draft.items.filter(item => item && Number(item.quantity) > 0).map(item => ({ ...item, pricePending: false })) : [];
  } catch (error) { console.warn('Saved cart could not be restored:', error); }
}

async function restoreStaffSession() {
  try {
    const saved = JSON.parse(sessionStorage.getItem('cavalry-staff-session') || 'null');
    if (!saved) return false;
    if (!saved.token || saved.expiresAt <= Date.now()) {
      sessionStorage.removeItem('cavalry-staff-session');
      return false;
    }
    const result = await postApi({ action: 'restore_session', staffPassword: saved.token });
    if (result.status !== 'success') {
      sessionStorage.removeItem('cavalry-staff-session');
      return false;
    }
    staffPassword = saved.token;
    staffUsername = result.username;
    isStaff = true;
    try {
      await registerAdminApiSession(staffPassword, saved.expiresAt);
    } catch (error) {
      console.warn('VPS admin reads will use Apps Script until its session is available:', error);
    }
    updateStaffUI();
    loadCustomersDirectory();
    if (IS_ADMIN_PORTAL) switchAppTab('documents');
    return true;
  } catch (error) {
    console.warn('Staff session requires an online connection to restore:', error);
    return false;
  }
}

// Keeps the fixed header's real height in sync so page content never sits underneath it.
function syncTopbarHeight() {
  const topbar = document.querySelector('.topbar');
  if (!topbar) return;
  document.documentElement.style.setProperty('--topbar-height', `${topbar.offsetHeight}px`);
}

function loadCatalog() {
    showCatalogProgress(8, 'Connecting to the catalogue...');
    catalogProgressTimer = setInterval(() => {
      const progressBar = document.querySelector('.catalog-progress');
      if (!progressBar) return;
      const current = Number(progressBar.dataset.progress || 8);
      showCatalogProgress(Math.min(90, current + (current < 45 ? 7 : 3)), current < 35 ? 'Fetching catalogue data...' : 'Preparing book listings...');
    }, 350);
    const fetchCatalog = (url, options = {}) => fetch(url, { redirect: 'follow', cache: 'no-store', ...options })
      .then(res => {
        if (!res.ok) throw new Error(`Catalogue request failed with HTTP ${res.status}.`);
        return res.json();
      })
      .then(response => {
        if (response.status !== 'success' || !Array.isArray(response.data)) {
          throw new Error(response.message || 'The catalogue response was invalid.');
        }
        return response;
      });

    return fetchCatalog(CATALOG_API_URL, { signal: AbortSignal.timeout(6000) })
    .catch(apiError => {
      console.warn('Catalogue API unavailable; falling back to Google Sheets:', apiError);
      // Cache-bust the fallback so a manual refresh gets the latest source-of-truth data.
      return fetchCatalog(`${API_URL}?t=${Date.now()}`);
    })
    .then(response => {
        showCatalogProgress(100, 'Catalogue ready');
        rawCatalog = sortCatalogue(response.data);
        catalog = rawCatalog;
        displayBooks(catalog);
        populateBookSuggestions(catalog);
    })
    .catch(err => {
        console.error('Catalogue Load Error:', err);
        showCatalogError('Check your connection and try again.');
    })
    .finally(() => setRefreshButtonLoading(false));
}

function refreshCatalog() {
  setRefreshButtonLoading(true);
  loadCatalog();
}

function setRefreshButtonLoading(isLoading) {
  const button = document.getElementById('refreshCatalogButton');
  if (!button) return;
  button.disabled = isLoading;
  button.classList.toggle('is-loading', isLoading);
}

function openStaffLoginModal() {
  const modal = document.getElementById('staffLoginModal');
  modal.style.display = 'flex';
  const usernameInput = document.getElementById('staffUsernameInput');
  const input = document.getElementById('staffPasswordInput');
  const checkbox = document.getElementById('showStaffPassword');
  usernameInput.value = '';
  input.value = '';
  input.type = 'password';
  checkbox.checked = false;
  usernameInput.focus();
}

function closeStaffLoginModal() { document.getElementById('staffLoginModal').style.display = 'none'; }

function toggleStaffPasswordVisibility() {
  const input = document.getElementById('staffPasswordInput');
  const checkbox = document.getElementById('showStaffPassword');
  input.type = checkbox.checked ? 'text' : 'password';
}

async function submitStaffLogin() {
  const usernameInput = document.getElementById('staffUsernameInput');
  const input = document.getElementById('staffPasswordInput');
  const button = document.getElementById('staffLoginSubmitButton');
  const label = button.querySelector('.login-button-label');
  const username = usernameInput.value.trim();
  const password = input.value;
  if (!username || !password) {
    alert('Please enter your username and password.');
    (username ? input : usernameInput).focus();
    return;
  }
  button.disabled = true;
  button.classList.add('is-loading');
  label.textContent = 'Signing in...';
  try {
    const result = await postApi({ action: 'login', username, password });
    if (result.status !== 'success') throw new Error(result.message || 'Incorrect username or password.');
    staffPassword = result.sessionToken || password;
    if (result.sessionToken) {
      try { sessionStorage.setItem('cavalry-staff-session', JSON.stringify({ token: result.sessionToken, expiresAt: result.expiresAt })); }
      catch (error) { console.warn('Staff session could not be saved:', error); }
      try {
        await registerAdminApiSession(result.sessionToken, result.expiresAt);
      } catch (error) {
        console.warn('VPS admin reads will use Apps Script until its session is available:', error);
      }
    }
    staffUsername = username;
    isStaff = true;
    closeStaffLoginModal();
    updateStaffUI();
    if (IS_ADMIN_PORTAL) switchAppTab('documents');
    loadCustomersDirectory();
  } catch (error) {
    console.error('Staff login failed:', error);
    alert('Incorrect username/password or login service unavailable.');
    input.value = '';
    input.focus();
  } finally {
    button.disabled = false;
    button.classList.remove('is-loading');
    label.textContent = 'Log in';
  }
}

function logoutStaff() {
  closePaymentReminder();
  reminderInvoices = [];
  reminderHistory = [];
  if (staffPassword.startsWith('SESSION-')) {
    fetch(`${ADMIN_API_URL}/logout`, { method: 'POST', headers: { Authorization: `Bearer ${staffPassword}` } })
      .catch(error => console.warn('VPS admin session revocation failed:', error));
    postApi({ action: 'logout_session', staffPassword }).catch(error => console.warn('Session revocation failed:', error));
  }
  sessionStorage.removeItem('cavalry-staff-session');
  sessionStorage.removeItem(DOCUMENTS_CACHE_KEY);
  allDocuments = [];
  allExpenses = [];
  paymentSmsEntries = [];
  document.getElementById('customerNamesList').innerHTML = '';
  isStaff = false;
  staffPassword = '';
  staffUsername = '';
  customersDirectory = [];
  updateStaffUI();
  if (IS_ADMIN_PORTAL) openStaffLoginModal();
}

// Lets staff autofill a returning client's phone number the moment they pick a saved name.
async function loadCustomersDirectory() {
  if (!isStaff) return;
  try {
    const result = await readAdminData({ action: 'list_customers', staffPassword });
    if (result.status !== 'success') throw new Error(result.message || 'Customers could not be loaded.');
    customersDirectory = result.data || [];
    const datalist = document.getElementById('customerNamesList');
    if (datalist) datalist.innerHTML = customersDirectory.map(c => `<option value="${escapeHtml(c.name)}"></option>`).join('');
  } catch (error) {
    console.error('Loading customers failed:', error);
  }
}

function applyCustomerAutofill(nameFieldId, phoneFieldId, selectedName) {
  const match = customersDirectory.find(c => c.name.toLowerCase() === String(selectedName || '').trim().toLowerCase());
  if (!match) return;
  const phoneField = document.getElementById(phoneFieldId);
  if (phoneField && !phoneField.value.trim()) phoneField.value = match.phone;
}

function updateStaffUI() {
  document.body.classList.toggle('staff-authenticated', isStaff);
  if (IS_ADMIN_PORTAL) document.documentElement.classList.toggle('admin-portal-authenticated', isStaff);
  const loginButton = document.getElementById('staffLoginButton');
  const logoutButton = document.getElementById('staffLogoutButton');
  const offsetTabButton = document.getElementById('offsetTabButton');
  const documentsTabButton = document.getElementById('documentsTabButton');
  const productionTabButton = document.getElementById('productionTabButton');
  const expensesTabButton = document.getElementById('expensesTabButton');
  const financeTabButton = document.getElementById('financeTabButton');
  const discountRow = document.getElementById('discountRow');
  if (!isStaff && editingDocument) cancelJobQuoteEdit();
  if (loginButton) loginButton.style.display = isStaff ? 'none' : 'inline-flex';
  if (logoutButton) logoutButton.style.display = isStaff ? 'inline-flex' : 'none';
  if (offsetTabButton) offsetTabButton.style.display = 'none';
  if (documentsTabButton) documentsTabButton.style.display = isStaff ? 'inline-flex' : 'none';
  if (productionTabButton) productionTabButton.style.display = 'none';
  if (expensesTabButton) expensesTabButton.style.display = 'none';
  if (financeTabButton) financeTabButton.style.display = 'none';
  if (discountRow) discountRow.style.display = isStaff ? 'block' : 'none';
  if (!isStaff) document.getElementById('discountInput').value = 0;
  if (rawCatalog.length) {
    const query = document.getElementById('searchInput').value.toLowerCase().trim();
    displayBooks(query ? catalog.filter(b => `${b.title} ${b.author}`.toLowerCase().includes(query)) : catalog);
  }
  renderCart();
  if (!isStaff && ['offset', 'documents', 'production', 'expenses', 'finance', 'jobquote', 'reminders'].includes(activeAppTab)) switchAppTab('mass');
  syncTopbarHeight();
}

function getDiscountValue() {
  if (!isStaff) return 0;
  return Math.max(0, parseFloat(document.getElementById('discountInput').value) || 0);
}

function switchAppTab(tabName) {
  const cataloguePanel = document.getElementById('catalogueTabPanel');
  const massPanel = document.getElementById('massTabPanel');
  const offsetPanel = document.getElementById('offsetTabPanel');
  const documentsPanel = document.getElementById('documentsTabPanel');
  const productionPanel = document.getElementById('productionTabPanel');
  const expensesPanel = document.getElementById('expensesTabPanel');
  const financePanel = document.getElementById('financeTabPanel');
  const jobQuotePanel = document.getElementById('jobQuoteTabPanel');
  const remindersPanel = document.getElementById('remindersTabPanel');
  const catalogueButton = document.getElementById('catalogueTabButton');
  const massButton = document.getElementById('massTabButton');
  const offsetButton = document.getElementById('offsetTabButton');
  const documentsButton = document.getElementById('documentsTabButton');
  const productionButton = document.getElementById('productionTabButton');
  const expensesButton = document.getElementById('expensesTabButton');
  const financeButton = document.getElementById('financeTabButton');
  const adminTabs = ['offset', 'documents', 'production', 'expenses', 'finance', 'jobquote', 'reminders'];
  const requestedTab = adminTabs.includes(tabName) && !isStaff ? 'mass' : tabName;
  activeAppTab = requestedTab;
  const panelsByName = { catalogue: cataloguePanel, mass: massPanel, offset: offsetPanel, documents: documentsPanel, production: productionPanel, expenses: expensesPanel, finance: financePanel, jobquote: jobQuotePanel, reminders: remindersPanel };
  const activePanel = panelsByName[requestedTab] || cataloguePanel;
  [cataloguePanel, massPanel, offsetPanel, documentsPanel, productionPanel, expensesPanel, financePanel, jobQuotePanel, remindersPanel].forEach(panel => {
    if (!panel) return;
    const isActive = panel === activePanel;
    panel.hidden = !isActive;
    panel.classList.toggle('is-active', isActive);
  });
  [[catalogueButton, 'catalogue'], [massButton, 'mass'], [offsetButton, 'offset'], [documentsButton, 'documents'], [productionButton, 'production'], [expensesButton, 'expenses'], [financeButton, 'finance']].forEach(([button, name]) => {
    if (!button) return;
    const isActive = name === requestedTab || (name === 'documents' && ['jobquote', 'reminders'].includes(requestedTab));
    button.classList.toggle('is-active', isActive);
    button.setAttribute('aria-selected', String(isActive));
  });
  if (requestedTab === 'documents') {
    loadDocumentsTracker();
    loadPaymentSmsInbox();
  }
  if (requestedTab === 'catalogue' && IS_ADMIN_PORTAL && !catalog.length) loadCatalog();
  if (requestedTab === 'production') loadProductionQueue();
  if (requestedTab === 'expenses') loadExpensesTab();
  if (requestedTab === 'finance') loadFinancials();
  if (requestedTab === 'reminders') loadPaymentReminders();
}

async function loadPaymentSmsInbox(forceRefresh = false) {
  if (!isStaff) return;
  if (paymentSmsRequest) return paymentSmsRequest;
  const tableBody = document.getElementById('paymentSmsTableBody');
  const syncStatus = document.getElementById('paymentSmsSyncStatus');
  const token = staffPassword;
  if (!paymentSmsEntries.length) tableBody.innerHTML = '<tr><td colspan="5" class="documents-empty">Loading forwarded messages...</td></tr>';
  if (syncStatus) syncStatus.textContent = 'Loading…';

  paymentSmsRequest = (async () => {
    try {
      const result = await readAdminData({ action: 'list_payment_sms', staffPassword: token }, forceRefresh);
      if (!isStaff || token !== staffPassword) return;
      if (result.status !== 'success') throw new Error(result.message || 'Forwarded messages could not be loaded.');
      paymentSmsEntries = Array.isArray(result.data) ? result.data : [];
      renderPaymentSmsInbox();
      if (syncStatus) syncStatus.textContent = getAdminReadStatus(result);
    } catch (error) {
      console.error('Loading forwarded payment SMS failed:', error);
      if (syncStatus) syncStatus.textContent = error.message || 'Messages unavailable.';
      if (!paymentSmsEntries.length) {
        tableBody.innerHTML = '<tr><td colspan="5" class="documents-empty">Forwarded messages are unavailable. Check the connection and refresh.</td></tr>';
      }
    }
  })().finally(() => { paymentSmsRequest = null; });
  return paymentSmsRequest;
}

function renderPaymentSmsInbox() {
  const tableBody = document.getElementById('paymentSmsTableBody');
  if (!tableBody) return;
  const filter = document.getElementById('paymentSmsFilter');
  if (filter && filter.value !== paymentSmsFilter) filter.value = paymentSmsFilter;
  const filteredEntries = paymentSmsEntries.filter(entry => {
    const status = String(entry.status || 'PENDING').toUpperCase();
    if (paymentSmsFilter === 'ALL') return true;
    if (paymentSmsFilter === 'VERIFIED') return status === 'VERIFIED' || status === 'REVIEWED';
    return status === paymentSmsFilter;
  });
  if (!filteredEntries.length) {
    const message = paymentSmsEntries.length
      ? `No ${paymentSmsFilter.toLowerCase()} messages. Choose another filter to view other messages.`
      : 'No forwarded payment messages yet.';
    tableBody.innerHTML = `<tr><td colspan="6" class="documents-empty">${escapeHtml(message)}</td></tr>`;
    return;
  }
  tableBody.innerHTML = filteredEntries.map(entry => {
    const received = entry.receivedAt && Number.isFinite(new Date(entry.receivedAt).getTime())
      ? new Date(entry.receivedAt).toLocaleString()
      : escapeHtml(entry.receivedAt || '');
    const rawStatus = String(entry.status || 'PENDING').toUpperCase();
    const status = rawStatus === 'REVIEWED' ? 'VERIFIED' : rawStatus;
    const parsedPayment = entry.parsedPayment || {};
    const actions = renderPaymentSmsActions(entry, status);
    return `<tr>
      <td data-label="Received">${received}</td>
      <td data-label="Transaction code">${escapeHtml(parsedPayment.transactionCode || 'Not detected')}</td>
      <td data-label="Amount">${parsedPayment.amount ? formatKshs(parsedPayment.amount) : 'Not detected'}</td>
      <td data-label="SMS message" class="payment-sms-message">${escapeHtml(entry.message)}</td>
      <td data-label="Review status"><span class="document-status-tag ${status === 'VERIFIED' || status === 'LINKED' ? 'is-paid' : status === 'PENDING' ? 'is-pending' : 'is-quoted'}">${escapeHtml(status)}</span></td>
      <td data-label="Actions">${actions}</td>
    </tr>`;
  }).join('');
}

function renderPaymentSmsActions(entry, status) {
  const id = escapeHtml(entry.id);
  if (status === 'ARCHIVED') {
    return `<div class="documents-row-actions"><button type="button" onclick="managePaymentSms('${id}', 'restore')">Restore</button>${!entry.linkedInvoice && !entry.receiptReference ? `<button type="button" onclick="managePaymentSms('${id}', 'delete')">Delete permanently</button>` : ''}</div>`;
  }
  const controls = [];
  if (status === 'PENDING') {
    controls.push(`<button type="button" onclick="updatePaymentSmsStatus('${id}', 'VERIFIED')">Verify message</button>`);
    controls.push(`<button type="button" onclick="updatePaymentSmsStatus('${id}', 'IGNORED')">Ignore</button>`);
  } else if (status === 'VERIFIED') {
    controls.push(`<button type="button" onclick="togglePaymentSmsLinkForm('${id}')">${linkingPaymentSmsId === entry.id ? 'Cancel' : 'Link to invoice'}</button>`);
  }
  controls.push(`<button type="button" onclick="managePaymentSms('${id}', 'archive')">Archive</button>`);
  if (!entry.linkedInvoice && !entry.receiptReference) {
    controls.push(`<button type="button" onclick="managePaymentSms('${id}', 'delete')">Delete permanently</button>`);
  }
  const receipt = status === 'LINKED'
    ? `Recorded as <strong>${escapeHtml(entry.receiptReference || 'receipt')}</strong> for <strong>${escapeHtml(entry.linkedInvoice || 'invoice')}</strong>`
    : '';
  const linkForm = status === 'VERIFIED' && linkingPaymentSmsId === entry.id ? renderPaymentSmsLinkForm(entry) : '';
  return `${receipt}<div class="documents-row-actions">${controls.join('')}</div>${linkForm}`;
}

async function managePaymentSms(id, operation) {
  if (!isStaff || !id || !['archive', 'restore', 'delete'].includes(operation)) return;
  const promptText = operation === 'delete'
    ? 'Permanently delete this unlinked payment SMS? This cannot be undone.'
    : operation === 'archive'
      ? 'Archive this payment SMS? It will be hidden from the default pending list and can be restored.'
      : 'Restore this archived payment SMS?';
  if (!confirm(promptText)) return;
  const status = document.getElementById('paymentSmsSyncStatus');
  if (status) status.textContent = `${operation === 'delete' ? 'Deleting' : operation === 'archive' ? 'Archiving' : 'Restoring'} payment SMS…`;
  try {
    const result = await postApi({ action: 'manage_admin_record', recordType: 'payment_sms', operation, reference: id, staffPassword });
    if (result.status !== 'success') throw new Error(result.message || 'The payment SMS could not be updated.');
    if (operation === 'restore') paymentSmsFilter = 'ALL';
    if (operation === 'delete') {
      paymentSmsEntries = paymentSmsEntries.filter(entry => entry.id !== id);
    } else {
      paymentSmsEntries = paymentSmsEntries.map(entry => entry.id === id
        ? { ...entry, status: operation === 'archive' ? 'ARCHIVED' : 'PENDING' }
        : entry);
    }
    renderPaymentSmsInbox();
    if (status) status.textContent = 'Payment SMS updated.';
  } catch (error) {
    console.error('Updating payment SMS record failed:', error);
    if (status) status.textContent = error.message || 'The payment SMS could not be updated.';
  }
}

function setPaymentSmsFilter(filter) {
  const allowedFilters = ['PENDING', 'VERIFIED', 'LINKED', 'IGNORED', 'ARCHIVED', 'ALL'];
  if (!allowedFilters.includes(filter)) return;
  paymentSmsFilter = filter;
  renderPaymentSmsInbox();
}

function getOpenInvoicesForSmsLink() {
  return allDocuments.filter(doc =>
    doc.type === 'invoice' &&
    ['PENDING', 'PARTIALLY_PAID'].includes(String(doc.status || '').toUpperCase()) &&
    Number(doc.balance ?? doc.total) > 0
  );
}

function renderPaymentSmsLinkForm(entry) {
  const invoices = getOpenInvoicesForSmsLink();
  const payment = entry.parsedPayment || {};
  const options = invoices.map(invoice =>
    `<option value="${escapeHtml(invoice.reference)}">${escapeHtml(invoice.reference)} · ${escapeHtml(invoice.clientName || 'Valued Client')} · balance ${formatKshs(invoice.balance ?? invoice.total)}</option>`
  ).join('');
  const formBody = invoices.length
    ? `<label class="payment-sms-link-field"><span class="field-label">Invoice</span><select id="paymentSmsInvoice-${escapeHtml(entry.id)}"><option value="">Select an outstanding invoice</option>${options}</select></label>
      <label class="payment-sms-link-field"><span class="field-label">Amount received (Kshs)</span><input id="paymentSmsAmount-${escapeHtml(entry.id)}" type="number" min="0.01" step="0.01" inputmode="decimal" value="${Number(payment.amount) > 0 ? escapeHtml(payment.amount) : ''}" placeholder="${Number(payment.amount) > 0 ? '' : 'Enter amount manually'}" required></label>
      <label class="payment-sms-link-field"><span class="field-label">M-Pesa transaction code</span><input id="paymentSmsCode-${escapeHtml(entry.id)}" type="text" autocomplete="off" spellcheck="false" value="${escapeHtml(payment.transactionCode || '')}" placeholder="${payment.transactionCode ? '' : 'Enter code manually'}" required></label>
      <p class="payment-sms-parsing-note">${Number(payment.amount) > 0 && payment.transactionCode ? `Detected ${formatKshs(payment.amount)} · ${escapeHtml(payment.transactionCode)}` : 'Could not detect all payment details. Enter them from the SMS.'}</p>
      <button type="button" class="custom-btn" onclick="linkPaymentSmsToInvoice('${escapeHtml(entry.id)}')">Record verified payment</button>`
    : '<p class="payment-sms-link-empty">No outstanding invoices are loaded. Refresh the admin dashboard and try again.</p>';
  return `<div class="payment-sms-link-form">${formBody}<p class="payment-sms-link-warning">This records an M-Pesa receipt and updates the invoice balance. Verify the SMS against the M-Pesa business account first.</p></div>`;
}

function togglePaymentSmsLinkForm(id) {
  linkingPaymentSmsId = linkingPaymentSmsId === id ? '' : id;
  renderPaymentSmsInbox();
}

async function linkPaymentSmsToInvoice(smsId) {
  if (!isStaff || !smsId) return;
  const invoiceReference = document.getElementById(`paymentSmsInvoice-${smsId}`).value;
  const paymentAmount = Number(document.getElementById(`paymentSmsAmount-${smsId}`).value);
  const transactionCode = document.getElementById(`paymentSmsCode-${smsId}`).value.trim();
  const sms = paymentSmsEntries.find(entry => entry.id === smsId);
  const invoice = getOpenInvoicesForSmsLink().find(entry => entry.reference === invoiceReference);
  if (!invoiceReference || !invoice) {
    alert('Choose an outstanding invoice.');
    return;
  }
  if (!Number.isFinite(paymentAmount) || paymentAmount <= 0 || paymentAmount - Number(invoice.balance ?? invoice.total) > 0.005) {
    alert(`Enter an amount greater than zero and no more than ${formatKshs(invoice.balance ?? invoice.total)}.`);
    return;
  }
  if (!transactionCode || !String(sms && sms.message || '').toUpperCase().includes(transactionCode.toUpperCase())) {
    alert('Enter the M-Pesa transaction code exactly as it appears in the SMS.');
    return;
  }
  if (sms.parsedPayment && sms.parsedPayment.amount && Math.abs(paymentAmount - sms.parsedPayment.amount) > 0.005) {
    alert('The amount does not match the amount detected in the SMS.');
    return;
  }
  if (!confirm(`Record ${formatKshs(paymentAmount)} as received for invoice ${invoiceReference}? Confirm you verified the SMS against the M-Pesa business account.`)) return;

  const status = document.getElementById('paymentSmsSyncStatus');
  if (status) status.textContent = 'Recording verified payment…';
  try {
    const result = await postApi({
      action: 'link_payment_sms_to_invoice',
      staffPassword,
      smsId,
      invoiceReference,
      transactionCode,
      paymentAmount
    });
    if (result.status !== 'success') throw new Error(result.message || 'The verified SMS could not be linked.');
    linkingPaymentSmsId = '';
    applyPaymentResult(result);
    paymentSmsEntries = paymentSmsEntries.map(entry => entry.id === smsId
      ? { ...entry, status: 'LINKED', linkedInvoice: invoiceReference, receiptReference: result.reference }
      : entry);
    renderPaymentSmsInbox();
    if (status) status.textContent = `Payment recorded as receipt ${result.reference}.`;
  } catch (error) {
    console.error('Linking verified SMS to invoice failed:', error);
    if (status) status.textContent = error.message || 'Payment could not be recorded.';
    alert(error.message || 'Payment could not be recorded. Please retry.');
  }
}

async function updatePaymentSmsStatus(id, reviewStatus) {
  if (!isStaff || !['VERIFIED', 'IGNORED'].includes(reviewStatus)) return;
  if (reviewStatus === 'VERIFIED' && !confirm('Have you verified this payment against your M-Pesa business account?')) return;
  if (reviewStatus === 'IGNORED' && !confirm('Mark this forwarded message as not a payment?')) return;
  const status = document.getElementById('paymentSmsSyncStatus');
  if (status) status.textContent = reviewStatus === 'VERIFIED' ? 'Verifying message…' : 'Ignoring message…';
  try {
    const result = await postApi({ action: 'update_payment_sms_status', staffPassword, id, reviewStatus });
    if (result.status !== 'success') throw new Error(result.message || 'The review status could not be saved.');
    if (reviewStatus === 'VERIFIED') paymentSmsFilter = 'VERIFIED';
    paymentSmsEntries = paymentSmsEntries.map(entry => entry.id === id
      ? { ...entry, status: reviewStatus, reviewedAt: new Date().toISOString() }
      : entry);
    renderPaymentSmsInbox();
  } catch (error) {
    console.error('Updating forwarded payment SMS review failed:', error);
    if (status) status.textContent = error.message || 'Review status could not be saved.';
  }
}

async function loadPaymentReminders(forceRefresh = false) {
  if (!isStaff) return;
  const button = document.getElementById('refreshRemindersButton');
  if (button.disabled) return;
  const token = staffPassword;
  button.disabled = true;
  const status = document.getElementById('remindersStatus');
  status.textContent = 'Checking outstanding balances...';
  try {
    const result = await readAdminData({ action: 'list_reminders', staffPassword: token }, forceRefresh);
    if (!isStaff || token !== staffPassword) return;
    if (result.status !== 'success') throw new Error(result.message || 'Reminders could not be loaded.');
    reminderInvoices = Array.isArray(result.data) ? result.data : [];
    reminderHistory = Array.isArray(result.history) ? result.history : [];
    renderPaymentReminders();
    status.textContent = reminderInvoices.length
      ? `${result.cacheSource === 'postgresql-cache' ? 'VPS cached balances' : 'Balances checked'} ${new Date(result.cacheUpdatedAt || Date.now()).toLocaleTimeString()}. Showing ${reminderInvoices.length} invoice${reminderInvoices.length === 1 ? '' : 's'} with outstanding balances.`
      : 'No invoices have an outstanding balance.';
  } catch (error) {
    status.textContent = error.message || 'Connect to refresh payment reminders.';
  } finally { button.disabled = false; }
}

function renderPaymentReminders() {
  const today = currentFinanceDate();
  const filter = document.getElementById('reminderFilter').value;
  const query = document.getElementById('reminderSearch').value.trim().toLowerCase();
  const isSnoozed = invoice => Boolean(invoice.reminderSchedule?.snoozeUntil && invoice.reminderSchedule.snoozeUntil > today);
  const dueDate = invoice => invoice.reminderSchedule?.promisedDate || invoice.reminderSchedule?.dueDate || '';
  const isOverdue = invoice => !isSnoozed(invoice) && Boolean(dueDate(invoice) && dueDate(invoice) < today);
  const outstanding = reminderInvoices.reduce((total, invoice) => total + Number(invoice.balance || 0), 0);
  const completed = reminderInvoices.filter(invoice => invoice.orderState === 'COMPLETED');
  const inProgress = reminderInvoices.filter(invoice => invoice.orderState === 'IN_PROGRESS');
  const overdue = reminderInvoices.filter(isOverdue);
  document.getElementById('reminderSummary').innerHTML = [
    { label: 'Total outstanding', value: formatKshs(outstanding), detail: `${reminderInvoices.length} unpaid invoice${reminderInvoices.length === 1 ? '' : 's'}` },
    { label: 'Completed / delivered', value: formatKshs(completed.reduce((total, invoice) => total + Number(invoice.balance || 0), 0)), detail: `${completed.length} order${completed.length === 1 ? '' : 's'} awaiting payment` },
    { label: 'In progress', value: formatKshs(inProgress.reduce((total, invoice) => total + Number(invoice.balance || 0), 0)), detail: `${inProgress.length} order${inProgress.length === 1 ? '' : 's'} with balances` },
    { label: 'Overdue', value: formatKshs(overdue.reduce((total, invoice) => total + Number(invoice.balance || 0), 0)), detail: `${overdue.length} unpaid invoice${overdue.length === 1 ? '' : 's'}`, alert: overdue.length > 0 }
  ].map(card => `<div class="reminder-summary-card${card.alert ? ' is-alert' : ''}"><span>${card.label}</span><strong>${card.value}</strong><small>${card.detail}</small></div>`).join('');
  const invoices = reminderInvoices.filter(invoice => {
    const snoozed = isSnoozed(invoice);
    if (query && !`${invoice.reference} ${invoice.clientName} ${invoice.orderReference || ''}`.toLowerCase().includes(query)) return false;
    if (filter === 'ready') return !snoozed;
    if (filter === 'in-progress') return invoice.orderState === 'IN_PROGRESS';
    if (filter === 'completed') return invoice.orderState === 'COMPLETED';
    if (filter === 'overdue') return isOverdue(invoice);
    if (filter === 'snoozed') return snoozed;
    return true;
  });
  document.getElementById('remindersTableBody').innerHTML = invoices.length ? invoices.map(invoice => {
    const schedule = invoice.reminderSchedule || {};
    const orderLabel = invoice.orderState === 'COMPLETED' ? 'Completed / delivered'
      : invoice.orderState === 'IN_PROGRESS' ? escapeHtml(invoice.orderProductionStatus || 'In production')
        : invoice.orderState === 'ARCHIVED' ? 'Order archived' : 'No production order';
    return `<tr>
      <td data-label="Invoice / client">${escapeHtml(invoice.reference)}<br>${escapeHtml(invoice.clientName)}</td>
      <td data-label="Order">${invoice.orderReference ? `${escapeHtml(invoice.orderReference)}<br>` : ''}${orderLabel}</td>
      <td data-label="Total / paid">Total ${formatKshs(invoice.total)}<br>Paid ${formatKshs(invoice.amountPaid)}</td>
      <td data-label="Balance"><strong>${formatKshs(invoice.balance)}</strong></td>
      <td data-label="Dates">Due: ${escapeHtml(schedule.dueDate || 'Not set')}<br>Promised: ${escapeHtml(schedule.promisedDate || 'Not set')}<br>Snooze: ${escapeHtml(schedule.snoozeUntil || 'Not set')}</td>
      <td data-label="Last reminder">${invoice.lastReminderAt ? escapeHtml(new Date(invoice.lastReminderAt).toLocaleString()) : 'Never'}<br>${Number(invoice.reminderCount || 0)} sent</td>
      <td data-label="Actions"><div class="documents-row-actions"><button type="button" data-reminder-reference="${escapeHtml(invoice.reference)}">Reminder / history</button><button type="button" data-reminder-invoice="${escapeHtml(invoice.reference)}">View invoice</button></div></td>
    </tr>`;
  }).join('') : '<tr><td colspan="7" class="documents-empty">No outstanding invoices match this view.</td></tr>';
}

document.getElementById('remindersTableBody').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.reminderReference) openPaymentReminder(button.dataset.reminderReference);
  if (button.dataset.reminderInvoice) viewReminderInvoice(button.dataset.reminderInvoice);
});

async function viewReminderInvoice(reference) {
  if (!isStaff) return;
  try {
    const result = await readAdminData({ action: 'get_document_data', reference });
    if (result.status !== 'success') throw new Error(result.message || 'Invoice could not be loaded.');
    currentDocument = result.data;
    openDocumentPreview();
  } catch (error) { document.getElementById('remindersStatus').textContent = error.message; }
}

function renderReminderHistory(reference) {
  const history = reminderHistory.filter(entry => entry.invoiceReference === reference).slice().reverse();
  document.getElementById('reminderHistory').innerHTML = history.length ? history.map(entry => {
    const stamp = escapeHtml(new Date(entry.timestamp).toLocaleString());
    return entry.event === 'SENT'
      ? `<details><summary>${stamp} · Sent (staff confirmed) · ${escapeHtml(entry.staff)}</summary><pre>${escapeHtml(entry.message)}</pre></details>`
      : `<p>${stamp} · Dates updated · Due: ${escapeHtml(entry.dueDate || 'Not set')} · Promised: ${escapeHtml(entry.promisedDate || 'Not set')} · Snooze: ${escapeHtml(entry.snoozeUntil || 'Not set')}</p>`;
  }).join('') : '<p>No reminder history yet.</p>';
}

function buildPaymentReminderMessage(invoice, paymentLink, dueDate) {
  const money = amount => `Kshs. ${Number(amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const promisedDate = invoice.reminderSchedule?.promisedDate;
  return `*CAVALRY PUBLISHERS - PAYMENT REMINDER*\n\nHello ${invoice.clientName || 'Valued Client'},\n\n*Invoice:* ${invoice.reference}\n*Invoice total:* ${money(invoice.total)}\n*Payments received:* ${money(invoice.amountPaid)}\n*Outstanding balance:* ${money(invoice.balance)}\n*Payment due date:* ${dueDate}${promisedDate ? `\n*Promised payment date:* ${promisedDate}` : ''}\n\n*Click this link to pay:*\n${paymentLink}\n\nOr pay via M-Pesa Buy Goods to Till No. 5675635. If you have already paid, please share the transaction reference for reconciliation. Thank you.`;
}

function updatePaymentReminderMessagePreview() {
  if (!activeReminder?.invoice || !activeReminder.paymentLink) return;
  const dueDateInput = document.getElementById('reminderDueDate');
  if (!dueDateInput.value) dueDateInput.value = currentFinanceDate();
  document.getElementById('reminderMessage').value = buildPaymentReminderMessage(
    activeReminder.invoice,
    activeReminder.paymentLink,
    dueDateInput.value
  );
}

async function openPaymentReminder(reference) {
  if (!isStaff) return;
  closeDocumentPreview();
  const invoice = reminderInvoices.find(entry => entry.reference === reference);
  if (!invoice) return;
  const schedule = invoice.reminderSchedule || {};
  activeReminder = { reference, requestId: '', opened: false, invoice: null, paymentLink: '' };
  const active = activeReminder;
  document.getElementById('reminderTitle').textContent = `Reminder ${reference}`;
  const savedCustomer = customersDirectory.find(customer =>
    String(customer.name || '').trim().toLowerCase() === String(invoice.clientName || '').trim().toLowerCase()
  );
  document.getElementById('reminderPhone').value = invoice.clientPhone || (savedCustomer && savedCustomer.phone) || '';
  document.getElementById('reminderDueDate').value = schedule.dueDate || currentFinanceDate();
  document.getElementById('reminderPromisedDate').value = schedule.promisedDate || '';
  document.getElementById('reminderSnoozeUntil').value = schedule.snoozeUntil || '';
  document.getElementById('reminderMessage').value = '';
  document.getElementById('confirmReminderSentButton').disabled = true;
  document.getElementById('openReminderWhatsAppButton').disabled = true;
  document.getElementById('reminderModalStatus').textContent = 'Checking the latest balance...';
  renderReminderHistory(reference);
  document.getElementById('reminderModal').style.display = 'flex';
  try {
    const paymentLink = await createInvoicePaymentLink(reference);
    if (activeReminder !== active || !isStaff) return;
    const result = await postApi({
      action: 'prepare_reminder',
      invoiceReference: reference,
      paymentLink: paymentLink.url,
      dueDate: document.getElementById('reminderDueDate').value,
      staffPassword
    });
    if (activeReminder !== active || !isStaff) return;
    if (result.status !== 'success') throw new Error(result.message || 'Reminder could not be prepared.');
    active.requestId = result.requestId;
    active.invoice = { ...result.data, reminderSchedule: schedule };
    active.paymentLink = paymentLink.url;
    if (result.dueDate) document.getElementById('reminderDueDate').value = result.dueDate;
    document.getElementById('reminderMessage').value = result.message;
    document.getElementById('reminderModalStatus').textContent = `Current balance: ${formatKshs(result.data.balance)}. WhatsApp has not been opened.`;
    document.getElementById('openReminderWhatsAppButton').disabled = false;
  } catch (error) {
    if (activeReminder === active) {
      document.getElementById('reminderModalStatus').textContent = error.message;
      document.getElementById('openReminderWhatsAppButton').disabled = false;
    }
  }
}

function closePaymentReminder() {
  activeReminder = null;
  document.getElementById('reminderModal').style.display = 'none';
}

async function saveReminderSchedule() {
  if (!isStaff || !activeReminder) return;
  const active = activeReminder;
  const status = document.getElementById('reminderModalStatus');
  status.textContent = 'Saving reminder dates...';
  try {
    const result = await postApi({ action: 'schedule_reminder', invoiceReference: active.reference, staffPassword,
      dueDate: document.getElementById('reminderDueDate').value, promisedDate: document.getElementById('reminderPromisedDate').value,
      snoozeUntil: document.getElementById('reminderSnoozeUntil').value });
    if (result.status !== 'success') throw new Error(result.message || 'Reminder dates could not be saved.');
    await loadPaymentReminders();
    if (activeReminder === active) await openPaymentReminder(active.reference);
  } catch (error) { status.textContent = error.message; }
}

async function openReminderWhatsApp() {
  if (!isStaff || !activeReminder) return;
  let phone = document.getElementById('reminderPhone').value.replace(/\D/g, '');
  if (phone.startsWith('00')) phone = phone.slice(2);
  if (/^0\d{9}$/.test(phone)) phone = '254' + phone.slice(1);
  if (/^[17]\d{8}$/.test(phone)) phone = '254' + phone;
  const status = document.getElementById('reminderModalStatus');
  if (!/^[1-9]\d{9,14}$/.test(phone)) {
    status.textContent = 'Enter a valid WhatsApp number, including country code for non-Kenyan numbers.';
    return;
  }
  const popup = window.open('about:blank', '_blank');
  if (!popup) { status.textContent = 'Allow pop-ups, then try again. Nothing has been logged as sent.'; return; }
  popup.opener = null;
  const active = activeReminder;
  document.getElementById('openReminderWhatsAppButton').disabled = true;
  document.getElementById('confirmReminderSentButton').disabled = true;
  try {
    const result = await postApi({
      action: 'prepare_reminder',
      invoiceReference: active.reference,
      paymentLink: active.paymentLink,
      dueDate: document.getElementById('reminderDueDate').value,
      staffPassword
    });
    if (activeReminder !== active || !isStaff) { popup.close(); return; }
    if (result.status !== 'success') throw new Error(result.message || 'Could not check the current balance.');
    if (result.message !== document.getElementById('reminderMessage').value) {
      popup.close();
      active.invoice = { ...result.data, reminderSchedule: active.invoice.reminderSchedule };
      active.requestId = result.requestId;
      if (result.dueDate) document.getElementById('reminderDueDate').value = result.dueDate;
      document.getElementById('reminderMessage').value = result.message;
      status.textContent = 'The balance or reminder details changed. Review the updated message and open WhatsApp again.';
      document.getElementById('openReminderWhatsAppButton').disabled = false;
      return;
    }
    active.requestId = result.requestId;
    popup.location.href = `https://wa.me/${phone}?text=${encodeURIComponent(result.message)}`;
    active.opened = true;
    document.getElementById('confirmReminderSentButton').disabled = false;
    status.textContent = 'WhatsApp opened. After you send the message, select Confirm sent to record it.';
  } catch (error) {
    popup.close();
    status.textContent = error.message;
    if (activeReminder === active) document.getElementById('openReminderWhatsAppButton').disabled = false;
  }
}

async function confirmReminderSent() {
  if (!isStaff || !activeReminder?.opened) return;
  const active = activeReminder;
  const button = document.getElementById('confirmReminderSentButton');
  const status = document.getElementById('reminderModalStatus');
  button.disabled = true;
  try {
    const result = await postApi({ action: 'confirm_reminder_sent', requestId: active.requestId, staffPassword });
    if (result.status !== 'success') throw new Error(result.message || 'Could not record this reminder.');
    active.opened = false;
    await loadPaymentReminders();
    if (activeReminder === active) {
      renderReminderHistory(active.reference);
      status.textContent = 'Reminder recorded as sent. Invoice and payment records are unchanged.';
    }
  } catch (error) { status.textContent = error.message; button.disabled = false; }
}

document.getElementById('reminderModal').addEventListener('click', event => {
  if (event.target.id === 'reminderModal') closePaymentReminder();
});
document.getElementById('reminderDueDate').addEventListener('input', updatePaymentReminderMessagePreview);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closePaymentReminder();
});

function addJobQuoteLine(originalItem = null) {
  const lines = document.getElementById('jobQuoteLines');
  lines.insertAdjacentHTML('beforeend', `<div class="job-quote-line">
    <label class="job-quote-description"><span class="field-label">Description</span><input type="text" data-job-description placeholder="e.g. Graphic design service" maxlength="140" oninput="updateJobQuoteTotal()"></label>
    <label><span class="field-label">Quantity</span><input type="number" data-job-quantity min="1" step="1" value="1" oninput="updateJobQuoteTotal()"></label>
    <label><span class="field-label">Unit price (Kshs)</span><input type="number" data-job-price min="0.01" step="0.01" placeholder="0.00" oninput="updateJobQuoteTotal()"></label>
    <label class="job-quote-production"><input type="checkbox" data-job-production><span>Requires production</span></label>
    <button class="job-quote-remove" type="button" onclick="removeJobQuoteLine(this)" aria-label="Remove quotation item" title="Remove item">×</button>
  </div>`);
  const lastLine = lines.lastElementChild;
  if (originalItem) {
    lastLine.dataset.itemMetadata = JSON.stringify(originalItem);
    lastLine.querySelector('[data-job-description]').value = originalItem.title || originalItem.name || '';
    lastLine.querySelector('[data-job-quantity]').value = Number(originalItem.quantity || 1);
    lastLine.querySelector('[data-job-price]').value = Number(originalItem.unitPrice || 0);
    lastLine.querySelector('[data-job-production]').checked = isProductionBookItem(originalItem);
  }
}

function removeJobQuoteLine(button) {
  const rows = document.querySelectorAll('.job-quote-line');
  if (rows.length <= 1) {
    rows[0].querySelector('[data-job-description]').value = '';
    rows[0].querySelector('[data-job-quantity]').value = '1';
    rows[0].querySelector('[data-job-price]').value = '';
    rows[0].querySelector('[data-job-production]').checked = false;
    delete rows[0].dataset.itemMetadata;
  } else {
    button.closest('.job-quote-line').remove();
  }
  updateJobQuoteTotal();
}

function getJobQuoteItems() {
  return [...document.querySelectorAll('.job-quote-line')].map(row => {
    let metadata = {};
    try { metadata = JSON.parse(row.dataset.itemMetadata || '{}'); } catch (error) { metadata = {}; }
    const title = row.querySelector('[data-job-description]').value.trim();
    const quantity = Number(row.querySelector('[data-job-quantity]').value);
    const unitPrice = Number(row.querySelector('[data-job-price]').value);
    return {
      ...metadata,
      title,
      quantity,
      unitPrice,
      total: quantity * unitPrice,
      mode: metadata.mode || '',
      size: metadata.size || '',
      requiresProduction: row.querySelector('[data-job-production]').checked
    };
  });
}

function updateJobQuoteTotal() {
  const subtotal = getJobQuoteItems().reduce((sum, item) => sum + (Number.isFinite(item.total) ? item.total : 0), 0);
  const discount = editingDocument ? Math.max(0, Number(document.getElementById('jobQuoteDiscount').value) || 0) : 0;
  const rawTotal = Math.max(0, subtotal - discount);
  const total = editingDocument && editingDocument.type === 'invoice' ? Math.round(rawTotal) : rawTotal;
  document.getElementById('jobQuoteTotal').textContent = formatKshs(total);
}

async function createJobQuotation() {
  if (!isStaff) return;
  const clientName = document.getElementById('jobQuoteClientName').value.trim();
  const clientPhone = document.getElementById('jobQuoteClientPhone').value.trim();
  const items = getJobQuoteItems();
  const status = document.getElementById('jobQuoteStatus');
  const wasEditing = Boolean(editingDocument);
  if (!clientName) {
    status.textContent = 'Enter the client name.';
    return;
  }
  if (!items.length || items.some(item => !item.title || !Number.isInteger(item.quantity) || item.quantity < 1 || !Number.isFinite(item.unitPrice) || item.unitPrice <= 0)) {
    status.textContent = 'Each item needs a description, positive whole-number quantity, and unit price greater than zero.';
    return;
  }
  const subtotal = items.reduce((sum, item) => sum + item.total, 0);
  const discount = wasEditing ? Math.max(0, Number(document.getElementById('jobQuoteDiscount').value) || 0) : 0;
  if (discount > subtotal) {
    status.textContent = 'Discount cannot exceed the item subtotal.';
    return;
  }
  const total = subtotal - discount;
  const button = document.getElementById('createJobQuoteButton');
  button.disabled = true;
  status.textContent = wasEditing ? 'Saving document changes...' : 'Creating quotation...';
  try {
    const payload = {
      clientName,
      clientPhone,
      items,
      itemsSummary: items.map(item => `${item.quantity}x ${item.title}`).join('; '),
      subtotal,
      discount,
      total,
      taxBreakdown: wasEditing ? editingDocument.taxBreakdown : 'OTHER_JOB'
    };
    const result = await postApi(wasEditing
      ? { ...payload, action: 'update_document', documentType: editingDocument.type, reference: editingDocument.reference, staffPassword }
      : { ...payload, action: 'log_quote' });
    if (result.status !== 'success') throw new Error(result.message || (wasEditing ? 'Document could not be updated.' : 'Quotation could not be created.'));
    if (wasEditing) {
      currentDocument = result.data;
      status.textContent = `${editingDocument.type === 'invoice' ? 'Invoice' : 'Quotation'} ${editingDocument.reference} updated.`;
    } else {
      currentDocument = { type: 'quotation', timestamp: new Date().toISOString(), reference: result.reference, clientName, clientPhone, items, subtotal, discount, total, taxBreakdown: 'OTHER_JOB', status: 'ACTIVE' };
      status.textContent = `Quotation ${result.reference} created. Convert it to an invoice from its preview when ready.`;
    }
    if (currentDocument.type === 'quotation') currentQuotationReference = currentDocument.reference;
    editingDocument = null;
    document.getElementById('jobQuoteHeading').textContent = 'Create a quotation';
    document.getElementById('jobQuoteDiscountRow').hidden = true;
    document.getElementById('cancelJobQuoteEditButton').hidden = true;
    button.textContent = 'Create quotation';
    await loadDocumentsTracker();
    openDocumentPreview();
  } catch (error) {
    console.error(wasEditing ? 'Document edit failed:' : 'Other-job quotation failed:', error);
    status.textContent = error.message || (wasEditing ? 'Document could not be updated. Please try again.' : 'Quotation could not be created. Please try again.');
  } finally {
    button.disabled = false;
  }
}

function editDocumentFromList(type, reference) {
  if (!isStaff || !['quotation', 'invoice'].includes(type)) return;
  const doc = allDocuments.find(entry => entry.type === type && entry.reference === reference);
  if (!doc) return;
  if ((type === 'quotation' && doc.status !== 'ACTIVE') || (type === 'invoice' && (!['PENDING', 'PARTIALLY_PAID'].includes(doc.status) || Number(doc.balance ?? doc.total) <= 0))) {
    alert('Only unconverted quotations and unpaid invoices can be edited.');
    return;
  }
  let items = Array.isArray(doc.items) ? doc.items.filter(item => item.isRoundingAdjustment !== true) : [];
  if (!items.length) {
    const summary = String(doc.itemsSummary || '').trim();
    const amount = Number(doc.subtotal || doc.total || 0);
    items = [{ title: summary || 'Quoted items', quantity: 1, unitPrice: amount, total: amount, mode: '', size: '', requiresProduction: false }];
  }
  editingDocument = { ...doc, type, reference, items };
  document.getElementById('jobQuoteHeading').textContent = `Edit ${type} ${reference}`;
  document.getElementById('jobQuoteClientName').value = doc.clientName || '';
  document.getElementById('jobQuoteClientPhone').value = doc.clientPhone || '';
  document.getElementById('jobQuoteDiscount').value = Number(doc.discount || 0);
  document.getElementById('jobQuoteDiscountRow').hidden = false;
  document.getElementById('jobQuoteStatus').textContent = `Editing ${type} ${reference}. Saving keeps its existing reference.`;
  document.getElementById('createJobQuoteButton').textContent = `Save ${type}`;
  document.getElementById('cancelJobQuoteEditButton').hidden = false;
  const lines = document.getElementById('jobQuoteLines');
  lines.innerHTML = '';
  items.forEach(item => addJobQuoteLine(item));
  updateJobQuoteTotal();
  switchAppTab('jobquote');
}

function cancelJobQuoteEdit() {
  editingDocument = null;
  document.getElementById('jobQuoteHeading').textContent = 'Create a quotation';
  document.getElementById('jobQuoteClientName').value = '';
  document.getElementById('jobQuoteClientPhone').value = '';
  document.getElementById('jobQuoteDiscount').value = '0';
  document.getElementById('jobQuoteDiscountRow').hidden = true;
  document.getElementById('jobQuoteStatus').textContent = '';
  document.getElementById('jobQuoteLines').innerHTML = '';
  addJobQuoteLine();
  const button = document.getElementById('createJobQuoteButton');
  button.textContent = 'Create quotation';
  document.getElementById('cancelJobQuoteEditButton').hidden = true;
  updateJobQuoteTotal();
}

async function deleteQuotationFromList(reference) {
  if (!isStaff || !confirm(`Delete unconverted quotation ${reference}? This cannot be undone.`)) return;
  try {
    const result = await postApi({ action: 'delete_quotation', reference, staffPassword });
    if (result.status !== 'success') throw new Error(result.message || 'Quotation could not be deleted.');
    if (currentDocument && currentDocument.type === 'quotation' && currentDocument.reference === reference) {
      currentDocument = null;
      currentQuotationReference = '';
      closeDocumentPreview();
    }
    await loadDocumentsTracker();
  } catch (error) {
    console.error('Quotation deletion failed:', error);
    alert(error.message || 'Quotation could not be deleted. Please refresh and try again.');
  }
}

async function convertCurrentQuotationToInvoice() {
  if (!isStaff || !currentDocument || currentDocument.type !== 'quotation') return;
  await convertQuoteToInvoiceFromList(currentDocument.reference);
}

function switchMassCalculator(calculatorName) {
  const panels = {
    booklet: document.getElementById('bookletCalculatorPanel'),
    poster: document.getElementById('posterCalculatorPanel'),
    'business-card': document.getElementById('businessCardCalculatorPanel')
  };
  const buttons = {
    booklet: document.getElementById('bookletCalculatorTab'),
    poster: document.getElementById('posterCalculatorTab'),
    'business-card': document.getElementById('businessCardCalculatorTab')
  };
  Object.entries(panels).forEach(([name, panel]) => {
    const isActive = name === calculatorName;
    panel.hidden = !isActive;
    panel.classList.toggle('is-active', isActive);
    buttons[name].classList.toggle('is-active', isActive);
    buttons[name].setAttribute('aria-selected', String(isActive));
  });
  calculateClientMassQuote(calculatorName);
}

function clientPaperCost(paperType) {
  return OFFSET_PAPER_COSTS[paperType] || 0;
}

function showSimpleQuoteResult(id, total, unitCost, note) {
  document.getElementById(id).innerHTML = `<div><span>Total cost</span><strong>Kshs. ${offsetMoney(total)}</strong></div><div><span>Unit price</span><strong>Kshs. ${offsetMoney(unitCost)}</strong></div>${note ? `<small>${note}</small>` : ''}`;
}

function calculateClientMassQuote(type) {
  if (type === 'booklet') {
    const pagesInput = document.getElementById('bookletPages');
    const pages = Math.max(1, Number(pagesInput.value || 0));
    const quantity = Math.max(0, Number(document.getElementById('bookletQuantity').value || 0));
    const roundedPages = Math.ceil(pages / 4) * 4;
    const paperSize = document.getElementById('bookletPaperSize').value;
    const colors = Number(document.getElementById('bookletColors').value);
    const paperType = document.getElementById('bookletPaperType').value;
    if (quantity < 100) {
      document.getElementById('bookletResult').innerHTML = '<small>Booklet mass production starts at a minimum of 100 copies.</small>';
      return;
    }
    if (!paperSize || !colors || !paperType) {
      document.getElementById('bookletResult').innerHTML = '<small>Complete the booklet specifications to calculate a quote.</small>';
      return;
    }
    const printJob = calculateMassOffsetJob({ pages: roundedPages, quantity, paperSize, colors, sides: 'Double sided', machine: 'SM', paperCost: clientPaperCost(paperType) });
    const lamination = document.getElementById('bookletLamination').checked ? 5 * quantity : 0;
    const binding = 4 * quantity;
    const collection = Math.ceil(roundedPages / 8) * 5 * quantity;
    const productionCost = printJob.total + lamination + binding + collection;
    const total = productionCost * (1 + CLIENT_PROFIT_MARKUP);
    showSimpleQuoteResult('bookletResult', total, total / quantity, `Billed pages: ${roundedPages}. Double-sided SM printing with binding and collection included.`);
    return;
  }

  if (type === 'poster') {
    const pagesInput = document.getElementById('posterPages');
    const pages = Math.min(2, Math.max(1, Number(pagesInput.value || 1)));
    pagesInput.value = pages;
    const quantity = Math.max(0, Number(document.getElementById('posterQuantity').value || 0));
    const paperSize = document.getElementById('posterPaperSize').value;
    const sides = document.getElementById('posterSides').value;
    const colors = Number(document.getElementById('posterColors').value);
    const paperType = document.getElementById('posterPaperType').value;
    if (!paperSize || !sides || !colors || !paperType) {
      document.getElementById('posterResult').innerHTML = '<small>Complete the poster or flyer specifications to calculate a quote.</small>';
      return;
    }
    const printJob = calculateMassOffsetJob({ pages, quantity, paperSize, colors, sides, machine: 'SM', paperCost: clientPaperCost(paperType) });
    const lamination = document.getElementById('posterLamination').checked ? 5 * quantity : 0;
    const productionCost = printJob.total + 1000 + lamination;
    const total = productionCost * (1 + CLIENT_PROFIT_MARKUP);
    showSimpleQuoteResult('posterResult', total, quantity ? total / quantity : 0, 'Includes the overall production cost and finishing where selected.');
    return;
  }

  const quantity = Math.max(0, Number(document.getElementById('businessCardQuantity').value || 0));
  const paperSize = document.getElementById('businessCardPaperSize').value;
  const sides = document.getElementById('businessCardSides').value;
  const colors = Number(document.getElementById('businessCardColors').value);
  const paperType = document.getElementById('businessCardPaperType').value;
  if (!paperSize || !sides || !colors || !paperType) {
    document.getElementById('businessCardResult').innerHTML = '<small>Complete the business card specifications to calculate a quote.</small>';
    return;
  }
  const printJob = calculateMassOffsetJob({ pages: 1, quantity, paperSize, colors, sides, machine: 'SM', paperCost: clientPaperCost(paperType) });
  const lamination = document.getElementById('businessCardLamination').checked ? 5 * quantity : 0;
  const productionCost = printJob.total + 1000 + lamination;
  const total = productionCost * (1 + CLIENT_PROFIT_MARKUP);
  showSimpleQuoteResult('businessCardResult', total, quantity ? total / quantity : 0, 'Includes the overall production cost and finishing where selected.');
}

function toggleOffsetPaperCost() {
  const paperType = document.getElementById('offsetPaperType').value;
  const paperCost = document.getElementById('offsetPaperCost');
  const isCustom = paperType === 'Others';
  paperCost.disabled = !isCustom;
  if (!isCustom) paperCost.value = '';
}

function offsetNumber(id) {
  return Number(document.getElementById(id).value || 0);
}

function offsetMoney(value) {
  return Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function offsetInputState() {
  return {
    pages: offsetNumber('offsetPages'),
    quantity: offsetNumber('offsetQuantity'),
    paperSize: document.getElementById('offsetPaperSize').value,
    colors: offsetNumber('offsetColors'),
    sides: document.getElementById('offsetSides').value,
    machine: document.getElementById('offsetMachine').value,
    paperType: document.getElementById('offsetPaperType').value,
    paperCost: offsetNumber('offsetPaperCost'),
    cutting: offsetNumber('offsetCutting'),
    packaging: offsetNumber('offsetPackaging'),
    otherOverall: offsetNumber('offsetOtherOverall'),
    collection: offsetNumber('offsetCollection'),
    binding: offsetNumber('offsetBinding'),
    lamination: offsetNumber('offsetLamination'),
    cover: offsetNumber('offsetCover'),
    otherUnit: offsetNumber('offsetOtherUnit')
  };
}

function applyOffsetInputState(state) {
  const fields = {
    offsetPages: state.pages,
    offsetQuantity: state.quantity,
    offsetPaperSize: state.paperSize,
    offsetColors: state.colors,
    offsetSides: state.sides,
    offsetMachine: state.machine,
    offsetPaperType: state.paperType,
    offsetPaperCost: state.paperCost || '',
    offsetCutting: state.cutting || '',
    offsetPackaging: state.packaging || '',
    offsetOtherOverall: state.otherOverall || '',
    offsetCollection: state.collection || '',
    offsetBinding: state.binding || '',
    offsetLamination: state.lamination || '',
    offsetCover: state.cover || '',
    offsetOtherUnit: state.otherUnit || ''
  };
  Object.entries(fields).forEach(([id, value]) => { document.getElementById(id).value = value; });
  toggleOffsetPaperCost();
}

function calculateOffsetQuote() {
  const input = offsetInputState();
  if (input.pages <= 0 || input.quantity <= 0 || input.colors <= 0) {
    alert('Pages, quantity, and colours must be positive whole numbers.');
    return;
  }

  const rimCost = input.paperType === 'Others' ? input.paperCost : OFFSET_PAPER_COSTS[input.paperType];
  if (!Number.isFinite(rimCost) || rimCost < 0) {
    alert("Enter a valid rim cost when paper type is 'Others'.");
    return;
  }

  const printedSides = OFFSET_SIDES[input.sides];
  const paperDivisor = OFFSET_PAPER_DIVISORS[input.paperSize];
  const machineRunCost = OFFSET_MACHINE_COSTS[input.machine];
  const a3Sheets = input.quantity / paperDivisor;
  const a3EquivalentPages = input.pages / paperDivisor;
  const plates = Math.ceil(a3EquivalentPages) * input.colors;
  const plateCost = plates * OFFSET_PLATE_COST;
  const runCalculation = Math.ceil(a3Sheets / 1000) * input.colors * Math.ceil(a3EquivalentPages);
  const runs = input.pages === 1 ? runCalculation * printedSides : runCalculation;
  const runCost = runs * machineRunCost;
  const rimsNeeded = input.pages > 1
    ? ((a3Sheets / 500) / printedSides) * input.pages
    : a3Sheets / 500;
  const rimsCharged = Math.max(1, rimsNeeded);
  const materialCost = rimsCharged * rimCost;
  const coreTotal = plateCost + runCost + materialCost;
  const overallFixed = input.cutting + input.packaging + input.otherOverall;
  const variableFinishingPerCopy = input.collection + input.binding + input.lamination + input.cover + input.otherUnit;
  const variableFinishingTotal = variableFinishingPerCopy * input.quantity;
  const finishingCost = overallFixed + variableFinishingTotal;
  const preProfitCost = coreTotal + finishingCost;
  const totalProfit = preProfitCost * ADMIN_PROFIT_MARKUP;
  const totalCost = preProfitCost + totalProfit;
  const unitCost = totalCost / input.quantity;
  const result = { ...input, rimCost, plates, plateCost, runs, runCost, rimsCharged, materialCost, coreTotal, overallFixed, variableFinishingPerCopy, variableFinishingTotal, preProfitCost, totalProfit, totalCost, unitCost };

  const message = [
    '--- INPUTS ---',
    `Pages: ${input.pages}\t\t Quantity: ${input.quantity}`,
    `Paper Type: ${input.paperType} (Kshs. ${offsetMoney(rimCost)}/Rim)`,
    `Size/Colors: ${input.paperSize} / ${input.colors} Colors`,
    '',
    '--- CORE PRODUCTION BREAKDOWN ---',
    `Plates Count: ${plates}\t\t Plate Cost (@${offsetMoney(OFFSET_PLATE_COST)}/Plate): Kshs. ${offsetMoney(plateCost)}`,
    `Machine Runs: ${runs.toFixed(2)}\t\t Runs Cost (@${offsetMoney(machineRunCost)}/Run): Kshs. ${offsetMoney(runCost)}`,
    `Rims Charged: ${rimsCharged.toFixed(2)}\t\t Material Cost: Kshs. ${offsetMoney(materialCost)}`,
    `-> CORE TOTAL: Kshs. ${offsetMoney(coreTotal)}`,
    '',
    '--- FINISHING & PROFIT BREAKDOWN ---',
    `Total Overall Fixed Costs: Kshs. ${offsetMoney(overallFixed)}`,
    `Variable Fin. Cost Per Copy (Excl. Profit): Kshs. ${offsetMoney(variableFinishingPerCopy)}`,
    `Total Variable Fin. Cost: Kshs. ${offsetMoney(variableFinishingTotal)}`,
    `Profit Margin (20% of pre-profit cost): Kshs. ${offsetMoney(totalProfit)}`,
    '',
    '--- FINAL QUOTE ---',
    `TOTAL FINAL COST (Incl. Profit): Kshs. ${offsetMoney(totalCost)}`,
    `UNIT COST (Selling Price per Copy): Kshs. ${offsetMoney(unitCost)}`
  ].join('\n');

  document.getElementById('offsetResult').textContent = message;
  offsetHistory.unshift({ input, message, totalCost, quantity: input.quantity });
  offsetHistory = offsetHistory.slice(0, 5);
  updateOffsetHistory();
}

function updateOffsetHistory() {
  const select = document.getElementById('offsetHistory');
  const loadButton = document.getElementById('offsetLoadHistory');
  select.innerHTML = '';
  offsetHistory.forEach((record, index) => {
    const option = document.createElement('option');
    option.value = index;
    option.textContent = `Quote #${index + 1} | Qty: ${record.quantity} | Total: Kshs. ${offsetMoney(record.totalCost)}`;
    select.appendChild(option);
  });
  select.disabled = offsetHistory.length === 0;
  loadButton.disabled = offsetHistory.length === 0;
}

function loadOffsetHistory() {
  const index = Number(document.getElementById('offsetHistory').value);
  const record = offsetHistory[index];
  if (!record) return;
  applyOffsetInputState(record.input);
  document.getElementById('offsetResult').textContent = record.message;
}

function resetOffsetCalculator() {
  applyOffsetInputState({ pages: '', quantity: '', paperSize: '', colors: '', sides: '', machine: '', paperType: '', paperCost: '', cutting: '', packaging: '', otherOverall: '', collection: '', binding: '', lamination: '', cover: '', otherUnit: '' });
  document.getElementById('offsetResult').textContent = 'Enter your specifications and calculate an offset quote.';
  offsetHistory = [];
  updateOffsetHistory();
}

// Staff-only: saves the permanent catalogue price in the shared books sheet.
async function editSpecialPrice(bookId) {
  if (!isStaff) return;
  const book = catalog.find(b => b.id === bookId);
  if (!book) return;
  const promptValue = book.hasSpecialPrice ? Number(book.unitCost).toFixed(2) : '';
  const input = prompt(`Set a permanent special price (Kshs) for "${book.title}".\nLeave blank and press OK to clear the special price and use the standard catalogue price (Kshs. ${Number(book.calculatedUnitCost ?? book.unitCost).toFixed(2)}).`, promptValue);
  if (input === null) return;
  const trimmed = input.trim();
  const specialPrice = trimmed === '' ? null : parseFloat(trimmed);
  if (specialPrice !== null && (!Number.isFinite(specialPrice) || specialPrice < 0)) {
    alert('Please enter a valid, non-negative price.');
    return;
  }
  try {
    const result = await postApi({ action: 'set_special_price', bookId, specialPrice, staffPassword });
    if (result.status !== 'success') throw new Error(result.message || 'The special price could not be saved.');
    await loadCatalog();
  } catch (error) {
    console.error('Special price update failed:', error);
    alert('The special price could not be saved. Please try again.');
  }
}

function getUnitPrice(item) {
  if (getProductionMode(item) === 'mass') {
    item.massCalculation = calculateMassProduction(item);
    item.massUnitCost = item.massCalculation.unitCost;
    return item.massUnitCost;
  }
  return Number(item.activeUnitCost);
}

function getProductionMode(item) {
  if (item.productionMode === 'mass') return 'mass';
  if (item.productionMode === 'sample') return 'sample';
  return item.quantity >= MASS_PRODUCTION_THRESHOLD ? 'mass' : 'sample';
}

function getSizeLabel(sizeCode) {
  return SIZE_LABELS[String(sizeCode)] || 'A5 Size';
}

function getBookSizeName(sizeCode) {
  return getSizeLabel(sizeCode).replace(/\s+Size$/i, '').trim();
}

function calculateMassOffsetJob({ pages, quantity, paperSize, colors, sides, machine, paperCost }) {
  if (pages <= 0) return { total: 0, plates: 0, runs: 0, material: 0 };
  const paperDivisor = OFFSET_PAPER_DIVISORS[paperSize];
  const printedSides = OFFSET_SIDES[sides];
  const machineRunCost = OFFSET_MACHINE_COSTS[machine];
  const a3Sheets = quantity / paperDivisor;
  const a3EquivalentPages = pages / paperDivisor;
  const plates = Math.ceil(a3EquivalentPages) * colors;
  const plateCost = plates * OFFSET_PLATE_COST;
  const runBase = Math.ceil(a3Sheets / 1000) * colors * Math.ceil(a3EquivalentPages);
  const runs = pages === 1 ? runBase * printedSides : runBase;
  const runCost = runs * machineRunCost;
  const rimsNeeded = pages > 1
    ? ((a3Sheets / 500) / printedSides) * pages
    : a3Sheets / 500;
  const rimsCharged = Math.max(1, rimsNeeded);
  const material = rimsCharged * paperCost;
  return { total: plateCost + runCost + material, plates, runs, material };
}

function calculateMassProduction(item) {
  const bookSize = getBookSizeName(item.selectedSizeCode);
  const coverPaperSize = { A6: 'A5', A5: 'A4', A4: 'A3' }[bookSize];
  const quantity = item.quantity;
  const overallCost = Math.ceil(quantity / 1000) * MASS_GENERAL_OVERALL_PER_1000;
  const coverJob = calculateMassOffsetJob({
    pages: 1,
    quantity,
    paperSize: coverPaperSize,
    colors: 4,
    sides: 'Single sided',
    machine: 'SM',
    paperCost: MASS_ART_CARD_COST
  });
  const blackPages = Math.max(0, Number(item.pages) - Number(item.colorPages || 0));
  const colourPages = Math.max(0, Number(item.colorPages || 0));
  const blackJob = calculateMassOffsetJob({
    pages: blackPages,
    quantity,
    paperSize: bookSize,
    colors: 1,
    sides: 'Double sided',
    machine: 'SM',
    paperCost: MASS_BOND_80_COST
  });
  const colourJob = calculateMassOffsetJob({
    pages: colourPages,
    quantity,
    paperSize: bookSize,
    colors: 4,
    sides: 'Double sided',
    machine: 'SM',
    paperCost: MASS_BOND_80_COST
  });
  const coverGeneral = MASS_COVER_GENERAL_PER_COPY[bookSize] || 0;
  const coverPreProfitTotal = coverJob.total + (coverGeneral * quantity) + overallCost;
  const insertsPreProfitTotal = blackJob.total + colourJob.total + overallCost;
  const preProfitTotal = coverPreProfitTotal + insertsPreProfitTotal;
  const total = preProfitTotal * (1 + CLIENT_PROFIT_MARKUP);
  return {
    total,
    unitCost: total / quantity,
    coverUnitCost: coverPreProfitTotal / quantity,
    insertsUnitCost: insertsPreProfitTotal / quantity,
    coverPaperSize,
    bookSize,
    blackPages,
    colourPages,
    overallCost
  };
}

function setProductionMode(bookId, mode) {
  const item = cart.find(entry => entry.id === bookId);
  if (!item) return;
  item.productionMode = mode;
  renderCart();
}

function computeOrderTotals(subtotal, discount) {
  const discounted = Math.max(0, subtotal - discount);
  const minimumApplied = cart.length > 0 && discounted < MINIMUM_ORDER_AMOUNT;
  const total = minimumApplied ? MINIMUM_ORDER_AMOUNT : discounted;
  return { subtotal, discount, total, minimumApplied };
}

function showCatalogProgress(progress, status) {
  const grid = document.getElementById('catalogGrid');
  let progressBar = grid.querySelector('.catalog-progress');
  if (!progressBar) {
    grid.innerHTML = '<div class="loading"><div class="catalog-progress"><div class="progress-heading"><span>Loading catalogue</span><span class="progress-percent">0%</span></div><div class="progress-track" role="progressbar" aria-label="Loading catalogue" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div class="progress-fill"></div></div><div class="progress-status"></div></div></div>';
    progressBar = grid.querySelector('.catalog-progress');
  }
  const safeProgress = Math.max(0, Math.min(100, Math.round(progress)));
  progressBar.dataset.progress = safeProgress;
  progressBar.querySelector('.progress-percent').textContent = `${safeProgress}%`;
  progressBar.querySelector('.progress-fill').style.width = `${safeProgress}%`;
  progressBar.querySelector('.progress-track').setAttribute('aria-valuenow', safeProgress);
  progressBar.querySelector('.progress-status').textContent = status;
  document.getElementById('catalogCount').textContent = `${safeProgress}% loading`;
  if (safeProgress >= 100) {
    clearInterval(catalogProgressTimer);
    catalogProgressTimer = null;
  }
}

function showCatalogError(message) {
  clearInterval(catalogProgressTimer);
  document.getElementById('catalogGrid').innerHTML = `<div class="loading">${message}</div>`;
  document.getElementById('catalogCount').textContent = 'Unavailable';
}

function displayBooks(books) {
  const grid = document.getElementById('catalogGrid');
  books = sortCatalogue(books);
  grid.classList.toggle('list-view', catalogueView === 'list');
  document.getElementById('catalogCount').textContent = `${books.length} title${books.length === 1 ? '' : 's'}`;
  if (!books.length) { grid.innerHTML = '<div class="loading">No books match your search.</div>'; return; }
  
  grid.innerHTML = books.map(book => {
    const sizeName = (SIZE_LABELS[String(book.sizeCode)] || book.sizeLabel || 'Standard Size').replace(/\s+size$/i, '');
    return `
    <article class="book-card" tabindex="0" role="button" onclick="openBookDetails(${book.id})" onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openBookDetails(${book.id}); }">
      <div>
        ${book.coverUrl 
          ? `<img src="${formatDriveUrl(book.coverUrl)}" class="cover-thumb" alt="${escapeHtml(book.title)} cover" onerror="this.replaceWith(createPlaceholder(this.alt.replace(/ cover$/, '')))">` 
          : createPlaceholderMarkup(book.title)}
        <div class="book-title">${escapeHtml(book.title)}</div>
        <div class="book-author">${escapeHtml(book.author)}</div>
        <div class="book-meta"><span>Pages: ${Number(book.pages) || 0}</span><span>Book Size: ${escapeHtml(sizeName)}</span></div>
      </div>
      <div class="book-footer">
        <div class="price-row">
          <div class="book-price">Kshs. ${Number(book.unitCost).toFixed(2)}</div>
          ${book.hasSpecialPrice ? '<span class="custom-price-tag">Special price</span>' : ''}
        </div>
        ${isStaff ? `<button type="button" class="link-btn catalogue-delete-btn" onclick="event.stopPropagation(); deleteCatalogueBook(${book.id})">Remove from catalogue</button>` : ''}
        <button class="add-btn" onclick="event.stopPropagation(); addToCart(${book.id})">Add to quote</button>
      </div>
    </article>
  `;
  }).join('');
}

function setCatalogueView(view) {
  catalogueView = view;
  document.getElementById('gridViewButton').classList.toggle('is-active', view === 'grid');
  document.getElementById('listViewButton').classList.toggle('is-active', view === 'list');
  const query = document.getElementById('searchInput').value.toLowerCase().trim();
  displayBooks(query ? catalog.filter(book => `${book.title} ${book.author}`.toLowerCase().includes(query)) : catalog);
}

function openBookDetails(bookId) {
  const book = catalog.find(entry => entry.id === bookId);
  if (!book) return;
  activeBookCoverEdit = null;
  document.getElementById('bookCoverEditor').hidden = true;
  document.querySelector('#bookDetailModal .detail-list').classList.remove('is-editing-cover');
  document.getElementById('bookCoverPdfUpload').value = '';
  document.getElementById('bookCoverPage').disabled = true;
  document.getElementById('bookCoverPreview').hidden = true;
  document.getElementById('saveBookCoverButton').disabled = true;
  document.getElementById('bookDetailTitle').textContent = book.title;
  document.getElementById('bookDetailAuthor').textContent = book.author || 'Cavalry Publishers';
  document.getElementById('bookDetailPages').textContent = `${book.pages} pages`;
  document.getElementById('bookDetailColor').textContent = `${book.colorPages} colour pages`;
  document.getElementById('bookDetailSize').textContent = SIZE_LABELS[String(book.sizeCode)] || book.sizeLabel || 'Standard';
  document.getElementById('bookDetailPrice').innerHTML = `Kshs. ${Number(book.unitCost).toLocaleString('en-US', { minimumFractionDigits: 2 })}${book.hasSpecialPrice ? ' <span class="custom-price-tag">Special price</span>' : ''}`;
  const editPriceButton = document.getElementById('bookDetailEditPrice');
  editPriceButton.style.display = isStaff ? 'inline' : 'none';
  editPriceButton.onclick = () => editSpecialPrice(book.id);
  const editCoverButton = document.getElementById('bookDetailEditCoverButton');
  editCoverButton.hidden = !isStaff;
  editCoverButton.textContent = book.coverUrl ? 'Change cover thumbnail' : 'Add cover thumbnail';
  const deleteBookButton = document.getElementById('bookDetailDelete');
  deleteBookButton.hidden = !isStaff;
  deleteBookButton.onclick = () => deleteCatalogueBook(book.id);
  const cover = document.getElementById('bookDetailCover');
  cover.innerHTML = book.coverUrl
    ? `<button class="book-cover-preview" type="button" onclick="openBookCoverZoom()" aria-label="Enlarge ${escapeHtml(book.title)} cover" title="Click to enlarge cover"><img class="book-detail-cover" src="${formatDriveUrl(book.coverUrl)}" alt="${escapeHtml(book.title)} cover" onerror="this.closest('button').replaceWith(createPlaceholder(this.alt.replace(/ cover$/, '')))" /></button>`
    : createPlaceholderMarkup(book.title);
  document.getElementById('bookDetailAdd').onclick = () => { addToCart(book.id); closeBookDetails(); };
  document.getElementById('bookDetailModal').style.display = 'flex';
}

function openBookCoverZoom() {
  const cover = document.querySelector('#bookDetailCover .book-cover-preview img');
  if (!cover || !cover.src) return;
  const modal = document.getElementById('bookCoverZoomModal');
  const image = document.getElementById('bookCoverZoomImage');
  image.src = cover.src;
  image.alt = cover.alt;
  modal.hidden = false;
  modal.querySelector('.book-cover-zoom-close').focus();
}

function closeBookCoverZoom() {
  const modal = document.getElementById('bookCoverZoomModal');
  modal.hidden = true;
  document.getElementById('bookCoverZoomImage').removeAttribute('src');
}

function openBookCoverEditor() {
  if (!isStaff) return;
  const book = catalog.find(entry => entry.id === Number(activeBookCoverEdit?.bookId))
    || catalog.find(entry => entry.title === document.getElementById('bookDetailTitle').textContent);
  if (!book) return;
  activeBookCoverEdit = { bookId: book.id, pdf: null, dataUrl: '', renderVersion: 0 };
  document.getElementById('bookCoverPdfUpload').value = '';
  document.getElementById('bookCoverPage').value = '1';
  document.getElementById('bookCoverPage').disabled = true;
  document.getElementById('bookCoverPreview').hidden = true;
  document.getElementById('bookCoverStatus').textContent = 'Upload the book PDF, then choose which page to use as its thumbnail.';
  document.getElementById('saveBookCoverButton').disabled = true;
  document.getElementById('bookCoverEditor').hidden = false;
  document.querySelector('#bookDetailModal .detail-list').classList.add('is-editing-cover');
}

async function handleBookCoverPdfUpload(input) {
  if (!isStaff || !activeBookCoverEdit) return;
  const file = input.files[0];
  if (!file) return;
  const edit = activeBookCoverEdit;
  edit.renderVersion += 1;
  edit.pdf = null;
  edit.dataUrl = '';
  document.getElementById('bookCoverPreview').hidden = true;
  document.getElementById('saveBookCoverButton').disabled = true;
  document.getElementById('bookCoverPage').disabled = true;
  const status = document.getElementById('bookCoverStatus');
  status.textContent = 'Reading PDF...';
  try {
    if (!window.pdfjsLib) throw new Error('PDF reader library is unavailable.');
    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
    const pdf = await loadingTask.promise;
    if (activeBookCoverEdit !== edit) return;
    edit.pdf = pdf;
    const pageInput = document.getElementById('bookCoverPage');
    pageInput.min = '1';
    pageInput.max = String(pdf.numPages);
    pageInput.value = '1';
    pageInput.disabled = false;
    await renderBookCoverPage();
  } catch (error) {
    if (activeBookCoverEdit === edit) status.textContent = error.message || 'The PDF could not be read.';
  }
}

async function renderBookCoverPage() {
  const edit = activeBookCoverEdit;
  if (!isStaff || !edit?.pdf) return;
  const pageInput = document.getElementById('bookCoverPage');
  const pageNumber = Number(pageInput.value);
  const status = document.getElementById('bookCoverStatus');
  const preview = document.getElementById('bookCoverPreview');
  const renderVersion = ++edit.renderVersion;
  edit.dataUrl = '';
  preview.hidden = true;
  document.getElementById('saveBookCoverButton').disabled = true;
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > edit.pdf.numPages) {
    status.textContent = `Choose a page from 1 to ${edit.pdf.numPages}.`;
    return;
  }
  status.textContent = `Preparing thumbnail from page ${pageNumber}...`;
  try {
    const dataUrl = await renderPdfPageThumbnail(edit.pdf, pageNumber);
    if (activeBookCoverEdit !== edit || renderVersion !== edit.renderVersion) return;
    edit.dataUrl = dataUrl;
    preview.src = dataUrl;
    preview.hidden = false;
    document.getElementById('saveBookCoverButton').disabled = false;
    status.textContent = `Page ${pageNumber} preview. Save to replace this book's catalogue thumbnail.`;
  } catch (error) {
    if (activeBookCoverEdit === edit && renderVersion === edit.renderVersion) {
      status.textContent = error.message || 'The selected PDF page could not be rendered.';
    }
  }
}

async function saveBookCover() {
  const edit = activeBookCoverEdit;
  if (!isStaff || !edit?.dataUrl) return;
  const book = catalog.find(entry => entry.id === edit.bookId);
  if (!book) {
    document.getElementById('bookCoverStatus').textContent = 'This book is no longer in the catalogue. Refresh and try again.';
    return;
  }
  const button = document.getElementById('saveBookCoverButton');
  const status = document.getElementById('bookCoverStatus');
  button.disabled = true;
  status.textContent = 'Saving thumbnail...';
  try {
    const result = await postApi({
      action: 'update_book_cover',
      bookId: book.id,
      coverDataUrl: edit.dataUrl,
      staffPassword
    });
    if (result.status !== 'success' || !result.coverUrl) {
      throw new Error(result.message || 'The thumbnail could not be saved.');
    }
    const updatedBook = { ...book, coverUrl: result.coverUrl };
    const index = catalog.findIndex(entry => entry.id === book.id);
    if (index >= 0) catalog[index] = updatedBook;
    rawCatalog = catalog;
    displayBooks(catalog);
    openBookDetails(updatedBook.id);
    document.getElementById('bookCoverStatus').textContent = 'Thumbnail saved to the catalogue.';
  } catch (error) {
    status.textContent = error.message || 'The thumbnail could not be saved.';
    button.disabled = false;
  }
}

async function deleteCatalogueBook(bookId) {
  if (!isStaff) return;
  const book = catalog.find(entry => Number(entry.id) === Number(bookId));
  if (!book) {
    alert('This catalogue entry is no longer available. Refresh the catalogue and try again.');
    return;
  }
  if (!confirm(`Permanently remove "${book.title}" from the catalogue? Existing invoices and orders will keep their saved item details.`)) return;
  try {
    const result = await postApi({
      action: 'manage_admin_record',
      recordType: 'book',
      operation: 'delete',
      bookId: book.id,
      title: book.title,
      staffPassword
    });
    if (result.status !== 'success') throw new Error(result.message || 'The catalogue book could not be removed.');
    closeBookDetails();
    await loadCatalog();
    if (catalog.some(entry => String(entry.title || '').toLowerCase() === String(book.title).toLowerCase())) {
      throw new Error('The book was deleted, but the updated catalogue could not be confirmed. Refresh the catalogue before continuing.');
    }
    alert(`"${book.title}" was removed from the catalogue.`);
  } catch (error) {
    console.error('Catalogue book deletion failed:', error);
    alert(error.message || 'The catalogue book could not be removed. Refresh and try again.');
  }
}

function closeBookDetails() {
  if (activeBookCoverEdit) activeBookCoverEdit.renderVersion += 1;
  activeBookCoverEdit = null;
  document.getElementById('bookDetailModal').style.display = 'none';
}

function sortCatalogue(books) {
  return [...books].sort((first, second) => String(first.title || '').localeCompare(String(second.title || ''), undefined, { sensitivity: 'base', numeric: true }));
}

function createPlaceholder(title) {
  const div = document.createElement('div');
  div.className = `cover-placeholder tone-${getCoverTone(title)}`;
  div.innerHTML = `<span class="cover-kicker">Cavalry Publishers</span><span class="cover-title">${escapeHtml(title)}</span><span class="cover-mark">Book printing edition</span>`;
  return div;
}

function getCoverTone(title) {
  return (Array.from(String(title)).reduce((total, character) => total + character.charCodeAt(0), 0) % 4) + 1;
}

function createPlaceholderMarkup(title) {
  return `<div class="cover-placeholder tone-${getCoverTone(title)}"><span class="cover-kicker">Cavalry Publishers</span><span class="cover-title">${escapeHtml(title)}</span><span class="cover-mark">Book printing edition</span></div>`;
}

function filterCatalog() {
  const query = document.getElementById('searchInput').value.toLowerCase().trim();
  displayBooks(catalog.filter(b => `${b.title} ${b.author}`.toLowerCase().includes(query)));
}

// Feeds the catalogue search box's native <datalist> so users get book-title suggestions instead of browser autofill.
function populateBookSuggestions(books) {
  const datalist = document.getElementById('bookTitlesList');
  if (!datalist) return;
  const uniqueTitles = [...new Set(books.map(book => book.title).filter(Boolean))];
  datalist.innerHTML = uniqueTitles.map(title => `<option value="${escapeHtml(title)}"></option>`).join('');
}

function addToCart(bookId) {
  const item = cart.find(i => i.id === bookId);
  if (item) { 
    item.quantity++; 
  } else { 
    const book = catalog.find(e => e.id === bookId); 
    if (book) {
      cart.push({ 
        ...book, 
        selectedSizeCode: String(book.sizeCode || "1"),
        activeUnitCost: book.unitCost,
        productionMode: 'auto',
        quantity: 1 
      }); 
    } 
  }
  renderCart();
}

async function updateSize(bookId, newSizeCode) {
  const item = cart.find(i => i.id === bookId);
  if (!item) return;

  const previousSizeCode = item.selectedSizeCode;
  item.selectedSizeCode = String(newSizeCode);

  if (String(newSizeCode) === String(item.sizeCode)) {
    item.activeUnitCost = item.unitCost;
    renderCart();
    return;
  }

  item.pricePending = true;
  renderCart();

  try {
    const result = await postApi({
      action: 'calculate_cost',
      pages: item.pages,
      colorPages: item.colorPages,
      sizeCode: String(newSizeCode)
    });
    const backendUnitCost = Number(result.unitCost ?? result.cost ?? result.data?.unitCost);
    if (result.status !== 'success' || !Number.isFinite(backendUnitCost)) {
      throw new Error(result.message || 'The backend did not return a valid price.');
    }
    item.activeUnitCost = backendUnitCost;
  } catch (error) {
    console.error('Backend price calculation failed:', error);
    item.selectedSizeCode = previousSizeCode;
    alert('The price for this size could not be calculated. Please try again.');
  }
  item.pricePending = false;
  renderCart();
}

function updateQty(bookId, qty) {
  const item = cart.find(i => i.id === bookId);
  if (item) item.quantity = Math.max(1, parseInt(qty, 10) || 1);
  renderCart();
}

function removeFromCart(bookId) {
  cart = cart.filter(i => i.id !== bookId);
  renderCart();
}

function openCart() {
  document.querySelector('.quote-panel').classList.add('is-open');
  document.getElementById('drawerBackdrop').classList.add('is-visible');
  document.getElementById('cartFab').setAttribute('aria-expanded', 'true');
}

function closeCart() {
  document.querySelector('.quote-panel').classList.remove('is-open');
  document.getElementById('drawerBackdrop').classList.remove('is-visible');
  document.getElementById('cartFab').setAttribute('aria-expanded', 'false');
}
function getCurrentOrderSnapshot(clientName = '', clientPhone = '') {
  const discount = getDiscountValue();
  const subtotal = cart.reduce((sum, item) => sum + (getUnitPrice(item) * item.quantity), 0);
  const totals = computeOrderTotals(subtotal, discount);
  return {
    clientName: String(clientName || '').trim() || 'Valued Client',
    clientPhone: String(clientPhone || '').trim(),
    items: cart.map(item => ({
      title: item.title,
      quantity: item.quantity,
      unitPrice: getUnitPrice(item),
      total: getUnitPrice(item) * item.quantity,
      mode: getProductionMode(item),
      size: SIZE_LABELS[String(item.selectedSizeCode)] || 'Standard',
      pages: item.pages
    })),
    ...totals
  };
}

function renderDocumentItemsSummary(containerId, items) {
  document.getElementById(containerId).innerHTML = items.map(item => `
    <div class="checkout-summary-item">
      <div><strong>${escapeHtml(item.title)}</strong>${(item.mode || item.size) ? `<small>${item.quantity} × Kshs. ${Number(item.unitPrice).toLocaleString('en-US', { minimumFractionDigits: 2 })} · ${item.mode === 'mass' ? 'Mass' : item.mode === 'sample' ? 'Sample' : ''} ${escapeHtml(item.size || '')}</small>` : `<small>${item.quantity} × Kshs. ${Number(item.unitPrice).toLocaleString('en-US', { minimumFractionDigits: 2 })}</small>`}</div>
      <strong>Kshs. ${Number(item.total).toLocaleString('en-US', { minimumFractionDigits: 2 })}</strong>
    </div>
  `).join('');
}

// Creates (or reuses, if the cart contents haven't changed) the Quotation document behind every share/checkout action.
// Serialized via quotationRequestPromise so overlapping triggers (e.g. a cart share button clicked
// while the invoice modal is open) can never race and leave currentQuotationReference pointing at a
// different quotation than the one actually shown to the user.
let quotationRequestPromise = null;

function ensureQuotationDocument(clientName = '', clientPhone = '') {
  if (quotationRequestPromise) return quotationRequestPromise;
  quotationRequestPromise = ensureQuotationDocumentInternal(clientName, clientPhone).finally(() => { quotationRequestPromise = null; });
  return quotationRequestPromise;
}

async function ensureQuotationDocumentInternal(clientName, clientPhone) {
  if (!cart.length) {
    alert('Add at least one book to your quote first.');
    return null;
  }
  const order = getCurrentOrderSnapshot(clientName, clientPhone);
  // Client name/phone are excluded on purpose: editing them after a quotation was created (or was
  // shared) must not spawn a second, disconnected quotation reference for the exact same cart.
  const signature = JSON.stringify({ items: order.items, subtotal: order.subtotal, discount: order.discount, total: order.total });
  if (currentQuotationReference && signature === quotationSignature && currentDocument && currentDocument.type === 'quotation' && currentDocument.reference === currentQuotationReference) {
    currentDocument.clientName = order.clientName;
    currentDocument.clientPhone = order.clientPhone;
    return currentDocument;
  }
  try {
    const result = await postApi({
      action: 'log_quote',
      clientName: order.clientName,
      clientPhone: order.clientPhone,
      items: order.items,
      itemsSummary: order.items.map(item => `${item.quantity}x ${item.title} (${item.mode})`).join('; '),
      subtotal: order.subtotal,
      discount: order.discount,
      total: order.total
    });
    if (result.status !== 'success') throw new Error(result.message || 'The quotation could not be saved.');
    currentQuotationReference = result.reference;
    quotationSignature = signature;
    currentDocument = { ...order, type: 'quotation', reference: result.reference, status: 'ACTIVE' };
    return currentDocument;
  } catch (error) {
    console.error('Quotation creation failed:', error);
    alert('The quotation could not be saved. Please check your connection and try again.');
    return null;
  }
}

async function shareCartQuotationWhatsApp() {
  const doc = await ensureQuotationDocument();
  if (!doc) return;
  openDocumentPreview();
  await shareDocumentViaWhatsApp();
}

async function downloadCartQuotationPdf() {
  const doc = await ensureQuotationDocument();
  if (!doc) return;
  openDocumentPreview();
  await generatePDF(doc.type, doc.reference);
}

async function downloadCartQuotationJpeg() {
  const doc = await ensureQuotationDocument();
  if (!doc) return;
  openDocumentPreview();
  await generateJPEG(doc.type, doc.reference);
}

function calculateInvoicePreviewTotal() {
  const delivery = Math.max(0, Number(document.getElementById('invoiceDeliveryCost').value) || 0);
  const otherAmount = Math.max(0, Number(document.getElementById('invoiceOtherChargeAmount').value) || 0);
  const baseTotal = cart.length ? Number(getCurrentOrderSnapshot().total || 0) : Number(currentDocument?.total || 0);
  return Math.round(baseTotal + delivery + otherAmount);
}

function updateInvoicePreviewTotal() {
  document.getElementById('invoiceTotalPreview').textContent = formatKshs(calculateInvoicePreviewTotal());
}

async function openInvoiceModal() {
  if (pendingCustomerInvoiceReference) {
    document.getElementById('invoiceModal').style.display = 'flex';
    return;
  }
  if (!cart.length) {
    alert('Add at least one book to your order first.');
    return;
  }
  closeCart();
  const order = getCurrentOrderSnapshot();
  document.getElementById('invoiceClientName').value = '';
  document.getElementById('invoiceClientPhone').value = '';
  renderDocumentItemsSummary('invoiceSummary', order.items);
  document.getElementById('invoiceDeliveryCost').value = '';
  document.getElementById('invoiceOtherChargeLabel').value = '';
  document.getElementById('invoiceOtherChargeAmount').value = '';
  document.getElementById('invoiceStartProductionRow').hidden = !isStaff;
  document.getElementById('invoiceStartProduction').checked = false;
  document.getElementById('orderTrackingLink').hidden = true;
  document.getElementById('retryCustomerPaymentButton').hidden = true;
  document.getElementById('confirmOrderButton').hidden = false;
  document.getElementById('confirmOrderButton').disabled = false;
  document.getElementById('confirmOrderButton').textContent = 'Confirm details & proceed to payment';
  updateInvoicePreviewTotal();
  document.getElementById('invoiceModalStatus').textContent = '';
  document.getElementById('invoiceModalStatus').className = 'checkout-status';
  document.getElementById('invoiceModal').style.display = 'flex';
}

function closeInvoiceModal() { document.getElementById('invoiceModal').style.display = 'none'; }

function setInvoiceModalStatus(message, type) {
  const status = document.getElementById('invoiceModalStatus');
  status.textContent = message;
  status.className = `checkout-status${type ? ` is-${type}` : ''}`;
}

// Confirms the cart, then creates the invoice/order and starts the secure payment flow.
async function generateInvoiceFromModal() {
  if (!cart.length) return;
  const clientName = document.getElementById('invoiceClientName').value.trim();
  const clientPhone = document.getElementById('invoiceClientPhone').value.trim();
  if (!clientName || !clientPhone) {
    setInvoiceModalStatus('Enter your name and phone number to continue.', 'error');
    (!clientName ? document.getElementById('invoiceClientName') : document.getElementById('invoiceClientPhone')).focus();
    return;
  }
  const deliveryCost = Math.max(0, Number(document.getElementById('invoiceDeliveryCost').value) || 0);
  const otherLabel = document.getElementById('invoiceOtherChargeLabel').value.trim();
  const otherAmount = Math.max(0, Number(document.getElementById('invoiceOtherChargeAmount').value) || 0);
  const startProduction = isStaff && document.getElementById('invoiceStartProduction').checked;
  const confirmButton = document.getElementById('confirmOrderButton');
  const extraCharges = [];
  if (deliveryCost > 0) extraCharges.push({ label: 'Delivery / shipping cost', amount: deliveryCost });
  if (otherAmount > 0) extraCharges.push({ label: otherLabel || 'Additional charge', amount: otherAmount });

  confirmButton.disabled = true;
  confirmButton.textContent = 'Creating your order...';
  setInvoiceModalStatus('Saving your order details...', '');
  try {
    const quotation = await ensureQuotationDocument(clientName, clientPhone);
    if (!quotation) throw new Error('Your quotation could not be saved. Please try again.');
    const result = await requestInvoiceConversion(quotation.reference, clientName, clientPhone, extraCharges, startProduction, true);
    if (result.status !== 'success') throw new Error(result.message || 'The invoice could not be generated.');
    currentDocument = result.data;
    currentDocument.type = 'invoice';
    currentDocument.reference = result.reference;
    currentDocument.trackingUrl = result.trackingUrl || currentDocument.trackingUrl;
    currentDocument.expectedDeliveryDate = result.expectedDeliveryDate || currentDocument.expectedDeliveryDate;
    currentDocument.orderReference = result.orderReference || '';
    currentDocument.orderStatus = result.orderStatus || (startProduction ? 'IN_PRODUCTION' : 'AWAITING_PAYMENT');
    // The quotation this invoice came from is now converted; force a fresh one for any future order.
    currentQuotationReference = '';
    quotationSignature = '';
    cart = [];
    renderCart();
    pendingCustomerInvoiceReference = result.reference;
    const trackingLink = document.getElementById('orderTrackingLink');
    if (currentDocument.trackingUrl) {
      trackingLink.href = currentDocument.trackingUrl;
      trackingLink.hidden = false;
    }
    const checkoutMessage = currentDocument.orderStatus === 'AWAITING_PAYMENT'
      ? 'saved and awaiting payment'
      : 'saved';
    setInvoiceModalStatus(`Order ${currentDocument.orderReference || ''} ${checkoutMessage}. Opening secure M-Pesa checkout...`, 'success');
    const paymentLink = await createCustomerPaymentLink(result.reference);
    window.location.assign(paymentLink.url);
  } catch (error) {
    console.error('Order checkout failed:', error);
    if (pendingCustomerInvoiceReference) {
      confirmButton.hidden = true;
      document.getElementById('retryCustomerPaymentButton').hidden = false;
      setInvoiceModalStatus(`Your order is saved, but online payment could not be opened. ${error.message || 'Please retry.'}`, 'error');
    } else {
      confirmButton.disabled = false;
      confirmButton.textContent = 'Confirm details & proceed to payment';
      setInvoiceModalStatus(error.message || 'Your order could not be saved. Please try again.', 'error');
    }
  } finally {
    if (!pendingCustomerInvoiceReference) confirmButton.disabled = false;
  }
}

async function requestInvoiceConversion(quotationReference, clientName, clientPhone, extraCharges, startProduction = false, createOrder = false) {
  return postApi({ action: 'convert_quote_to_invoice', quotationReference, clientName, clientPhone, extraCharges, startProduction, createOrder });
}

async function createCustomerPaymentLink(invoiceReference) {
  if (isStaff && staffPassword.startsWith('SESSION-')) {
    return createInvoicePaymentLink(invoiceReference);
  }
  const trackingTokenMatch = String(currentDocument && currentDocument.trackingUrl || '').match(/#([a-f0-9]{32}|[a-f0-9]{64})$/);
  if (!trackingTokenMatch) throw new Error('The order tracking link is missing. Please contact Cavalry Publishers for help.');
  const response = await fetch(`${PUBLIC_API_URL}/mpesa/payment-link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invoiceReference, trackingToken: trackingTokenMatch[1] }),
    signal: AbortSignal.timeout(20000)
  });
  const result = await response.json();
  if (!response.ok || result.status !== 'success' || !result.data?.url) {
    throw new Error(result.message || 'The secure payment link could not be created.');
  }
  return result.data;
}

async function retryCustomerPaymentLink() {
  if (!pendingCustomerInvoiceReference) return;
  const button = document.getElementById('retryCustomerPaymentButton');
  button.disabled = true;
  setInvoiceModalStatus('Preparing your secure M-Pesa checkout...', '');
  try {
    const paymentLink = await createCustomerPaymentLink(pendingCustomerInvoiceReference);
    window.location.assign(paymentLink.url);
  } catch (error) {
    setInvoiceModalStatus(`Your order is saved. ${error.message || 'Please retry online payment.'}`, 'error');
  } finally {
    button.disabled = false;
  }
}

function openPaymentModal() {
  if (!isStaff || !currentDocument || currentDocument.type !== 'invoice' || currentDocument.status === 'PAID') return;
  closeDocumentPreview();
  const balance = Number(currentDocument.balance ?? currentDocument.total ?? 0);
  document.getElementById('paymentInvoiceReference').textContent = currentDocument.reference;
  document.getElementById('paymentAmountDue').textContent = formatKshs(balance);
  document.getElementById('paymentCumulativeSummary').textContent = `Invoice total ${formatKshs(currentDocument.total)} · Already paid ${formatKshs(currentDocument.amountPaid || 0)}`;
  const paymentAmount = document.getElementById('paymentAmount');
  paymentAmount.value = balance.toFixed(2);
  paymentAmount.max = balance.toFixed(2);
  document.getElementById('paymentMpesaPhone').value = String(currentDocument.clientPhone || '').trim();
  document.getElementById('paymentPaybillCode').value = '';
  document.querySelector('input[name="invoicePaymentMethod"][value="mpesa"]').checked = true;
  toggleInvoicePaymentFields();
  setPaymentModalStatus('', '');
  document.getElementById('paymentModal').style.display = 'flex';
}

function closePaymentModal() {
  document.getElementById('paymentModal').style.display = 'none';
  if (currentDocument) openDocumentPreview();
}

function toggleInvoicePaymentFields() {
  const method = document.querySelector('input[name="invoicePaymentMethod"]:checked').value;
  document.getElementById('invoiceMpesaFields').hidden = method !== 'mpesa';
  document.getElementById('invoicePaybillFields').hidden = method !== 'cash';
}

function setPaymentModalStatus(message, type) {
  const status = document.getElementById('paymentModalStatus');
  status.textContent = message;
  status.className = `checkout-status${type ? ` is-${type}` : ''}`;
}

// Invoice -> Receipt. A production Order is opened automatically by the backend on success.
async function submitInvoicePaymentFromModal() {
  if (!isStaff || !currentDocument || currentDocument.type !== 'invoice') return;
  const method = document.querySelector('input[name="invoicePaymentMethod"]:checked').value;
  const phone = document.getElementById('paymentMpesaPhone').value.trim();
  const transactionCode = document.getElementById('paymentPaybillCode').value.trim();
  const paymentAmount = Number(document.getElementById('paymentAmount').value);
  const balance = Number(currentDocument.balance ?? currentDocument.total ?? 0);
  if (!Number.isFinite(paymentAmount) || paymentAmount <= 0 || paymentAmount - balance > 0.005) {
    setPaymentModalStatus(`Enter an amount greater than zero and no more than ${formatKshs(balance)}.`, 'error');
    return;
  }
  if (method === 'mpesa' && phone.replace(/\D/g, '').length < 10) {
    setPaymentModalStatus('Enter the M-Pesa phone number used to pay the till.', 'error');
    return;
  }
  const submitButton = document.getElementById('submitInvoicePaymentButton');
  submitButton.disabled = true;
  setPaymentModalStatus('Submitting your payment for verification...', '');
  try {
    const result = await postApi({
      action: 'confirm_invoice_payment',
      invoiceReference: currentDocument.reference,
      paymentAmount,
      paymentRequestId: crypto.randomUUID ? crypto.randomUUID() : `PAY-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      paymentMethod: method,
      paymentReference: method === 'mpesa' ? phone : transactionCode,
      staffPassword
    });
    if (result.status !== 'success') throw new Error(result.message || 'Payment confirmation failed.');
    applyPaymentResult(result);
    currentDocument = result.data;
    currentDocument.type = 'receipt';
    currentDocument.reference = result.reference;
    currentDocument.trackingUrl = result.trackingUrl || '';
    currentDocument.expectedDeliveryDate = result.expectedDeliveryDate || '';
    closePaymentModal();
  } catch (error) {
    console.error('Invoice payment failed:', error);
    setPaymentModalStatus(error.message || 'The payment could not be confirmed. Please try again.', 'error');
  } finally {
    submitButton.disabled = false;
  }
}

function focusCheckout() {
  openInvoiceModal();
}

const COMPANY_LOGO_URL = 'https://lh3.googleusercontent.com/d/1F2xjo6EPzhSGZMFRrP8IAaMWXe_o7xKG=s1000';

function renderDocumentHtml(documentData) {
  const status = String(documentData.status || 'PENDING').toUpperCase();
  const items = documentData.items || [];
  const type = String(documentData.type || 'invoice').toLowerCase();
  const requiresProduction = Boolean(documentData.requiresProduction) || items.some(isProductionBookItem);
  const financialSummary = type === 'invoice'
    ? `<div class="document-payment-summary"><span>Invoice total <strong>${formatKshs(documentData.total)}</strong></span><span>Payments received <strong>${formatKshs(documentData.amountPaid || 0)}</strong></span><span>Balance due <strong>${formatKshs(documentData.balance ?? documentData.total)}</strong></span></div>`
    : '';
  let noteHtml = '';
  if (type === 'invoice' && status !== 'PAID') {
    noteHtml = `<div class="document-payment-note">Please make payment of <strong>${formatKshs(documentData.balance ?? documentData.total)}</strong> to <strong>Till No. ${TILL_NUMBER}</strong> toward this ${requiresProduction ? 'order' : 'invoice'}.${requiresProduction ? '<br>Production begins after receipt of payment. Your order status message includes delivery updates.' : ''}</div>`;
  } else if (type === 'receipt' && status === 'VOID') {
    noteHtml = `<div class="document-payment-note">This receipt is VOID and is not counted toward invoice payments.${documentData.voidReason ? `<br>Reason: ${escapeHtml(documentData.voidReason)}` : ''}</div>`;
  } else if (type === 'receipt') {
    const amountPaid = Number(documentData.paymentAmount ?? documentData.total ?? 0);
    const balance = Number(documentData.balance || 0);
    const paymentDetail = `Payment of ${formatKshs(amountPaid)} received. Cumulative paid: ${formatKshs(documentData.cumulativePaid || amountPaid)}. Balance: ${formatKshs(balance)}.`;
    const receiptMessage = documentData.orderCompleted
      ? `${paymentDetail} It was a pleasure doing business with you.`
      : requiresProduction
        ? `${paymentDetail}<br>Your order has been placed and production begins.`
        : `${paymentDetail} Thank you for your business.`;
    noteHtml = `<div class="document-payment-note is-success">${receiptMessage}</div>`;
  }
  return `<img class="document-watermark-logo" src="${COMPANY_LOGO_URL}" alt="" crossorigin="anonymous" aria-hidden="true" onerror="this.style.display='none';">
    <header class="document-render-header">
      <div class="document-render-brand">
        <img class="document-brand-logo" src="${COMPANY_LOGO_URL}" alt="Cavalry Publishers" crossorigin="anonymous" onerror="this.style.display='none'; this.nextElementSibling.style.display='block';">
        <div class="document-brand-fallback">CAVALRY<span>PUBLISHERS</span></div>
      </div>
      <div class="document-render-heading"><h1>${escapeHtml(documentData.type || 'invoice')}</h1><p>${escapeHtml(documentData.reference || '')}</p><p>${new Date().toLocaleDateString('en-GB')}</p></div>
    </header>
    <div class="document-render-meta"><div>Prepared for<strong>${escapeHtml(documentData.clientName || 'Valued Client')}</strong><span>${escapeHtml(documentData.clientPhone || 'Phone not provided')}</span></div><div>Payment status<strong>${escapeHtml(status)}</strong><span>${escapeHtml(documentData.paymentMethod || 'Payment pending')}</span></div></div>
    <table class="document-render-table"><thead><tr><th>Description</th><th>Qty</th><th>Unit price</th><th>Amount</th></tr></thead><tbody>${items.map(item => `<tr><td>${escapeHtml(item.title || item.name || '')}<br><small>${escapeHtml(item.mode || '')} ${escapeHtml(item.size || '')}</small></td><td>${item.quantity || 0}</td><td>Kshs. ${Number(item.unitPrice || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}</td><td>Kshs. ${Number(item.total || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}</td></tr>`).join('')}</tbody></table>
    <div class="document-render-total"><span>Total Kshs.</span><strong>${Number(documentData.total || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}</strong></div>
    ${financialSummary}
    ${noteHtml}
    <div class="document-status-stamp ${status === 'PAID' ? '' : 'pending'}">${escapeHtml(status)}</div>`;
}

function openDocumentPreview() {
  if (!currentDocument) return;
  resetDocumentShareState();
  document.getElementById('documentPreviewTitle').textContent = `${currentDocument.type || 'Document'} ${currentDocument.reference || ''}`;
  const renderSurface = document.getElementById('documentRenderSurface');
  renderSurface.innerHTML = renderDocumentHtml(currentDocument);
  const isPendingInvoice = currentDocument.type === 'invoice' && currentDocument.status !== 'PAID';
  const isActiveQuotation = isStaff && currentDocument.type === 'quotation' && currentDocument.status === 'ACTIVE';
  const canStartProduction = isStaff && isPendingInvoice && (currentDocument.items || []).some(isProductionBookItem) && !invoiceHasProductionOrder(currentDocument.reference);
  document.getElementById('convertQuotationButton').hidden = !isActiveQuotation;
  document.getElementById('startInvoiceProductionButton').hidden = !canStartProduction;
  document.getElementById('proceedToPaymentButton').hidden = !isStaff || !isPendingInvoice;
  document.getElementById('confirmDocumentPaymentButton').hidden = !(isStaff && isPendingInvoice);
  document.getElementById('copyOrderTrackingLinkButton').hidden = !currentDocument.trackingUrl;
  document.getElementById('documentPreviewModal').style.display = 'flex';
  window.requestAnimationFrame(() => prepareDocumentShareImage(renderSurface));
}

function resetDocumentShareState() {
  pendingWhatsAppShare = null;
  document.getElementById('documentShareFollowup').hidden = true;
  document.getElementById('documentShareStatus').textContent = '';
  document.getElementById('sharePreparedDocumentButton').hidden = true;
  document.getElementById('sharePreparedDocumentButton').disabled = false;
  document.getElementById('openWhatsAppFallbackLink').hidden = true;
  document.getElementById('shareDocumentViaWhatsAppButton').disabled = false;
}

function getDocumentImageKey(documentData) {
  return `${documentData.type || 'document'}:${documentData.reference || ''}`;
}

function prepareDocumentShareImage(surface) {
  const documentKey = getDocumentImageKey(currentDocument || {});
  preparedDocumentImage = null;
  preparedDocumentImageKey = documentKey;
  preparedDocumentImagePromise = (async () => {
    try {
      const canvas = await html2canvas(surface, {
        backgroundColor: '#ffffff', scale: 1.5, useCORS: true, logging: false
      });
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .88));
      if (!blob) throw new Error('The document image could not be created.');
      if (currentDocument && getDocumentImageKey(currentDocument) === documentKey) {
        preparedDocumentImage = blob;
      }
      return blob;
    } catch (error) {
      console.warn('Document image pre-render failed:', error);
      return null;
    }
  })();
}

function closeDocumentPreview() {
  document.getElementById('documentPreviewModal').style.display = 'none';
  resetDocumentShareState();
}

async function copyOrderTrackingLink(reference = '') {
  const currentMatches = currentDocument && (!reference || currentDocument.reference === reference);
  const doc = currentMatches && currentDocument.trackingUrl
    ? currentDocument
    : allDocuments.find(entry => entry.reference === reference) || (currentMatches ? currentDocument : null);
  const trackingUrl = doc && String(doc.trackingUrl || '');
  if (!trackingUrl) {
    alert('The order status link is not available yet. Refresh the documents and try again.');
    return;
  }
  try {
    await navigator.clipboard.writeText(trackingUrl);
    const copyButton = [...document.querySelectorAll('.order-tracking-link-cell button')]
      .find(button => button.dataset.reference === reference);
    if (copyButton) {
      const originalLabel = copyButton.textContent;
      copyButton.textContent = 'Copied';
      window.setTimeout(() => { copyButton.textContent = originalLabel; }, 1800);
    } else {
      alert('Order status link copied to the clipboard.');
    }
  } catch (error) {
    console.warn('Order status link could not be copied automatically:', error);
    prompt('Copy this private order status link and send it to the client:', trackingUrl);
  }
}

async function createInvoicePaymentLink(invoiceReference) {
  if (!isStaff || !staffPassword.startsWith('SESSION-')) {
    throw new Error('Staff login is required to create a payment link.');
  }
  const response = await fetch(`${ADMIN_API_URL}/mpesa/payment-link`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${staffPassword}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ invoiceReference }),
    signal: AbortSignal.timeout(20000)
  });
  const result = await response.json();
  if (!response.ok || result.status !== 'success' || !result.data?.url) {
    throw new Error(result.message || 'The invoice payment link could not be created.');
  }
  return result.data;
}

async function confirmCurrentInvoicePayment() {
  if (!currentDocument || currentDocument.type !== 'invoice' || !isStaff) return;
  const balance = Number(currentDocument.balance ?? currentDocument.total ?? 0);
  const paymentAmount = Number(prompt(`Payment amount (outstanding balance ${formatKshs(balance)}):`, balance.toFixed(2)));
  if (!Number.isFinite(paymentAmount) || paymentAmount <= 0) return;
  const paymentMethod = prompt('Payment method (cash, mpesa, or paybill):', 'cash');
  if (!paymentMethod) return;
  const paymentReference = prompt('Payment reference or transaction code (optional):', '') || '';
  try {
    const result = await postApi({ action: 'confirm_invoice_payment', invoiceReference: currentDocument.reference, paymentAmount, paymentRequestId: crypto.randomUUID ? crypto.randomUUID() : `PAY-${Date.now()}-${Math.random().toString(36).slice(2)}`, paymentMethod, paymentReference, staffPassword });
    if (result.status !== 'success') throw new Error(result.message || 'Payment confirmation failed.');
    currentDocument = result.data;
    currentDocument.type = 'receipt';
    currentDocument.reference = result.reference;
    openDocumentPreview();
  } catch (error) {
    console.error('Invoice payment confirmation failed:', error);
    alert('The payment could not be confirmed. Please try again.');
  }
}

// Admin-only: loads every quote/order/invoice/receipt for the tracking & accounting tab.
async function loadDocumentsTracker(forceRefresh = false) {
  if (!isStaff) return;
  const tableBody = document.getElementById('documentsTableBody');
  const syncStatus = document.getElementById('documentsSyncStatus');
  if (documentsRequest) return documentsRequest;

  if (!allDocuments.length) {
    try {
      const cached = sessionStorage.getItem(DOCUMENTS_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached);
        allDocuments = Array.isArray(parsed.documents) ? parsed.documents : [];
        renderAccountingSummary();
        renderDocumentsTable();
        if (syncStatus) {
          const cachedAt = parsed.savedAt ? new Date(parsed.savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
          syncStatus.textContent = cachedAt ? `Cached · ${cachedAt}` : 'Cached data';
        }
      }
    } catch (error) {
      sessionStorage.removeItem(DOCUMENTS_CACHE_KEY);
    }
  }

  const hasCachedData = allDocuments.length > 0;
  if (!hasCachedData) tableBody.innerHTML = '<tr><td colspan="8" class="documents-empty">Loading documents...</td></tr>';
  if (syncStatus) syncStatus.textContent = hasCachedData ? 'Updating…' : 'Connecting…';

  documentsRequest = (async () => {
  try {
    const result = await readAdminData({ action: 'list_documents', staffPassword }, forceRefresh);
    if (result.status !== 'success') throw new Error(result.message || 'Documents could not be loaded.');
    allDocuments = result.data || [];
    try {
      sessionStorage.setItem(DOCUMENTS_CACHE_KEY, JSON.stringify({ documents: allDocuments, savedAt: new Date().toISOString() }));
    } catch (error) {
      console.warn('Document cache could not be saved in this tab:', error);
    }
    renderAccountingSummary();
    renderDocumentsTable();
    if (syncStatus) syncStatus.textContent = getAdminReadStatus(result);
  } catch (error) {
    console.error('Loading documents failed:', error);
    if (allDocuments.length) {
      renderAccountingSummary();
      renderDocumentsTable();
      if (syncStatus) syncStatus.textContent = 'Offline · showing cached data';
    } else {
      tableBody.innerHTML = '<tr><td colspan="8" class="documents-empty">Documents are unavailable offline. Connect and refresh to load them.</td></tr>';
      if (syncStatus) syncStatus.textContent = 'Offline';
    }
  }
  })().finally(() => { documentsRequest = null; });
  return documentsRequest;
}

function isProductionBookItem(item) {
  if (!item || item.isCharge) return false;
  if (item.requiresProduction !== undefined) return item.requiresProduction === true;
  return Boolean(item.mode || item.pages || item.size);
}

async function loadProductionQueue(forceRefresh = false) {
  if (!isStaff) return;
  await loadDocumentsTracker(forceRefresh);
  renderProductionSchedule();
  renderProductionQueue();
}

function formatOrderDeliveryDate(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return '';
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12)
    .toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

function renderProductionSchedule() {
  const body = document.getElementById('productionOrdersTableBody');
  if (!body) return;
  const orders = allDocuments.filter(doc => doc.type === 'order' && doc.status === 'IN_PRODUCTION');
  if (!orders.length) {
    body.innerHTML = '<tr><td colspan="4" class="documents-empty">No active production orders.</td></tr>';
    return;
  }
  body.innerHTML = orders.map(order => `<tr>
    <td data-label="Order">${escapeHtml(order.reference)}</td>
    <td data-label="Client">${escapeHtml(order.clientName || 'Valued Client')}</td>
    <td data-label="Expected delivery"><input class="delivery-date-input" id="deliveryDate-${escapeHtml(order.reference)}" type="date" value="${escapeHtml(order.expectedDeliveryDate || '')}" aria-label="Expected delivery date for ${escapeHtml(order.reference)}"></td>
    <td data-label="Action"><button class="delivery-date-save" type="button" onclick="saveOrderDeliveryDate('${escapeHtml(order.reference)}')">Save date</button></td>
  </tr>`).join('');
}

async function saveOrderDeliveryDate(orderReference) {
  if (!isStaff) return;
  const input = document.getElementById(`deliveryDate-${orderReference}`);
  const expectedDeliveryDate = input ? input.value : '';
  if (!expectedDeliveryDate) {
    alert('Choose an expected delivery date.');
    return;
  }
  try {
    const result = await postApi({ action: 'update_order_delivery_date', orderReference, expectedDeliveryDate, staffPassword });
    if (result.status !== 'success') throw new Error(result.message || 'Expected delivery date could not be updated.');
    allDocuments.filter(doc => doc.type === 'order' && doc.reference === orderReference)
      .forEach(order => { order.expectedDeliveryDate = result.expectedDeliveryDate; });
    const order = allDocuments.find(doc => doc.type === 'order' && doc.reference === orderReference);
    if (order) {
      const parentReference = order.parentReference;
      const receipt = allDocuments.find(doc => doc.type === 'receipt' && doc.reference === parentReference);
      const invoiceReference = receipt ? receipt.parentReference : parentReference;
      allDocuments.filter(doc => doc.type === 'invoice' && doc.reference === invoiceReference)
        .forEach(invoice => { invoice.expectedDeliveryDate = result.expectedDeliveryDate; });
      if (currentDocument && currentDocument.reference === invoiceReference) {
        currentDocument.expectedDeliveryDate = result.expectedDeliveryDate;
      }
    }
    if (currentDocument && currentDocument.reference === orderReference) {
      currentDocument.expectedDeliveryDate = result.expectedDeliveryDate;
    }
    renderProductionSchedule();
    renderDocumentsTable();
    refreshAdminDocumentsInBackground();
  } catch (error) {
    console.error('Updating expected delivery date failed:', error);
    alert(error.message || 'Expected delivery date could not be updated.');
  }
}

function renderProductionQueue() {
  const body = document.getElementById('productionTableBody');
  if (!body) return;
  const productionItems = [];
  allDocuments.filter(doc => doc.type === 'order' && doc.status === 'IN_PRODUCTION').forEach(order => {
    (order.items || []).forEach((item, itemIndex) => {
      if (!isProductionBookItem(item)) return;
      productionItems.push({ order, item, itemIndex });
    });
  });
  document.getElementById('productionQueueCount').textContent = `${productionItems.length} book line${productionItems.length === 1 ? '' : 's'} to print`;
  if (!productionItems.length) {
    body.innerHTML = '<tr><td colspan="7" class="documents-empty">No books are currently in production.</td></tr>';
    return;
  }
  body.innerHTML = productionItems.map(({ order, item, itemIndex }) => {
    const stages = Array.isArray(item.productionStages) ? item.productionStages : [];
    const stageIndex = Number(item.productionStageIndex || 0);
    const stageName = stages[stageIndex] || '';
    const stageStatus = item.printed ? 'COMPLETED' : stages.length ? `${stageName} (${stageIndex + 1}/${stages.length})` : 'TO PRINT';
    return `<tr>
    <td data-label="Order">${escapeHtml(order.reference)}</td>
    <td data-label="Client">${escapeHtml(order.clientName || 'Valued Client')}</td>
    <td data-label="Book">${escapeHtml(item.title || item.name || 'Untitled book')}</td>
    <td data-label="Quantity">${Number(item.quantity || 1)}</td>
    <td data-label="Specifications">${escapeHtml([item.mode, item.size, item.pages ? `${item.pages} pages` : ''].filter(Boolean).join(' · '))}</td>
    <td data-label="Progress"><span class="document-status-tag ${item.printed ? 'is-paid' : 'is-pending'}">${escapeHtml(stageStatus)}</span></td>
    <td data-label="Action"><div class="documents-row-actions">
      ${!item.printed && stageIndex === 0 ? `<button type="button" onclick="configureProductionStages('${escapeHtml(order.reference)}', ${itemIndex})">${stages.length ? 'Edit stages' : 'Set stages'}</button>` : ''}
      <button class="production-print-button" type="button" onclick="${stages.length ? 'advanceProductionStage' : 'markProductionItemPrinted'}('${escapeHtml(order.reference)}', ${itemIndex}${stages.length ? `, ${stageIndex}` : ''})" ${item.printed ? 'disabled' : ''}>${item.printed ? 'Completed' : stages.length ? `Finish ${escapeHtml(stageName)}` : 'Mark printed'}</button>
    </div></td>
  </tr>`;
  }).join('');
}

async function configureProductionStages(orderReference, itemIndex) {
  if (!isStaff) return;
  const order = allDocuments.find(doc => doc.type === 'order' && doc.reference === orderReference);
  const item = order?.items?.[itemIndex];
  if (!item) return;
  const value = prompt('Enter stages in order, separated by commas (e.g. Printing, Binding, Packaging). Leave blank for Mark printed only.', (item.productionStages || []).join(', '));
  if (value === null) return;
  const stages = value.trim() ? value.split(',').map(stage => stage.trim()) : [];
  await updateProductionStage({ action: 'set_production_stages', orderReference, itemIndex, stages });
}

async function advanceProductionStage(orderReference, itemIndex, expectedStageIndex) {
  await updateProductionStage({ action: 'advance_production_stage', orderReference, itemIndex, expectedStageIndex });
}

async function updateProductionStage(payload) {
  if (!isStaff) return;
  try {
    const result = await postApi({ ...payload, staffPassword });
    if (result.status !== 'success') throw new Error(result.message || 'Could not update production stages.');
    const previousOrder = allDocuments.find(doc => doc.type === 'order' && doc.reference === payload.orderReference);
    if (result.data) {
      replaceAdminDocument({
        ...previousOrder,
        ...result.data,
        type: 'order',
        trackingUrl: previousOrder ? previousOrder.trackingUrl : '',
        expectedDeliveryDate: previousOrder ? previousOrder.expectedDeliveryDate : ''
      });
    }
    renderProductionQueue();
    if (result.completed) refreshAdminDocumentsInBackground();
    if (result.completed) alert(`All production items are complete. Delivery note ${result.deliveryReference} created.`);
  } catch (error) {
    alert(error.message || 'Could not update production stages.');
  }
}

async function markProductionItemPrinted(orderReference, itemIndex) {
  try {
    const result = await postApi({ action: 'mark_order_item_printed', orderReference, itemIndex, staffPassword });
    if (result.status !== 'success') throw new Error(result.message || 'Could not update print status.');
    const previousOrder = allDocuments.find(doc => doc.type === 'order' && doc.reference === orderReference);
    if (result.data) {
      replaceAdminDocument({
        ...previousOrder,
        ...result.data,
        type: 'order',
        trackingUrl: previousOrder ? previousOrder.trackingUrl : '',
        expectedDeliveryDate: previousOrder ? previousOrder.expectedDeliveryDate : ''
      });
    }
    renderProductionQueue();
    if (result.completed) refreshAdminDocumentsInBackground();
    if (result.completed) alert(`All books are printed. Order completed and delivery note ${result.deliveryReference} created.`);
  } catch (error) {
    console.error('Production update failed:', error);
    alert(error.message || 'Could not update the production item. Please refresh and try again.');
  }
}

function currentFinanceMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function currentFinanceDate() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function updateFinancePeriodControls() {
  const period = document.getElementById('financePeriod').value;
  document.getElementById('financeMonthControl').hidden = period !== 'monthly';
  document.getElementById('financeYearControl').hidden = period !== 'yearly';
  document.getElementById('financeCustomRange').hidden = period !== 'custom';
  renderMonthlyFinance();
}

function getSelectedFinancePeriod() {
  const type = document.getElementById('financePeriod')?.value || 'monthly';
  const today = currentFinanceDate();
  if (type === 'monthly') {
    const month = document.getElementById('financeMonth').value || currentFinanceMonth();
    const [year, monthNumber] = month.split('-').map(Number);
    const lastDay = new Date(year, monthNumber, 0).getDate();
    return { valid: true, type, start: `${month}-01`, end: `${month}-${String(lastDay).padStart(2, '0')}`, label: month };
  }
  if (type === 'yearly') {
    const year = Number(document.getElementById('financeYear').value || new Date().getFullYear());
    return { valid: Number.isInteger(year) && year >= 2000 && year <= 9999, type, start: `${year}-01-01`, end: `${year}-12-31`, label: String(year) };
  }
  if (type === 'cumulative') return { valid: true, type, start: '0001-01-01', end: today, label: `All time through ${today}` };
  const start = document.getElementById('financeStartDate').value;
  const end = document.getElementById('financeEndDate').value;
  return { valid: Boolean(start && end && start <= end), type, start, end, label: start && end ? `${start} to ${end}` : 'Choose a start and end date' };
}

function isDateInFinancePeriod(value, period) {
  const date = dateToFinanceDate(value);
  return Boolean(date && date >= period.start && date <= period.end);
}

async function loadFinancials() {
  if (!isStaff) return;
  const periodSelect = document.getElementById('financePeriod');
  if (periodSelect && !periodSelect.value) periodSelect.value = 'monthly';
  const monthInput = document.getElementById('financeMonth');
  if (monthInput && !monthInput.value) monthInput.value = currentFinanceMonth();
  const yearInput = document.getElementById('financeYear');
  if (yearInput && !yearInput.value) yearInput.value = String(new Date().getFullYear());
  const startInput = document.getElementById('financeStartDate');
  const endInput = document.getElementById('financeEndDate');
  if (startInput && !startInput.value) startInput.value = `${currentFinanceMonth()}-01`;
  if (endInput && !endInput.value) endInput.value = currentFinanceDate();
  updateFinancePeriodControls();
  const dateInput = document.getElementById('expenseDate');
  if (dateInput && !dateInput.value) {
    const now = new Date();
    dateInput.value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }
  await Promise.all([loadDocumentsTracker(), loadExpenses()]);
  renderMonthlyFinance();
}

async function loadExpensesTab(forceRefresh = false) {
  if (!isStaff) return;
  await loadExpenses(forceRefresh);
  renderExpensesTable(allExpenses);
}

async function loadExpenses(forceRefresh = false) {
  if (!isStaff) return;
  if (expensesRequest) return expensesRequest;
  const status = document.getElementById('expenseStatus');
  if (status) status.textContent = 'Loading expenses...';
  expensesRequest = (async () => {
    try {
      const result = await readAdminData({ action: 'list_expenses', staffPassword }, forceRefresh);
      if (result.status !== 'success') throw new Error(result.message || 'Expenses could not be loaded.');
      allExpenses = result.data || [];
      renderMonthlyFinance();
      if (activeAppTab === 'expenses') renderExpensesTable(allExpenses);
      if (status) status.textContent = result.cacheSource === 'postgresql-cache' ? getAdminReadStatus(result, 'Cached') : '';
    } catch (error) {
      console.error('Expense load failed:', error);
      if (status) status.textContent = error.message || 'Expenses could not be loaded.';
    }
  })().finally(() => { expensesRequest = null; });
  return expensesRequest;
}

function renderMonthlyFinance() {
  const period = getSelectedFinancePeriod();
  const periodStatus = document.getElementById('financePeriodStatus');
  if (!period.valid) {
    if (periodStatus) periodStatus.textContent = 'Choose a valid report period; the start date must be on or before the end date.';
    document.getElementById('financeSummary').innerHTML = '';
    renderExpensesTable([]);
    return;
  }
  if (periodStatus) periodStatus.textContent = period.label;
  const revenueRows = allDocuments.filter(doc => doc.type === 'receipt' && String(doc.status || '').toUpperCase() !== 'VOID' && isDateInFinancePeriod(doc.timestamp, period));
  const expenseRows = allExpenses.filter(expense => isDateInFinancePeriod(expense.date, period));
  const income = revenueRows.reduce((sum, receipt) => sum + Number(receipt.total || 0), 0);
  const expenses = expenseRows.reduce((sum, expense) => sum + Number(expense.amount || 0), 0);
  const profit = income - expenses;
  const summary = [
    { label: 'Payments received', value: `${revenueRows.length} · ${formatKshs(income)}` },
    { label: 'Expenses recorded', value: `${expenseRows.length} · ${formatKshs(expenses)}` },
    { label: 'Net cash profit', value: formatKshs(profit), highlight: true }
  ];
  document.getElementById('financeSummary').innerHTML = summary.map(card => `<div${card.highlight ? ' class="accounting-highlight"' : ''}><span>${escapeHtml(card.label)}</span><strong>${card.value}</strong></div>`).join('');
  renderExpensesTable(expenseRows);
}

function renderExpensesTable(expenses) {
  const body = document.getElementById('expensesTableBody');
  if (!body) return;
  body.innerHTML = expenses.length ? expenses.map(expense => `<tr>
    <td data-label="Date">${escapeHtml(String(expense.date || '').slice(0, 10))}</td>
    <td data-label="Category">${escapeHtml(expense.category)}</td>
    <td data-label="Description">${escapeHtml(expense.description || '')}</td>
    <td data-label="Amount">${formatKshs(expense.amount)}</td>
    <td data-label="Recorded by">${escapeHtml(expense.recordedBy || '')}</td>
  </tr>`).join('') : '<tr><td colspan="5" class="documents-empty">No expenses recorded.</td></tr>';
}

function dateToFinanceMonth(value) {
  return dateToFinanceDate(value).slice(0, 7);
}

function dateToFinanceDate(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

async function addExpense(event) {
  event.preventDefault();
  const button = document.getElementById('addExpenseButton');
  const status = document.getElementById('expenseStatus');
  const payload = {
    action: 'add_expense',
    date: document.getElementById('expenseDate').value,
    category: document.getElementById('expenseCategory').value,
    description: document.getElementById('expenseDescription').value.trim(),
    amount: Number(document.getElementById('expenseAmount').value),
    staffPassword,
    staffUsername
  };
  if (!payload.date || !payload.category || !Number.isFinite(payload.amount) || payload.amount <= 0) {
    status.textContent = 'Enter the date, category, and an amount greater than zero.';
    return;
  }
  button.disabled = true;
  status.textContent = 'Saving expense...';
  try {
    const result = await postApi(payload);
    if (result.status !== 'success') throw new Error(result.message || 'Expense could not be saved.');
    allExpenses = result.data || [];
    document.getElementById('expenseDescription').value = '';
    document.getElementById('expenseAmount').value = '';
    status.textContent = 'Expense saved.';
    renderMonthlyFinance();
    if (activeAppTab === 'expenses') renderExpensesTable(allExpenses);
  } catch (error) {
    console.error('Expense save failed:', error);
    status.textContent = error.message || 'Expense could not be saved.';
  } finally {
    button.disabled = false;
  }
}

function downloadMonthlyFinanceReport() {
  const period = getSelectedFinancePeriod();
  if (!period.valid) {
    document.getElementById('financePeriodStatus').textContent = 'Choose a valid report period before downloading.';
    return;
  }
  const receipts = allDocuments.filter(doc => doc.type === 'receipt' && String(doc.status || '').toUpperCase() !== 'VOID' && isDateInFinancePeriod(doc.timestamp, period));
  const expenses = allExpenses.filter(expense => isDateInFinancePeriod(expense.date, period));
  const incomeTotal = receipts.reduce((sum, receipt) => sum + Number(receipt.total || 0), 0);
  const expenseTotal = expenses.reduce((sum, expense) => sum + Number(expense.amount || 0), 0);
  const rows = [
    ['Financial summary', period.label],
    ['Payments received (Kshs)', incomeTotal],
    ['Expenses (Kshs)', expenseTotal],
    ['Net cash profit (Kshs)', incomeTotal - expenseTotal],
    [],
    ['Date', 'Type', 'Reference', 'Category', 'Description', 'Income Kshs', 'Expense Kshs']
  ];
  receipts.forEach(receipt => rows.push([String(receipt.timestamp || '').slice(0, 10), 'Receipt', receipt.reference, '', receipt.clientName || '', Number(receipt.total || 0), '']));
  expenses.forEach(expense => rows.push([String(expense.date || '').slice(0, 10), 'Expense', '', expense.category, expense.description || '', '', Number(expense.amount || 0)]));
  const csv = rows.map(row => row.map(value => `"${String(value).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  link.download = `cavalry-financial-report-${period.type}-${period.start}-to-${period.end}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}

function formatKshs(value) {
  return `Kshs. ${Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
}

// Basic accounting: quoted volume, outstanding invoices, collected receipts, and production/delivery status.
function renderAccountingSummary() {
  const quotations = allDocuments.filter(doc => doc.type === 'quotation');
  const quotesTotal = quotations.reduce((sum, doc) => sum + doc.total, 0);
  const invoices = allDocuments.filter(doc => doc.type === 'invoice');
  const outstandingInvoices = invoices.filter(doc => doc.status !== 'PAID');
  const outstandingTotal = outstandingInvoices.reduce((sum, doc) => sum + Number(doc.balance ?? doc.total ?? 0), 0);
  const receipts = allDocuments.filter(doc => doc.type === 'receipt' && String(doc.status || '').toUpperCase() !== 'VOID');
  const collectedTotal = receipts.reduce((sum, doc) => sum + doc.total, 0);
  const orders = allDocuments.filter(doc => doc.type === 'order');
  const inProduction = orders.filter(doc => !['COMPLETED', 'ARCHIVED'].includes(String(doc.status || '').toUpperCase()));
  const deliveries = allDocuments.filter(doc => doc.type === 'delivery');
  const productionStartedBeforePayment = invoices.filter(doc =>
    doc.status !== 'PAID' &&
    Number(doc.balance ?? doc.total) > 0 &&
    (doc.items || []).some(isProductionBookItem) &&
    invoiceHasProductionOrder(doc.reference)
  );
  const trustedBalance = productionStartedBeforePayment.reduce((sum, doc) => sum + Number(doc.balance ?? doc.total ?? 0), 0);

  const cards = [
    { label: 'Quotes issued', value: `${quotations.length} · ${formatKshs(quotesTotal)}` },
    { label: 'Outstanding invoices', value: `${outstandingInvoices.length} · ${formatKshs(outstandingTotal)}`, highlight: true },
    { label: 'Production before payment', value: `${productionStartedBeforePayment.length} · ${formatKshs(trustedBalance)}` },
    { label: 'Revenue collected', value: `${receipts.length} · ${formatKshs(collectedTotal)}` },
    { label: 'In production', value: `${inProduction.length} of ${orders.length} orders` },
    { label: 'Delivered', value: `${deliveries.length}` }
  ];
  document.getElementById('accountingSummary').innerHTML = cards.map(card => `<div${card.highlight ? ' class="accounting-highlight"' : ''}><span>${escapeHtml(card.label)}</span><strong>${card.value}</strong></div>`).join('');
}

function setDocumentsFilter(filter) {
  documentsFilter = filter;
  document.querySelectorAll('.documents-filter-button').forEach(button => {
    button.classList.toggle('is-active', button.dataset.docFilter === filter);
  });
  renderDocumentsTable();
}

function documentStatusClass(status) {
  const normalized = String(status || '').toUpperCase();
  if (normalized === 'VOID') return 'is-void';
  if (normalized === 'ARCHIVED') return 'is-archived';
  if (normalized === 'PAID' || normalized === 'COMPLETED' || normalized === 'ISSUED') return 'is-paid';
  if (normalized === 'PARTIALLY_PAID') return 'is-partial';
  if (normalized === 'ACTIVE') return 'is-active';
  if (normalized === 'CONVERTED') return 'is-quoted';
  if (normalized === 'IN_PRODUCTION') return 'is-quoted';
  return 'is-pending';
}

function invoiceHasProductionOrder(invoiceReference) {
  const receiptReferences = allDocuments
    .filter(doc => doc.type === 'receipt' && doc.parentReference === invoiceReference)
    .map(doc => doc.reference);
  return allDocuments.some(doc => doc.type === 'order' && (doc.parentReference === invoiceReference || receiptReferences.includes(doc.parentReference)));
}

function renderDocumentsTable() {
  const query = document.getElementById('documentsSearchInput').value.toLowerCase().trim();
  const tableBody = document.getElementById('documentsTableBody');
  const filtered = allDocuments.filter(doc => {
    const matchesFilter = documentsFilter === 'all' || doc.type === documentsFilter;
    const matchesQuery = !query || `${doc.reference} ${doc.clientName}`.toLowerCase().includes(query);
    return matchesFilter && matchesQuery;
  });

  if (!filtered.length) {
    tableBody.innerHTML = '<tr><td colspan="8" class="documents-empty">No documents match this view.</td></tr>';
    return;
  }

  tableBody.innerHTML = filtered.map(doc => {
    const actions = [`<button type="button" onclick="viewDocumentFromList('${doc.type}', '${escapeHtml(doc.reference)}')">View</button>`];
    if (doc.type === 'quotation' && doc.status === 'ACTIVE') {
      actions.push(`<button type="button" onclick="convertQuoteToInvoiceFromList('${escapeHtml(doc.reference)}')">To invoice</button>`);
      actions.push(`<button type="button" onclick="editDocumentFromList('quotation', '${escapeHtml(doc.reference)}')">Edit</button>`);
      actions.push(`<button type="button" onclick="deleteQuotationFromList('${escapeHtml(doc.reference)}')">Delete</button>`);
    }
    if (doc.type === 'invoice' && ['PENDING', 'PARTIALLY_PAID'].includes(doc.status) && Number(doc.balance ?? doc.total) > 0) {
      actions.push(`<button type="button" onclick="confirmInvoicePaymentFromList('${escapeHtml(doc.reference)}')">Confirm payment</button>`);
      actions.push(`<button type="button" onclick="editDocumentFromList('invoice', '${escapeHtml(doc.reference)}')">Edit</button>`);
      if ((doc.items || []).some(isProductionBookItem) && !invoiceHasProductionOrder(doc.reference)) {
        actions.push(`<button type="button" onclick="startInvoiceProductionFromList('${escapeHtml(doc.reference)}')">Start production</button>`);
      }
    }
    if (doc.type === 'order') {
      if (String(doc.status || '').toUpperCase() === 'ARCHIVED') {
        actions.push(`<button type="button" onclick="manageAdminRecord('order', '${escapeHtml(doc.reference)}', 'restore')">Restore</button>`);
      } else {
        actions.push(`<button type="button" onclick="manageAdminRecord('order', '${escapeHtml(doc.reference)}', 'archive')">Archive order</button>`);
        if (!String(doc.parentReference || '').trim()) {
          actions.push(`<button type="button" onclick="manageAdminRecord('order', '${escapeHtml(doc.reference)}', 'delete')">Delete permanently</button>`);
        }
      }
    }
    if (doc.type === 'receipt') {
      actions.push(String(doc.status || '').toUpperCase() === 'VOID'
        ? `<button type="button" onclick="manageAdminRecord('receipt', '${escapeHtml(doc.reference)}', 'restore')">Restore receipt</button>`
        : `<button type="button" onclick="manageAdminRecord('receipt', '${escapeHtml(doc.reference)}', 'archive')">Void receipt</button>`);
    }
    const trackingLink = doc.trackingUrl
      ? `<div class="order-tracking-link-cell"><input type="text" aria-label="Order status link for ${escapeHtml(doc.reference)}" value="${escapeHtml(doc.trackingUrl)}" readonly onclick="this.select()"><button type="button" data-reference="${escapeHtml(doc.reference)}" onclick="copyOrderTrackingLink('${escapeHtml(doc.reference)}')">Copy</button></div>`
      : '<span class="order-tracking-link-empty">—</span>';
    return `<tr>
      <td data-label="Date">${doc.timestamp ? new Date(doc.timestamp).toLocaleDateString('en-GB') : ''}</td>
      <td data-label="Type"><span class="document-type-tag">${escapeHtml(doc.type)}</span></td>
      <td data-label="Reference">${escapeHtml(doc.reference)}</td>
      <td data-label="Client">${escapeHtml(doc.clientName || 'Valued Client')}</td>
      <td data-label="Total (Kshs)">${formatKshs(doc.total)}</td>
      <td data-label="Status"><span class="document-status-tag ${documentStatusClass(doc.status)}">${escapeHtml(doc.status || '')}</span></td>
      <td data-label="Order status link">${trackingLink}</td>
      <td data-label="Actions"><div class="documents-row-actions">${actions.join('')}</div></td>
    </tr>`;
  }).join('');
}

function viewDocumentFromList(type, reference) {
  const doc = allDocuments.find(entry => entry.type === type && entry.reference === reference);
  if (!doc) return;
  currentDocument = doc;
  openDocumentPreview();
}

async function manageAdminRecord(recordType, reference, operation) {
  if (!isStaff || !['order', 'receipt'].includes(recordType) || !reference || !['archive', 'restore', 'delete'].includes(operation)) return;
  let reason = '';
  if (recordType === 'receipt' && operation === 'archive') {
    reason = prompt(`Reason for voiding receipt ${reference}:`, '');
    if (reason === null) return;
    reason = reason.trim();
    if (!reason) {
      alert('Enter a reason before voiding this receipt.');
      return;
    }
  } else {
    const record = allDocuments.find(doc => doc.type === recordType && doc.reference === reference);
    const label = recordType === 'receipt' ? 'receipt (this reduces the invoice total paid)' : 'order (the customer tracking link will stop working)';
    const verb = operation === 'delete' ? 'Permanently delete' : operation === 'restore' ? 'Restore' : recordType === 'receipt' ? 'Void' : 'Archive';
    const detail = operation === 'archive' ? ` This ${label} record is retained and can be restored.` : '';
    if (!confirm(`${verb} ${recordType} ${reference}?${detail}`)) return;
  }
  try {
    const result = await postApi({ action: 'manage_admin_record', recordType, operation, reference, reason, staffPassword });
    if (result.status !== 'success') throw new Error(result.message || `The ${recordType} could not be updated.`);
    await loadDocumentsTracker(true);
    const productionPanel = document.getElementById('productionTabPanel');
    if (productionPanel && productionPanel.classList.contains('is-active')) await loadProductionQueue(true);
    alert(operation === 'archive'
      ? `${recordType === 'receipt' ? 'Receipt voided' : 'Order archived'}.`
      : operation === 'restore' ? `${recordType === 'receipt' ? 'Receipt restored' : 'Order restored'}.`
        : `${recordType} deleted.`);
  } catch (error) {
    console.error(`Updating ${recordType} record failed:`, error);
    alert(error.message || `The ${recordType} could not be updated. Please refresh and try again.`);
  }
}

async function convertQuoteToInvoiceFromList(quotationReference) {
  const doc = allDocuments.find(entry => entry.type === 'quotation' && entry.reference === quotationReference)
    || (currentDocument && currentDocument.type === 'quotation' && currentDocument.reference === quotationReference ? currentDocument : null);
  const clientName = prompt('Client name for this invoice:', doc ? doc.clientName : '') || (doc ? doc.clientName : 'Valued Client');
  const clientPhone = prompt('Client phone number:', doc ? doc.clientPhone : '') || (doc ? doc.clientPhone : '');
  const deliveryCost = Number(prompt('Delivery / shipping cost (Kshs), leave blank for none:', '0')) || 0;
  const extraCharges = deliveryCost > 0 ? [{ label: 'Delivery / shipping cost', amount: deliveryCost }] : [];
  const startProduction = confirm('Start production before payment? Choose OK for a trusted client who will pay on delivery.');
  try {
    const result = await postApi({ action: 'convert_quote_to_invoice', quotationReference, clientName, clientPhone, extraCharges, startProduction });
    if (result.status !== 'success') throw new Error(result.message || 'Invoice creation failed.');
    currentDocument = result.data;
    currentDocument.type = 'invoice';
    currentDocument.reference = result.reference;
    currentDocument.trackingUrl = result.trackingUrl || currentDocument.trackingUrl;
    currentDocument.expectedDeliveryDate = result.expectedDeliveryDate || currentDocument.expectedDeliveryDate;
    await loadDocumentsTracker();
    openDocumentPreview();
  } catch (error) {
    console.error('Quotation to invoice conversion failed:', error);
    alert(error.message || 'The quotation could not be converted to an invoice. Please try again.');
  }
}

async function startInvoiceProductionFromList(invoiceReference) {
  const invoice = allDocuments.find(doc => doc.type === 'invoice' && doc.reference === invoiceReference);
  if (!invoice || !confirm(`Start production for ${invoiceReference} before payment? The invoice balance will remain outstanding.`)) return;
  try {
    const result = await postApi({ action: 'start_invoice_production', invoiceReference, staffPassword });
    if (result.status !== 'success') throw new Error(result.message || 'Production could not be started.');
    await loadDocumentsTracker();
    const updatedInvoice = allDocuments.find(doc => doc.type === 'invoice' && doc.reference === invoiceReference);
    if (updatedInvoice) {
      updatedInvoice.trackingUrl = result.trackingUrl || updatedInvoice.trackingUrl;
      updatedInvoice.expectedDeliveryDate = result.expectedDeliveryDate || updatedInvoice.expectedDeliveryDate;
      currentDocument = updatedInvoice;
      openDocumentPreview();
    }
    alert(`${result.alreadyStarted ? 'Production is already running' : 'Production started'} as ${result.orderReference}. ${result.trackingUrl ? 'The WhatsApp message will include the order tracking link. Choose “Share via WhatsApp” to send it to the client.' : 'The invoice remains unpaid.'}`);
  } catch (error) {
    console.error('Starting invoice production failed:', error);
    alert(error.message || 'Production could not be started. Please refresh and try again.');
  }
}

async function startInvoiceProductionFromPreview() {
  if (!currentDocument || currentDocument.type !== 'invoice') return;
  const invoiceReference = currentDocument.reference;
  closeDocumentPreview();
  await startInvoiceProductionFromList(invoiceReference);
  const refreshedInvoice = allDocuments.find(doc => doc.type === 'invoice' && doc.reference === invoiceReference);
  if (refreshedInvoice) {
    currentDocument = refreshedInvoice;
    openDocumentPreview();
  }
}

async function confirmInvoicePaymentFromList(invoiceReference) {
  if (!isStaff) return;
  const invoice = allDocuments.find(entry => entry.type === 'invoice' && entry.reference === invoiceReference);
  const balance = Number(invoice?.balance ?? invoice?.total ?? 0);
  const paymentAmount = Number(prompt(`Payment amount (outstanding balance ${formatKshs(balance)}):`, balance.toFixed(2)));
  if (!Number.isFinite(paymentAmount) || paymentAmount <= 0) return;
  const paymentMethod = prompt('Payment method (cash, mpesa, or paybill):', 'cash');
  if (!paymentMethod) return;
  const paymentReference = prompt('Payment reference or transaction code (optional):', '') || '';
  try {
    const result = await postApi({ action: 'confirm_invoice_payment', invoiceReference, paymentAmount, paymentRequestId: crypto.randomUUID ? crypto.randomUUID() : `PAY-${Date.now()}-${Math.random().toString(36).slice(2)}`, paymentMethod, paymentReference, staffPassword });
    if (result.status !== 'success') throw new Error(result.message || 'Payment confirmation failed.');
    applyPaymentResult(result);
    currentDocument = result.data;
    currentDocument.type = 'receipt';
    currentDocument.reference = result.reference;
    currentDocument.trackingUrl = result.trackingUrl || '';
    currentDocument.expectedDeliveryDate = result.expectedDeliveryDate || '';
    openDocumentPreview();
  } catch (error) {
    console.error('Invoice payment confirmation failed:', error);
    alert(error.message || 'The payment could not be confirmed. Please try again.');
  }
}

async function generatePDF(docType, docRef) {
  if (!currentDocument || currentDocument.reference !== docRef) return;
  try {
    const surface = document.getElementById('documentRenderSurface');
    const canvas = await html2canvas(surface, { backgroundColor: '#ffffff', scale: 2, useCORS: true });
    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const width = 180;
    const height = canvas.height * width / canvas.width;
    pdf.addImage(canvas.toDataURL('image/jpeg', .95), 'JPEG', 15, 15, width, height);
    pdf.save(`Cavalry-${docType}-${docRef}.pdf`);
  } catch (error) {
    console.error('Document PDF generation failed:', error);
    alert('The document PDF could not be generated. Please try again.');
  }
}

async function generateJPEG(docType, docRef) {
  if (!currentDocument || currentDocument.reference !== docRef) return;
  try {
    const canvas = await html2canvas(document.getElementById('documentRenderSurface'), { backgroundColor: '#ffffff', scale: 2, useCORS: true });
    const link = document.createElement('a');
    link.download = `Cavalry-${docType}-${docRef}.jpg`;
    link.href = canvas.toDataURL('image/jpeg', .95);
    link.click();
  } catch (error) {
    console.error('Document JPEG generation failed:', error);
    alert('The document JPEG could not be generated. Please try again.');
  }
}

async function shareDocumentViaWhatsApp() {
  if (!currentDocument) return;
  const type = String(currentDocument.type || 'document').toLowerCase();
  const status = String(currentDocument.status || 'PENDING').toUpperCase();
  if (type === 'receipt' && status === 'VOID') {
    alert('A voided receipt cannot be shared as a payment confirmation.');
    return;
  }
  const isCompletedOrder = type === 'delivery' || (type === 'order' && status === 'COMPLETED');
  const requiresProduction = Boolean(currentDocument.requiresProduction) || (currentDocument.items || []).some(isProductionBookItem);
  const expectedDelivery = formatOrderDeliveryDate(currentDocument.expectedDeliveryDate);
  const invoiceTotal = Number(currentDocument.total || 0);
  const amountPaid = Number(currentDocument.amountPaid || 0);
  const invoiceBalance = Number(currentDocument.balance ?? (
    status === 'PAID' ? 0 : Math.max(0, invoiceTotal - amountPaid)
  ));
  const hasInvoiceBalance = type === 'invoice' && Number.isFinite(invoiceBalance) && invoiceBalance > 0;
  const shareButton = document.getElementById('shareDocumentViaWhatsAppButton');
  const shareFollowup = document.getElementById('documentShareFollowup');
  const shareStatus = document.getElementById('documentShareStatus');
  const sharePreparedButton = document.getElementById('sharePreparedDocumentButton');
  const fallbackLink = document.getElementById('openWhatsAppFallbackLink');
  pendingWhatsAppShare = null;
  shareButton.disabled = true;
  shareFollowup.hidden = false;
  shareStatus.className = 'checkout-status';
  shareStatus.textContent = 'Preparing the document image and WhatsApp message…';
  sharePreparedButton.hidden = true;
  fallbackLink.hidden = true;
  let paymentLink = '';
  if (hasInvoiceBalance) {
    try {
      const link = await createInvoicePaymentLink(currentDocument.reference);
      paymentLink = link.url;
    } catch (error) {
      console.error('Invoice payment link creation failed:', error);
      shareStatus.className = 'checkout-status is-error';
      shareStatus.textContent = error.message || 'The invoice payment link could not be created. Please try again.';
      shareButton.disabled = false;
      return;
    }
  }
  const trackingNote = currentDocument.trackingUrl && ['invoice', 'receipt'].includes(type)
    ? `\n\n${expectedDelivery ? `Expected delivery: ${expectedDelivery}\n\n` : ''}*Click to track order status:*\n${currentDocument.trackingUrl}`
    : '';
  const items = (currentDocument.items || []).map((item, index) => `${index + 1}. ${item.quantity} x ${item.title} - Kshs. ${Number(item.total || 0).toFixed(2)}`).join('\n');
  let note = '';
  if (hasInvoiceBalance) {
    note = `\n\nInvoice total: ${formatKshs(invoiceTotal)}\nPaid to date: ${formatKshs(amountPaid)}\n*Balance due: ${formatKshs(invoiceBalance)}*\n\n*Click to pay Balance:*\n${paymentLink}${requiresProduction ? '\nProduction begins after receipt of payment.' : ''}`;
  } else if (type === 'receipt') {
    const receiptAmountPaid = Number(currentDocument.paymentAmount ?? currentDocument.total ?? 0);
    const balance = Number(currentDocument.balance || 0);
    const paymentSummary = `Payment received: ${formatKshs(receiptAmountPaid)}. Cumulative paid: ${formatKshs(currentDocument.cumulativePaid || receiptAmountPaid)}. Balance: ${formatKshs(balance)}.`;
    note = currentDocument.orderCompleted
      ? `\n\n${paymentSummary} It was a pleasure doing business with you.`
      : requiresProduction
        ? `\n\n${paymentSummary}\nYour order has been placed and production begins.`
        : `\n\n${paymentSummary} Thank you for your business.`;
  }
  note += trackingNote;
  const message = isCompletedOrder
    ? 'Your order is complete and ready for collection, It was a pleasure doing business with you..'
    : `*CAVALRY PUBLISHERS ${type.toUpperCase()}*\nReference: ${currentDocument.reference}\nStatus: ${status}\nClient: ${currentDocument.clientName || 'Valued Client'}\n\n${items}\n\n*TOTAL: Kshs. ${Number(currentDocument.total || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}*${note}`;

  const documentKey = getDocumentImageKey(currentDocument);
  const fileName = `Cavalry-${type}-${currentDocument.reference}.jpg`;
  let blob = preparedDocumentImageKey === documentKey ? preparedDocumentImage : null;
  try {
    if (!blob && preparedDocumentImageKey === documentKey) blob = await preparedDocumentImagePromise;
    if (!blob) {
      const canvas = await html2canvas(document.getElementById('documentRenderSurface'), {
        backgroundColor: '#ffffff', scale: 1.5, useCORS: true, logging: false
      });
      blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .88));
    }
    if (!blob) throw new Error('The document image could not be created.');
    const file = new File([blob], fileName, { type: 'image/jpeg' });
    let canShareFile = false;
    if (navigator.share && navigator.canShare) {
      try {
        canShareFile = navigator.canShare({ files: [file] });
      } catch (error) {
        console.warn('Browser file-sharing capability check failed:', error);
      }
    }
    pendingWhatsAppShare = {
      file,
      message,
      title: `Cavalry Publishers ${type}`,
      canShareFile
    };
    fallbackLink.href = `https://wa.me/${COMPANY_WHATSAPP}?text=${encodeURIComponent(message)}`;
    if (canShareFile) {
      shareStatus.className = 'checkout-status is-success';
      shareStatus.textContent = 'The JPEG and message are ready. Tap below to open the share sheet and choose WhatsApp.';
      sharePreparedButton.hidden = false;
    } else {
      shareStatus.className = 'checkout-status';
      shareStatus.textContent = 'This browser cannot attach image files automatically. Download the JPEG, then attach it in WhatsApp.';
      fallbackLink.hidden = false;
    }
  } catch (error) {
    console.error('WhatsApp document preparation failed:', error);
    shareStatus.className = 'checkout-status is-error';
    shareStatus.textContent = error.message || 'The document image and message could not be prepared. Please try again.';
  } finally {
    shareButton.disabled = false;
  }
}

function sharePreparedDocumentViaWhatsApp() {
  const pendingShare = pendingWhatsAppShare;
  if (!pendingShare || !pendingShare.canShareFile || !navigator.share) return;
  const shareButton = document.getElementById('sharePreparedDocumentButton');
  const shareStatus = document.getElementById('documentShareStatus');
  const fallbackLink = document.getElementById('openWhatsAppFallbackLink');
  let sharePromise;
  shareButton.disabled = true;
  try {
    sharePromise = navigator.share({
      files: [pendingShare.file],
      text: pendingShare.message,
      title: pendingShare.title
    });
  } catch (error) {
    shareButton.disabled = false;
    shareStatus.className = 'checkout-status is-error';
    shareStatus.textContent = 'The JPEG could not be shared. Download it and attach it in WhatsApp.';
    fallbackLink.hidden = false;
    return;
  }
  Promise.resolve(sharePromise).then(() => {
    if (pendingWhatsAppShare !== pendingShare) return;
    pendingWhatsAppShare = null;
    shareButton.hidden = true;
    shareStatus.className = 'checkout-status is-success';
    shareStatus.textContent = 'The document was shared.';
  }).catch(error => {
    if (pendingWhatsAppShare !== pendingShare) return;
    shareButton.disabled = false;
    if (error.name === 'AbortError') {
      shareStatus.className = 'checkout-status';
      shareStatus.textContent = 'Sharing was canceled. Your JPEG is still ready to share.';
      return;
    }
    console.error('Native document sharing failed:', error);
    shareStatus.className = 'checkout-status is-error';
    shareStatus.textContent = 'The JPEG could not be shared automatically. Download it and attach it in WhatsApp.';
    fallbackLink.hidden = false;
  });
}

function updateCartFab() {
  const itemCount = cart.reduce((total, item) => total + item.quantity, 0);
  const fab = document.getElementById('cartFab');
  fab.classList.toggle('is-empty', itemCount === 0);
  document.getElementById('cartBadge').textContent = itemCount;
  document.getElementById('cartFabLabel').textContent = itemCount === 0 ? 'Cart empty' : `${itemCount} ${itemCount === 1 ? 'item' : 'items'}`;
  fab.setAttribute('aria-label', itemCount === 0 ? 'Open empty quotation cart' : `Open quotation cart with ${itemCount} ${itemCount === 1 ? 'item' : 'items'}`);
}

function renderCart() {
  saveCartDraft();
  const container = document.getElementById('cartItems');
  if (cart.length === 0) { 
    container.innerHTML = '<div class="empty-state">Add a book to begin your quote.</div>'; 
    document.getElementById('cartSubtotal').innerText = 'Kshs 0.00'; 
    document.getElementById('cartTotal').innerText = 'Kshs 0.00'; 
    document.getElementById('minimumOrderNote').style.display = 'none';
    updateCartFab();
    return; 
  }

  let html = '';
  let subtotal = 0;

  cart.forEach(item => {
    const productionMode = getProductionMode(item);
    const unitPrice = getUnitPrice(item);
    const itemTotal = unitPrice * item.quantity;
    subtotal += itemTotal;

    const priceLabel = item.pricePending
      ? 'Calculating backend price...'
      : `${productionMode === 'mass' ? 'Mass production @' : 'Sample production @'} Kshs. ${unitPrice.toFixed(2)}${item.hasSpecialPrice && productionMode === 'sample' ? ' <span class="custom-price-tag">Special price</span>' : ''}`;
    const massBreakdown = productionMode === 'mass' && item.massCalculation
      ? `<div style="color:var(--muted); font-size:.7rem; margin-top:3px;">Cover Kshs. ${item.massCalculation.coverUnitCost.toFixed(2)} + inserts Kshs. ${item.massCalculation.insertsUnitCost.toFixed(2)} / copy</div>`
      : '';

    html += `
      <div class="cart-item">
        <div>
          <div class="cart-item-title">${escapeHtml(item.title)}</div>
          <div class="price-row" style="color:var(--muted); font-size:.75rem;"><span>${priceLabel}</span></div>
          ${massBreakdown}
          <div class="production-mode" role="group" aria-label="Production mode for ${escapeHtml(item.title)}">
            <button type="button" class="production-mode-button ${productionMode === 'mass' ? 'is-active' : ''}" onclick="setProductionMode(${item.id}, 'mass')">Mass</button>
            <button type="button" class="production-mode-button ${productionMode === 'sample' ? 'is-active' : ''}" onclick="setProductionMode(${item.id}, 'sample')">Sample</button>
          </div>
          
          <select class="size-select" onchange="updateSize(${item.id}, this.value)">
            <option value="1" ${item.selectedSizeCode === "1" ? "selected" : ""}>A5 Size</option>
            <option value="2" ${item.selectedSizeCode === "2" ? "selected" : ""}>A4 Size</option>
            <option value="3" ${item.selectedSizeCode === "3" ? "selected" : ""}>A6 Size</option>
          </select>
        </div>
        <div style="text-align:right;">
          <div class="cart-controls">
            <input type="number" class="qty-input" min="1" value="${item.quantity}" onchange="updateQty(${item.id}, this.value)">
            <button class="remove-btn" onclick="removeFromCart(${item.id})">&times;</button>
          </div>
          <div style="font-weight:700; font-size:.82rem; margin-top:6px;">Kshs. ${itemTotal.toLocaleString('en-US', {minimumFractionDigits:2})}</div>
        </div>
      </div>
    `;
  });

  const discount = getDiscountValue();
  const { total, minimumApplied } = computeOrderTotals(subtotal, discount);

  container.innerHTML = html;
  document.getElementById('cartSubtotal').innerText = 'Kshs ' + subtotal.toLocaleString('en-US', {minimumFractionDigits: 2});
  document.getElementById('cartTotal').innerText = 'Kshs ' + total.toLocaleString('en-US', {minimumFractionDigits: 2});
  const minimumNote = document.getElementById('minimumOrderNote');
  minimumNote.style.display = minimumApplied ? 'block' : 'none';
  minimumNote.textContent = minimumApplied ? `Minimum order amount of Kshs ${MINIMUM_ORDER_AMOUNT.toFixed(2)} applies to this quote.` : '';
  updateCartFab();
}

function printQuotation() {
  if (!cart.length) { alert('Add at least one book to your quote first.'); return; }

  const { clientName: client, clientPhone: phone } = getCurrentOrderSnapshot();
  const discount = getDiscountValue();
  const subtotal = cart.reduce((sum, item) => sum + (getUnitPrice(item) * item.quantity), 0);
  const { total, minimumApplied } = computeOrderTotals(subtotal, discount);

  document.getElementById('printQuoteSerial').textContent = `Quote ${quotationNumber}`;
  document.getElementById('printQuoteDate').textContent = `Issued ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}`;
  document.getElementById('printQuoteNumber').textContent = quotationNumber;
  document.getElementById('printClientName').textContent = client;
  document.getElementById('printClientPhone').textContent = phone || 'Phone not provided';
  document.getElementById('printQuoteItems').innerHTML = cart.map((item, index) => {
    const unitPrice = getUnitPrice(item);
    const itemTotal = unitPrice * item.quantity;
    const sizeLabel = SIZE_LABELS[String(item.selectedSizeCode)] || 'Standard';
    return `<tr><td>${index + 1}</td><td><div class="print-item-title">${escapeHtml(item.title)}</div><div class="print-item-detail">${sizeLabel} · ${item.pages} pages${item.author ? ` · ${escapeHtml(item.author)}` : ''}</div></td><td>${item.quantity}</td><td>Kshs. ${unitPrice.toLocaleString('en-US', { minimumFractionDigits: 2 })}</td><td>Kshs. ${itemTotal.toLocaleString('en-US', { minimumFractionDigits: 2 })}</td></tr>`;
  }).join('');
  document.getElementById('printSubtotal').textContent = `Kshs. ${subtotal.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  document.getElementById('printDiscount').textContent = `Kshs. ${discount.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  document.getElementById('printTotal').textContent = `Kshs. ${total.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  document.getElementById('printMinimumNote').style.display = minimumApplied ? 'flex' : 'none';
  window.print();
}

async function downloadQuotation(format) {
  if (!cart.length) { alert('Add at least one book to your quote first.'); return; }
  printQuotationContent();
  const quote = document.getElementById('printQuote');
  const previousDisplay = quote.style.display;
  const previousPosition = quote.style.position;
  const previousLeft = quote.style.left;
  quote.style.display = 'block';
  quote.style.position = 'absolute';
  quote.style.left = '-10000px';
  quote.classList.add('export-surface');
  try {
    const canvas = await html2canvas(quote, {
      backgroundColor: '#ffffff',
      scale: 2,
      useCORS: true,
      onclone: clonedDocument => {
        const clonedLogo = clonedDocument.querySelector('.print-quote-logo');
        const clonedFallback = clonedDocument.querySelector('.print-logo-fallback');
        if (clonedLogo && clonedFallback && (!clonedLogo.complete || !clonedLogo.naturalWidth)) {
          clonedLogo.style.display = 'none';
          clonedFallback.style.display = 'block';
        }
      }
    });
    const safeName = `Cavalry-Quotation-${quotationNumber}`;
    const outputWidth = 794;
    const outputHeight = 1123;
    const horizontalMargin = 48;
    const verticalMargin = 96;
    const innerWidth = outputWidth - (horizontalMargin * 2);
    const innerHeight = outputHeight - (verticalMargin * 2);
    const scale = Math.min(innerWidth / canvas.width, innerHeight / canvas.height);
    const renderedWidth = canvas.width * scale;
    const renderedHeight = canvas.height * scale;
    if (format === 'jpeg') {
      const output = document.createElement('canvas');
      output.width = outputWidth;
      output.height = outputHeight;
      const context = output.getContext('2d');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, outputWidth, outputHeight);
      context.drawImage(canvas, horizontalMargin + ((innerWidth - renderedWidth) / 2), verticalMargin, renderedWidth, renderedHeight);
      const link = document.createElement('a');
      link.download = `${safeName}.jpg`;
      link.href = output.toDataURL('image/jpeg', .94);
      link.click();
    } else {
      const { jsPDF } = window.jspdf;
      const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
      const horizontalMarginMm = 12.7;
      const verticalMarginMm = 25.4;
      const innerWidthMm = 184.6;
      const innerHeightMm = 246.2;
      const imageWidthMm = Math.min(innerWidthMm, (canvas.width * innerHeightMm) / canvas.height);
      const imageHeightMm = (canvas.height * imageWidthMm) / canvas.width;
      const imageX = horizontalMarginMm + ((innerWidthMm - imageWidthMm) / 2);
      pdf.addImage(canvas.toDataURL('image/jpeg', .95), 'JPEG', imageX, verticalMarginMm, imageWidthMm, imageHeightMm);
      pdf.save(`${safeName}.pdf`);
    }
  } catch (error) {
    console.error('Quotation download failed:', error);
    alert('The quotation could not be downloaded. Please try again.');
  } finally {
    quote.style.display = previousDisplay;
    quote.style.position = previousPosition;
    quote.style.left = previousLeft;
    quote.classList.remove('export-surface');
  }
}

function printQuotationContent() {
  const { clientName: client, clientPhone: phone } = getCurrentOrderSnapshot();
  const discount = getDiscountValue();
  const subtotal = cart.reduce((sum, item) => sum + (getUnitPrice(item) * item.quantity), 0);
  const { total, minimumApplied } = computeOrderTotals(subtotal, discount);
  document.getElementById('printQuoteSerial').textContent = `Quote ${quotationNumber}`;
  document.getElementById('printQuoteDate').textContent = `Issued ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}`;
  document.getElementById('printQuoteNumber').textContent = quotationNumber;
  document.getElementById('printClientName').textContent = client;
  document.getElementById('printClientPhone').textContent = phone || 'Phone not provided';
  document.getElementById('printQuoteItems').innerHTML = cart.map((item, index) => {
    const unitPrice = getUnitPrice(item);
    const itemTotal = unitPrice * item.quantity;
    const sizeLabel = SIZE_LABELS[String(item.selectedSizeCode)] || 'Standard';
    return `<tr><td>${index + 1}</td><td><div class="print-item-title">${escapeHtml(item.title)}</div><div class="print-item-detail">${sizeLabel} · ${item.pages} pages${item.author ? ` · ${escapeHtml(item.author)}` : ''}</div></td><td>${item.quantity}</td><td>Kshs. ${unitPrice.toLocaleString('en-US', { minimumFractionDigits: 2 })}</td><td>Kshs. ${itemTotal.toLocaleString('en-US', { minimumFractionDigits: 2 })}</td></tr>`;
  }).join('');
  document.getElementById('printSubtotal').textContent = `Kshs. ${subtotal.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  document.getElementById('printDiscount').textContent = `Kshs. ${discount.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  document.getElementById('printTotal').textContent = `Kshs. ${total.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  document.getElementById('printMinimumNote').style.display = minimumApplied ? 'flex' : 'none';
}

function shareOnWhatsApp() {
  if (!cart.length) { alert('Add at least one book to your quote first.'); return; }
  
  const { clientName: client, clientPhone: phoneInput } = getCurrentOrderSnapshot();
  const discount = getDiscountValue();
  
  const subtotal = cart.reduce((sum, item) => sum + (getUnitPrice(item) * item.quantity), 0);
  const { total: finalTotal, minimumApplied } = computeOrderTotals(subtotal, discount);

  const today = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

  // Format book list
  const itemBlocks = cart.map((item, index) => {
    const sizeLabel = SIZE_LABELS[String(item.selectedSizeCode)] || "Standard";
    const unitPrice = getUnitPrice(item);
    const lineTotal = unitPrice * item.quantity;
    return `(${index + 1}). ${item.quantity} copies of "${item.title}"\n` +
           `     ${sizeLabel} | @ Kshs. ${unitPrice.toFixed(2)}\n` +
           `     Total: Kshs. ${lineTotal.toLocaleString('en-US', {minimumFractionDigits: 2})}`;
  });

  // Short summary for Google Sheet logging
  const itemsSummary = cart.map(i => `${i.quantity}x ${i.title} (${SIZE_LABELS[String(i.selectedSizeCode)] || 'Standard'})`).join('; ');

  // 1. Silent Background Call to Apps Script to save in 'quotes_log'
  fetch(API_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({
      action: "log_quote",
      clientName: client,
      clientPhone: phoneInput,
      itemsSummary: itemsSummary,
      subtotal: subtotal,
      discount: discount,
      total: finalTotal,
      quotationNumber: quotationNumber
    })
  });

  // 2. Open WhatsApp link
  const message = 
`*CAVALRY PUBLISHERS*
Quotation: ${quotationNumber}
Date: ${today}

Hello ${client}, Thank you for your enquiry.
Find your quotation below:

${itemBlocks.join('\n\n')}

----------------------------------
Subtotal: Kshs. ${subtotal.toLocaleString('en-US', {minimumFractionDigits: 2})}
Discount: Kshs. ${discount.toLocaleString('en-US', {minimumFractionDigits: 2})}${minimumApplied ? `\nMinimum order amount of Kshs. ${MINIMUM_ORDER_AMOUNT.toFixed(2)} applied` : ''}
*TOTAL QUOTATION: Kshs. ${finalTotal.toLocaleString('en-US', {minimumFractionDigits: 2})}*
----------------------------------

*NOTE:*
- PRODUCTION BEGINS AFTER RECEIPT OF PAYMENT
- DELIVERY WITHIN 2 WORKING DAYS

*Payment Till No: 5675635*`;

  let targetPhone = COMPANY_WHATSAPP;
  if (phoneInput) {
    let digits = phoneInput.replace(/\D/g, '');
    if (digits.startsWith('0')) digits = '254' + digits.substring(1);
    if (digits.length >= 10) targetPhone = digits;
  }

  window.open(`https://wa.me/${targetPhone}?text=${encodeURIComponent(message)}`, '_blank');
}

function openCustomModal() {
  const modal = document.getElementById('customModal');
  modal.style.display = 'flex';
  customBookQuoteDraft = null;
  customBookCoverRenderVersion += 1;
  customBookPdf = null;
  customBookCoverDataUrl = '';
  document.getElementById('pdfUpload').value = '';
  document.getElementById('customCoverControls').hidden = true;
  document.getElementById('customCoverPreview').hidden = true;
  document.getElementById('customCoverPreview').removeAttribute('src');
  document.getElementById('customCoverStatus').textContent = '';
  document.getElementById('customQuoteResult').hidden = true;
  document.getElementById('customQuoteStatus').textContent = '';
  const applyButton = document.getElementById('customApplyChoicesButton');
  applyButton.textContent = 'Apply choices';
  applyButton.onclick = applyCustomBookChoices;
  applyButton.disabled = false;
  document.getElementById('customTitle').focus();
}

function closeCustomModal() { document.getElementById('customModal').style.display = 'none'; }

document.getElementById('customModal').addEventListener('click', event => {
  if (event.target.id === 'customModal') closeCustomModal();
});
document.getElementById('staffLoginModal').addEventListener('click', event => {
  if (event.target.id === 'staffLoginModal') closeStaffLoginModal();
});
document.getElementById('invoiceModal').addEventListener('click', event => {
  if (event.target.id === 'invoiceModal') closeInvoiceModal();
});
document.getElementById('paymentModal').addEventListener('click', event => {
  if (event.target.id === 'paymentModal') closePaymentModal();
});
document.getElementById('documentPreviewModal').addEventListener('click', event => {
  if (event.target.id === 'documentPreviewModal') closeDocumentPreview();
});
document.getElementById('bookDetailModal').addEventListener('click', event => {
  if (event.target.id === 'bookDetailModal') closeBookDetails();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !document.getElementById('bookCoverZoomModal').hidden) {
    closeBookCoverZoom();
    return;
  }
  if (event.key === 'Escape') closeCustomModal();
  if (event.key === 'Escape') closeStaffLoginModal();
  if (event.key === 'Escape') closeInvoiceModal();
  if (event.key === 'Escape') closePaymentModal();
  if (event.key === 'Escape') closeDocumentPreview();
  if (event.key === 'Escape') closeCart();
  if (event.key === 'Escape') closeBookDetails();
});

async function handlePdfUpload(input) {
  const file = input.files[0];
  if (!file) return;
  customBookCoverRenderVersion += 1;
  customBookPdf = null;
  customBookCoverDataUrl = '';
  document.getElementById('customCoverControls').hidden = true;
  document.getElementById('customCoverPreview').hidden = true;
  document.getElementById('customCoverStatus').textContent = '';
  if (!document.getElementById('customTitle').value) {
    document.getElementById('customTitle').value = file.name.replace(/\.pdf$/i, '');
  }
  const pagesField = document.getElementById('customPages');
  pagesField.value = '';
  pagesField.placeholder = 'Reading PDF...';
  try {
    if (!window.pdfjsLib) throw new Error('PDF reader library is unavailable.');
    const fileData = new Uint8Array(await file.arrayBuffer());
    const loadingTask = pdfjsLib.getDocument({ data: fileData });
    const pdf = await loadingTask.promise;
    customBookPdf = pdf;
    pagesField.value = pdf.numPages;
    pagesField.placeholder = '';
    const coverPage = document.getElementById('customCoverPage');
    coverPage.min = '1';
    coverPage.max = String(pdf.numPages);
    coverPage.value = '1';
    document.getElementById('customCoverControls').hidden = false;
    await renderCustomBookCoverPage();
  } catch (error) {
    console.error('PDF page detection failed:', error);
    customBookPdf = null;
    customBookCoverDataUrl = '';
    pagesField.placeholder = 'Enter pages manually';
    alert('The PDF pages could not be detected. Please enter the total pages manually.');
  }
}

async function renderCustomBookCoverPage() {
  if (!customBookPdf) return;
  const pageInput = document.getElementById('customCoverPage');
  const pageNumber = Number(pageInput.value);
  const status = document.getElementById('customCoverStatus');
  const preview = document.getElementById('customCoverPreview');
  const renderVersion = ++customBookCoverRenderVersion;
  customBookCoverDataUrl = '';
  preview.hidden = true;
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > customBookPdf.numPages) {
    status.textContent = `Choose a page from 1 to ${customBookPdf.numPages}.`;
    return;
  }
  status.textContent = `Preparing thumbnail from page ${pageNumber}...`;
  try {
    const dataUrl = await renderPdfPageThumbnail(customBookPdf, pageNumber);
    if (renderVersion !== customBookCoverRenderVersion) return;
    customBookCoverDataUrl = dataUrl;
    preview.src = dataUrl;
    preview.hidden = false;
    status.textContent = `Thumbnail ready from page ${pageNumber}. This page is optional; the catalogue will use it when the book is saved.`;
  } catch (error) {
    if (renderVersion !== customBookCoverRenderVersion) return;
    status.textContent = error.message || 'The selected PDF page could not be rendered.';
  }
}

async function renderPdfPageThumbnail(pdf, pageNumber) {
  const page = await pdf.getPage(pageNumber);
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = Math.min(1, 600 / Math.max(baseViewport.width, baseViewport.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
  if (dataUrl.length > 400000) throw new Error('This page creates a thumbnail that is too large. Choose a simpler page.');
  return dataUrl;
}

async function submitCustomBook() {
  const payload = {
    title: document.getElementById('customTitle').value.trim(),
    author: document.getElementById('customAuthor').value.trim(),
    pages: parseInt(document.getElementById('customPages').value, 10),
    colorPages: parseInt(document.getElementById('customColorPages').value, 10) || 0,
    sizeCode: document.getElementById('customSize').value
  };

  if (!payload.title || !Number.isInteger(payload.pages) || payload.pages < 1 || payload.colorPages > payload.pages) {
    alert('Enter a title, a valid page count, and colour pages no greater than total pages.');
    return;
  }

  const button = document.getElementById('customCalculateButton');
  const status = document.getElementById('customQuoteStatus');
  button.disabled = true;
  button.textContent = 'Calculating...';
  status.textContent = '';
  try {
    const result = await postApi({ action: 'calculate_cost', pages: payload.pages, colorPages: payload.colorPages, sizeCode: payload.sizeCode });
    const unitCost = Number(result.unitCost ?? result.cost ?? result.data?.unitCost);
    if (result.status !== 'success' || !Number.isFinite(unitCost)) throw new Error(result.message || 'A valid price was not returned.');
    customBookQuoteDraft = {
      ...payload,
      id: -Date.now(),
      sizeLabel: SIZE_LABELS[String(payload.sizeCode)] || 'Standard',
      coverUrl: customBookCoverDataUrl,
      unitCost,
      calculatedUnitCost: unitCost,
      activeUnitCost: unitCost,
      hasSpecialPrice: false
    };
    document.getElementById('customQuoteUnitPrice').textContent = formatKshs(unitCost);
    document.getElementById('customSaveToCatalogue').checked = false;
    document.getElementById('customAddToQuote').checked = false;
    document.getElementById('customQuoteResult').hidden = false;
    status.textContent = 'Choose whether to add this book to the catalogue, the current quote, or both.';
  } catch (error) {
    console.error('Custom book price calculation failed:', error);
    status.textContent = error.message || 'Could not calculate this book. Please try again.';
  } finally {
    button.disabled = false;
    button.textContent = 'Calculate price';
  }
}

async function applyCustomBookChoices() {
  if (!customBookQuoteDraft) return;
  const saveToCatalogue = document.getElementById('customSaveToCatalogue').checked;
  const addToQuote = document.getElementById('customAddToQuote').checked;
  const status = document.getElementById('customQuoteStatus');
  const button = document.getElementById('customApplyChoicesButton');
  const messages = [];

  if (!saveToCatalogue && !addToQuote) {
    status.textContent = 'Price calculated only. This book was not saved or added to the quote.';
    return;
  }

  const draft = customBookQuoteDraft;
  let bookForQuote = draft;
  button.disabled = true;
  status.textContent = 'Applying your choices...';

  if (saveToCatalogue) {
    try {
      if (customBookCoverDataUrl && !isStaff) {
        throw new Error('Staff login is required to save a PDF thumbnail to the catalogue.');
      }
      const result = await postApi({
        action: 'add_book',
        title: draft.title,
        author: draft.author,
        pages: draft.pages,
        colorPages: draft.colorPages,
        sizeCode: draft.sizeCode,
        coverDataUrl: customBookCoverDataUrl,
        staffPassword
      });
      if (result.status === 'success') {
        const existingIndex = catalog.findIndex(book => String(book.title).toLowerCase() === draft.title.toLowerCase());
        if (existingIndex >= 0) catalog[existingIndex] = result.book;
        else catalog.push(result.book);
        rawCatalog = catalog;
        displayBooks(catalog);
        bookForQuote = result.book;
        messages.push('Added to the catalogue.');
      } else if (result.status === 'exists') {
        bookForQuote = catalog.find(book => String(book.title).toLowerCase() === draft.title.toLowerCase()) || draft;
        messages.push('That title is already in the catalogue.');
      } else {
        throw new Error(result.message || 'Could not save this book to the catalogue.');
      }
    } catch (error) {
      messages.push(`Catalogue save failed: ${error.message}`);
    }
  }

  if (addToQuote) {
    if (saveToCatalogue && bookForQuote.id !== draft.id) {
      addToCart(bookForQuote.id);
    } else {
      cart.push({ ...draft, selectedSizeCode: String(draft.sizeCode), productionMode: 'sample', quantity: 1 });
      renderCart();
    }
    messages.push('Added to the current quote.');
  } else if (!saveToCatalogue) {
    messages.push('Not saved to catalogue.');
  }

  status.textContent = messages.join(' ');
  customBookQuoteDraft = null;
  button.disabled = false;
  button.textContent = 'Done';
  button.onclick = closeCustomModal;
}

function escapeHtml(str) { return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

if ('serviceWorker' in navigator && location.protocol !== 'file:' && !IS_ADMIN_PORTAL) {
  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      console.log('SW registered:', reg.scope);
    } catch (error) {
      console.warn('Service worker registration failed:', error);
    }
  });
}
