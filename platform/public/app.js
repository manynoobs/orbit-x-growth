'use strict';
const $ = (s) => document.querySelector(s);
const PAGE_TITLES = {
  home: '控制台',
  queue: '待發佇列',
  accounts: '多帳號管理',
  library: '爆文原帖庫',
};
const statuses = {
  sent: 'X 已發出',
  scheduled: '已排進 Buffer',
  waiting: '準備送進 Buffer',
  sending: '傳送中',
  dispatching: '傳送中',
  ready: 'AI 已寫好',
  approved: 'AI 已寫好',
  held: '已暫存',
  review: 'AI 產稿中',
  failed: '未完成',
  excluded: '已移除',
};

let state = { accounts: [], workflows: [], items: [], runs: [], settings: {} };
let page = 'home';
let accountFilter = 'all';
let queueTab = 'scheduled';
let aiStatus = null;
let channels = [];
let bufferConnections = [];
let channelsLoaded = false;
let toastTimer = null;
const libraryState = { query: '', offset: 0, limit: 20, rows: [], total: 0, loading: false, loaded: false, error: '', seq: 0, timer: null };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function safeUrl(s) { try { const u = new URL(s); return ['http:', 'https:'].includes(u.protocol) ? esc(u.href) : ''; } catch { return ''; } }
const extLink = (href, text) => safeUrl(href) ? `<a href="${safeUrl(href)}" target="_blank" rel="noopener noreferrer">${esc(text)} ↗</a>` : '';
const stamp = (v) => { const d = new Date(v); return v && !isNaN(d) ? new Intl.DateTimeFormat('zh-HK', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d) : '—'; };

const isPublisher = (a) => a && !a.archived && a.role !== 'reader';
const isPostingFlow = (w) => {
  if (!w) return false;
  const t = w.type || w.id;
  return t === 'buffer-hourly' || w.templateId === 'buffer-hourly' || t === 'promo';
};
const isPromoFlow = (w) => !!w && (w.type || w.id) === 'promo';
const flowBadgeLabel = (w) => isPromoFlow(w) ? 'ButtonClaude 推廣' : '藍 V 交友爆文';
const workflowSupportsRunNow = (w) => !!(w && w.schedulerOwner === 'platform' && w.enabled && !w.paused && !['buffer-hourly', 'buffer-other', 'social30'].includes(w.type || w.id));
const publisherAccounts = () => state.accounts.filter(isPublisher);
const postingFlows = () => state.workflows.filter((w) => isPostingFlow(w) && isPublisher(accountFor(w.accountId)));
const accountFor = (id) => state.accounts.find((a) => a.id === id);
const handleOf = (id) => { const a = accountFor(id); return a?.handle ? '@' + a.handle.replace(/^@/, '') : '未命名'; };
const filteredFlows = () => postingFlows().filter((w) => accountFilter === 'all' || w.accountId === accountFilter);
const filteredPosts = () => state.items.filter((i) => (!i.kind || i.kind === 'post') && isPostingFlow(state.workflows.find((w) => w.id === i.workflowId)) && (accountFilter === 'all' || i.accountId === accountFilter));

function speedLabel(minutes) {
  const m = Number(minutes) || 120;
  if (m <= 60) return '極速衝量';
  if (m <= 135) return '黃金平衡';
  return '穩健自然';
}

function computePeakSlots(dailyLimit, startHour, endHour) {
  const limit = Math.max(1, Math.min(15, Number(dailyLimit) || 5));
  const start = Math.max(0, Math.min(23, Number(startHour) ?? 8));
  const end = Math.max(start, Math.min(23, Number(endHour) ?? 23));
  if (limit === 5 && start <= 9 && end >= 22) return ['09:15', '12:20', '17:45', '20:20', '22:15'];
  const minuteStops = [15, 20, 45, 25, 10, 35, 50, 20, 40, 15, 30, 45, 10, 25, 40];
  if (limit === 1) {
    const mid = Math.round((start + end) / 2);
    return [String(mid).padStart(2, '0') + ':20'];
  }
  const spanMinutes = Math.max(60, (end - start) * 60);
  const step = spanMinutes / (limit - 1);
  const seen = new Set();
  const slots = [];
  for (let i = 0; i < limit; i++) {
    let total = Math.round(start * 60 + 15 + step * i);
    total = Math.min(end * 60 + 45, Math.max(start * 60, total));
    let h = Math.floor(total / 60);
    let m = (total % 60);
    if (i > 0 && i < limit - 1) m = minuteStops[i % minuteStops.length];
    if (h > end) { h = end; m = 30; }
    let slot = String(h).padStart(2, '0') + ':' + String(Math.min(55, m)).padStart(2, '0');
    while (seen.has(slot) && m < 58) { m += 2; slot = String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0'); }
    seen.add(slot);
    slots.push(slot);
  }
  return slots.sort();
}

function textStats(text) {
  const v = String(text || '');
  const tags = new Set([...v.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((m) => m[1].toLowerCase()));
  return `${v.length} 字 · ${tags.size} 個 #標籤`;
}

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}
function showError(msg) { const el = $('#error'); el.textContent = msg || ''; el.hidden = !msg; }
function badge(status) {
  const tone = status === 'sent' ? 'green' : status === 'scheduled' ? 'blue' : ['waiting', 'ready', 'approved', 'review', 'sending', 'dispatching'].includes(status) ? 'orange' : status === 'failed' ? 'red' : '';
  return `<span class="badge ${tone}">${esc(statuses[status] || status || '—')}</span>`;
}
function avatar(a, label) {
  const src = safeUrl(a?.avatarUrl || a?.profileImageUrl || '');
  return src ? `<img class="avatar" src="${src}" alt="">` : `<div class="avatar" aria-hidden="true">${esc(label.replace(/^@/, '').slice(0, 1).toUpperCase())}</div>`;
}

async function api(action, data = {}) {
  const res = await fetch('/api/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...data }),
  });
  if (res.status === 401) { location.href = '/login'; throw new Error('請重新登入'); }
  let body;
  try { body = await res.json(); } catch { throw new Error('伺服器未回傳有效資料'); }
  if (!res.ok || body.error) throw new Error(body.message || body.error || '操作失敗');
  return body;
}

function confirmModal(title, message) {
  return new Promise((resolve) => {
    const dlg = $('#confirm-dialog');
    $('#confirm-title').textContent = title;
    $('#confirm-message').textContent = message;
    const finish = (ok) => { dlg.close(); resolve(ok); };
    $('#accept-confirm').onclick = () => finish(true);
    $('#cancel-confirm').onclick = () => finish(false);
    $('#close-confirm').onclick = () => finish(false);
    dlg.showModal();
  });
}

async function loadState() {
  const btn = $('#refresh');
  if (btn) btn.disabled = true;
  try {
    const [stateRes, aiRes] = await Promise.all([
      fetch('/api/state', { cache: 'no-store' }),
      fetch('/api/ai/status', { cache: 'no-store' }).catch(() => null),
    ]);
    if (stateRes.status === 401) { location.href = '/login'; return; }
    if (!stateRes.ok) throw new Error(`讀取失敗（${stateRes.status}）`);
    const data = await stateRes.json();
    state = { accounts: data.accounts || [], workflows: data.workflows || [], items: data.items || [], runs: data.runs || [], settings: data.settings || {}, syncedAt: data.syncedAt };
    if (aiRes && aiRes.ok) aiStatus = await aiRes.json();
    const pubs = publisherAccounts();
    if (accountFilter !== 'all' && !pubs.some((a) => a.id === accountFilter)) accountFilter = 'all';
    const sel = $('#account-filter');
    if (sel) {
      sel.innerHTML = '<option value="all">全部帳號</option>' + pubs.map((a) => `<option value="${esc(a.id)}">${esc(handleOf(a.id))}</option>`).join('');
      sel.value = accountFilter;
      sel.hidden = pubs.length <= 1;
    }
    const syncEl = $('#sync-label');
    if (syncEl) syncEl.textContent = state.syncedAt ? `同步 ${stamp(state.syncedAt)}` : '已連線';
    const pendingCount = filteredPosts().filter((i) => ['scheduled', 'waiting', 'ready', 'approved'].includes(i.status)).length;
    const countEl = $('#queue-count');
    if (countEl) countEl.textContent = pendingCount ? String(pendingCount) : '';
    showError('');
    render();
  } catch (e) {
    showError(e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function loadChannels(force = false) {
  if (channelsLoaded && !force) return;
  try {
    const [chRes, connRes] = await Promise.all([
      fetch('/api/channels', { cache: 'no-store' }),
      fetch('/api/buffer/connections', { cache: 'no-store' }),
    ]);
    if (chRes.ok) channels = (await chRes.json()).channels || [];
    if (connRes.ok) bufferConnections = (await connRes.json()).connections || [];
    channelsLoaded = true;
    if (page === 'accounts') render();
  } catch {}
}

async function loadLibrary() {
  const seq = ++libraryState.seq;
  libraryState.loading = true;
  libraryState.error = '';
  render();
  try {
    const params = new URLSearchParams({ filter: 'social', offset: String(libraryState.offset), limit: String(libraryState.limit) });
    if (libraryState.query.trim()) params.set('q', libraryState.query.trim());
    const res = await fetch('/api/library?' + params, { cache: 'no-store' });
    if (!res.ok) throw new Error('無法讀取原帖庫');
    const data = await res.json();
    if (seq !== libraryState.seq) return;
    libraryState.rows = data.rows || [];
    libraryState.total = data.total || 0;
    libraryState.loaded = true;
  } catch (e) {
    if (seq === libraryState.seq) libraryState.error = e.message;
  } finally {
    if (seq === libraryState.seq) { libraryState.loading = false; render(); }
  }
}

/* ---------- Views ---------- */

function sliderCard(w) {
  const a = accountFor(w.accountId);
  const cfg = w.config || {};
  const promo = isPromoFlow(w);
  const maxDaily = promo ? 10 : 15;
  const dailyLimit = Math.max(1, Math.min(maxDaily, Number(cfg.dailyLimit) || (promo ? 5 : 5)));
  const intervalMinutes = Math.max(30, Math.min(240, Number(cfg.intervalMinutes) || (promo ? 180 : 120)));
  const startHour = Math.max(6, Math.min(14, Number(cfg.startHour ?? 8)));
  const endHour = Math.max(16, Math.min(23, Number(cfg.endHour ?? 23)));
  const sourceQueueTarget = Math.max(3, Math.min(20, Number(cfg.sourceQueueTarget) || (promo ? 6 : 10)));
  const active = w.enabled === true && !w.paused;
  const slots = Array.isArray(cfg.scheduleSlots) && cfg.scheduleSlots.length === dailyLimit
    ? cfg.scheduleSlots
    : computePeakSlots(dailyLimit, startHour, endHour);

  return `<section class="card control-card" data-flow-card="${esc(w.id)}">
    <div class="control-header">
      <div class="control-identity">
        ${avatar(a, handleOf(w.accountId))}
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <h3>${esc(handleOf(w.accountId))}</h3>
            <span class="badge ${promo ? 'orange' : 'blue'}">${esc(flowBadgeLabel(w))}</span>
          </div>
          <p>${active ? (promo ? '異常爆款 Outlier → 結構 DNA 鎖死 → 硬規則閘門 → 自然有機推廣' : '自動抓爆文 → 洗稿 → 黃金時段排程') : '已暫停自動排程'}</p>
        </div>
      </div>
      <label class="toggle-wrap">
        <span>${active ? '運行中' : '已暫停'}</span>
        <input class="toggle-input" type="checkbox" data-toggle-flow="${esc(w.id)}" ${active ? 'checked' : ''}>
        <span class="toggle-track" aria-hidden="true"></span>
      </label>
    </div>

    <form data-slider-form="${esc(w.id)}" data-version="${esc(w.configVersion || 1)}">
      <div class="sliders-grid">
        <div class="slider-row">
          <div class="slider-head">
            <span class="slider-label">每日發文上限</span>
            <span class="slider-value" data-out="dailyLimit">${dailyLimit} 篇 / 天</span>
          </div>
          <input type="range" name="dailyLimit" min="1" max="${maxDaily}" step="1" value="${dailyLimit}">
          <span class="slider-hint">拖動自動分配最佳黃金發文時段</span>
        </div>

        <div class="slider-row">
          <div class="slider-head">
            <span class="slider-label">發文節奏（速度）</span>
            <span class="slider-value" data-out="intervalMinutes">${intervalMinutes} 分鐘 · ${speedLabel(intervalMinutes)}</span>
          </div>
          <input type="range" name="intervalMinutes" min="30" max="240" step="15" value="${intervalMinutes}">
          <span class="slider-hint">兩篇主帖之間的最短安全間隔</span>
        </div>

        <div class="slider-row">
          <div class="slider-head">
            <span class="slider-label">最早發文時間</span>
            <span class="slider-value" data-out="startHour">${String(startHour).padStart(2, '0')}:00</span>
          </div>
          <input type="range" name="startHour" min="6" max="14" step="1" value="${startHour}">
        </div>

        <div class="slider-row">
          <div class="slider-head">
            <span class="slider-label">最晚發文時間</span>
            <span class="slider-value" data-out="endHour">${String(endHour).padStart(2, '0')}:00</span>
          </div>
          <input type="range" name="endHour" min="16" max="23" step="1" value="${endHour}">
        </div>

        <div class="slider-row">
          <div class="slider-head">
            <span class="slider-label">預備庫存深度</span>
            <span class="slider-value" data-out="sourceQueueTarget">${sourceQueueTarget} 篇</span>
          </div>
          <input type="range" name="sourceQueueTarget" min="3" max="20" step="1" value="${sourceQueueTarget}">
          <span class="slider-hint">AI 自動預先洗好並待命的爆文數量</span>
        </div>
      </div>

      <div class="slots-preview" data-out="slots" style="margin-top:16px">
        <span>預計時段（香港時間 ±15m 隨機）：</span>
        ${slots.map((s) => `<span class="slot-chip">${esc(s)}</span>`).join('')}
      </div>

      <details style="margin-top:14px">
        <summary>微調洗稿風格指令（選填）</summary>
        <label class="field">
          <textarea name="instructions" rows="5">${esc(cfg.instructions || '')}</textarea>
        </label>
      </details>

      <div class="control-footer" style="margin-top:16px">
        <span class="small muted" data-dirty-hint>拖動滑桿後按「套用參數」生效</span>
        <button type="submit" class="button primary">套用參數</button>
      </div>
    </form>
  </section>`;
}

function postCard(item, allowActions = true) {
  const wf = state.workflows.find((w) => w.id === item.workflowId);
  const timeText = item.status === 'sent' ? `發出 ${stamp(item.sentAt)}` : item.dueAt ? `預計 ${stamp(item.dueAt)}` : `建立 ${stamp(item.createdAt)}`;
  const canEdit = allowActions && ['ready', 'approved', 'held', 'waiting', 'failed'].includes(item.status);
  const canRemove = allowActions && !['sent', 'published', 'excluded'].includes(item.status);
  return `<article class="post-card">
    <div class="post-meta">
      <div class="post-meta-left">
        ${badge(item.status)}
        <span class="badge ${isPromoFlow(wf) ? 'orange' : ''}">${esc(flowBadgeLabel(wf))}</span>
        <strong>${esc(handleOf(item.accountId))}</strong>
        <span class="muted">${esc(timeText)}</span>
      </div>
      ${item.status === 'sent' ? extLink(item.url, '在 X 查看') : ''}
    </div>
    <p class="post-text">${esc(item.text || '（AI 正在產稿…）')}</p>
    ${item.sourceText ? `<details><summary>對照抓取原帖${item.sourceViews ? `（${esc(item.sourceViews)} views）` : ''}</summary><p class="post-source">${esc(item.sourceText)}</p>${extLink(item.sourceUrl, '查看原帖')}</details>` : ''}
    ${allowActions ? `<div class="post-actions">
      <span class="small muted">${item.model ? esc(item.model) : ''}</span>
      <div class="post-actions-right">
        ${canEdit ? `<button type="button" class="button sm" data-edit="${esc(item.id)}">編輯</button>` : ''}
        ${canRemove ? `<button type="button" class="button sm danger" data-remove="${esc(item.id)}">${item.status === 'scheduled' ? '從 Buffer 移除' : '移除'}</button>` : ''}
      </div>
    </div>` : ''}
  </article>`;
}

function renderHome() {
  const summary = state.settings?.summary || {};
  const flows = filteredFlows();
  const posts = filteredPosts();
  const cutoff24h = Date.now() - 86400000;
  const sent24h = posts.filter((i) => i.status === 'sent' && Date.parse(i.sentAt || 0) >= cutoff24h).length;
  const scheduled = posts.filter((i) => i.status === 'scheduled');
  const preparing = posts.filter((i) => ['waiting', 'ready', 'approved'].includes(i.status));
  const nextPost = scheduled.concat(preparing).filter((i) => i.dueAt).sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))[0];
  const dailyTotal = flows.filter((w) => w.enabled && !w.paused).reduce((n, w) => n + (Number(w.config?.dailyLimit) || 5), 0);

  const bufferOk = Object.entries(state.settings?.sourceHealth || {}).some(([k, v]) => isPublisher(accountFor(k)) && v.status === 'ok');
  const aiOnline = aiStatus?.codexOnline === true || aiStatus?.geminiOnline === true;
  const aiName = aiStatus?.provider || 'AI';
  const viralCount = summary.viralStockCount ?? 0;

  const recentSent = posts.filter((i) => i.status === 'sent').sort((a, b) => Date.parse(b.sentAt || 0) - Date.parse(a.sentAt || 0)).slice(0, 5);

  return `
    <div class="status-strip">
      <span class="status-pill ${bufferOk ? 'ok' : 'warn'}">Buffer ${bufferOk ? '正常' : '同步中'}</span>
      <span class="status-pill ${aiOnline ? 'ok' : 'warn'}">${esc(aiName)} 洗稿 ${aiOnline ? '在線' : '待機'}</span>
      <span class="status-pill ${viralCount > 0 ? 'ok' : 'warn'}">爆文素材 ${esc(viralCount)} 篇</span>
    </div>

    <div class="metric-grid">
      <div class="metric-card">
        <div class="metric-label"><span>近 24h 已發主帖</span><span class="badge green">上限 ${dailyTotal}/天</span></div>
        <div class="metric-value">${sent24h} 篇</div>
        <div class="metric-sub">${nextPost ? '下一篇：' + esc(stamp(nextPost.dueAt)) : '等待自動排入下一篇'}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label"><span>待發佇列</span><span class="badge blue">Buffer ${scheduled.length}</span></div>
        <div class="metric-value">${scheduled.length + preparing.length} 篇</div>
        <div class="metric-sub">已進 Buffer ${scheduled.length} · 待送 ${preparing.length}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label"><span>爆文素材庫</span><span class="badge">${esc(summary.socialStockTotal ?? 0)} 篇可用</span></div>
        <div class="metric-value">${esc(viralCount)} 篇爆文</div>
        <div class="metric-sub">最新原帖：${summary.newestSocialPostAt ? esc(stamp(summary.newestSocialPostAt)) : '尚無紀錄'}</div>
      </div>
    </div>

    <div class="section-head">
      <h2>發佈速度與參數控制</h2>
      <a href="#accounts" class="button sm">管理多帳號 →</a>
    </div>
    ${flows.length ? flows.map(sliderCard).join('') : `<div class="empty"><span class="empty-icon">◎</span><h2>尚未設定爆文流程</h2><p>前往「多帳號」一鍵新增帳號並套用爆文流程。</p></div>`}

    ${summary.promoReport && flows.some(isPromoFlow) ? `<section class="card" style="padding:18px 22px">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">
        <strong style="font-size:14px">ButtonClaude 推廣每週自動戰報（Outlier + Bandit）</strong>
        <span class="badge orange">爆款母本 ${esc(summary.promoOutlierCount ?? 0)} 篇</span>
      </div>
      <div style="display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--muted)">
        ${summary.promoReport.lines.map((l) => `<span>· ${esc(l)}</span>`).join('')}
      </div>
    </section>` : ''}

    <div class="section-head">
      <h2>最近已發主帖</h2>
      <a href="#queue" class="button sm ghost">查看全部佇列 →</a>
    </div>
    ${recentSent.length ? `<div class="post-list">${recentSent.map((i) => postCard(i, false)).join('')}</div>` : `<div class="empty"><span class="empty-icon">◌</span><h2>尚無已發主帖</h2><p>發出後會顯示在這裡。</p></div>`}
  `;
}

function renderQueue() {
  const posts = filteredPosts();
  const buckets = {
    scheduled: posts.filter((i) => i.status === 'scheduled').sort((a, b) => Date.parse(a.dueAt || 0) - Date.parse(b.dueAt || 0)),
    preparing: posts.filter((i) => ['waiting', 'ready', 'approved', 'held', 'failed'].includes(i.status)).sort((a, b) => Date.parse(a.dueAt || a.createdAt || 0) - Date.parse(b.dueAt || b.createdAt || 0)),
    sent: posts.filter((i) => i.status === 'sent').sort((a, b) => Date.parse(b.sentAt || 0) - Date.parse(a.sentAt || 0)).slice(0, 30),
  };
  const rows = buckets[queueTab] || buckets.scheduled;
  const removableIds = buckets.scheduled.concat(buckets.preparing).map((i) => i.id);

  return `
    <div class="toolbar">
      <div class="tabs" role="tablist">
        <button type="button" data-qtab="scheduled" class="${queueTab === 'scheduled' ? 'active' : ''}">Buffer 排程（${buckets.scheduled.length}）</button>
        <button type="button" data-qtab="preparing" class="${queueTab === 'preparing' ? 'active' : ''}">AI 準備中（${buckets.preparing.length}）</button>
        <button type="button" data-qtab="sent" class="${queueTab === 'sent' ? 'active' : ''}">已發出（${buckets.sent.length}）</button>
      </div>
      <div style="display:flex;gap:8px">
        <button type="button" class="button" data-sync-now>↻ 同步 Buffer</button>
        ${removableIds.length ? `<button type="button" class="button danger" data-clear-all>清空全部待發（${removableIds.length}）</button>` : ''}
      </div>
    </div>
    ${rows.length ? `<div class="post-list">${rows.map((i) => postCard(i, queueTab !== 'sent')).join('')}</div>` : `<div class="empty"><span class="empty-icon">✓</span><h2>這裡目前是空的</h2><p>${queueTab === 'scheduled' ? '系統會自動挑選高流量藍 V 原帖洗稿並排進 Buffer。' : '目前沒有項目。'}</p></div>`}
  `;
}

function renderAccounts() {
  const pubs = publisherAccounts();
  const usedChannels = new Set(pubs.map((a) => a.channelId).filter(Boolean));
  const availableChannels = channels.filter((c) => !usedChannels.has(c.id));
  const flows = postingFlows();

  return `
    <section class="card">
      <div style="margin-bottom:16px">
        <h2 style="margin:0 0 4px;font-size:17px">＋ 一鍵新增帳號並套用相同爆文流程</h2>
        <p class="small muted" style="margin:0">每個新 X 帳號綁定自己的 Buffer API Key 後，自動複製相同的抓爆文洗稿流程並開始運作。</p>
      </div>

      <div class="wizard-step" style="margin-bottom:14px">
        <div class="step-title"><span class="step-num">1</span>貼上新帳號的 Buffer API Key（若已連接可跳過）</div>
        <form id="connect-buffer-form" class="form-grid" style="align-items:end">
          <label class="field">連線名稱（例：第二個帳號）
            <input type="text" name="name" placeholder="例如：小號 B" required>
          </label>
          <label class="field">Buffer API Key
            <input type="password" name="apiKey" autocomplete="new-password" placeholder="貼上新 Buffer 帳號的 API Key" required>
          </label>
          <div style="grid-column:1 / -1;display:flex;justify-content:flex-end;gap:8px">
            <button type="button" class="button" data-refresh-channels>重新讀取頻道</button>
            <button type="submit" class="button">驗證並讀取 X 頻道</button>
          </div>
        </form>
      </div>

      <form id="add-account-flow-form" class="wizard-step">
        <div class="step-title"><span class="step-num">2</span>選擇 X 頻道並設定速度，一鍵套用爆文流程</div>
        <div class="form-grid">
          <label class="field">已驗證的 X 頻道
            <select name="channelSelect" required>
              <option value="">${availableChannels.length ? '請選擇要新增的 X 帳號' : channelsLoaded ? '尚無未綁定頻道，請先在上方貼上新 Buffer API Key' : '讀取頻道中…'}</option>
              ${availableChannels.map((c) => `<option value="${esc(JSON.stringify({ id: c.id, org: c.organizationId, conn: c.bufferConnectionId || 'legacy', handle: (c.handle || c.name || '').replace(/^@/, '') }))}">@${esc((c.handle || c.name || c.id).replace(/^@/, ''))} · 已驗證</option>`).join('')}
            </select>
          </label>
          <label class="field">X 帳號名稱（自動帶入）
            <input type="text" name="handle" placeholder="@username" required>
          </label>
        </div>

        <div class="sliders-grid">
          <div class="slider-row">
            <div class="slider-head">
              <span class="slider-label">每日發文上限</span>
              <span class="slider-value" data-out="newDailyLimit">5 篇 / 天</span>
            </div>
            <input type="range" name="dailyLimit" min="1" max="15" step="1" value="5">
          </div>
          <div class="slider-row">
            <div class="slider-head">
              <span class="slider-label">發文間隔</span>
              <span class="slider-value" data-out="newInterval">120 分鐘 · 黃金平衡</span>
            </div>
            <input type="range" name="intervalMinutes" min="30" max="240" step="15" value="120">
          </div>
        </div>

        <label style="display:flex;align-items:center;gap:10px;font-size:13px;font-weight:600;cursor:pointer;margin-top:4px">
          <input type="checkbox" name="launchBoost" checked style="width:16px;height:16px;accent-color:var(--accent)">
          <span>🔥 新號爆發模式：前 15 篇重點強調「藍 V 新人開通第一天」（第 16 篇自動切換常規爆文）</span>
        </label>

        <div style="display:flex;justify-content:flex-end;margin-top:4px">
          <button type="submit" class="button primary" ${availableChannels.length ? '' : 'disabled'}>新增帳號並立即套用爆文流程</button>
        </div>
      </form>
    </section>

    <div class="section-head">
      <h2>已連接的發佈帳號（${pubs.length}）</h2>
    </div>
    ${pubs.map((a) => {
      const flow = flows.find((w) => w.accountId === a.id);
      const active = flow && flow.enabled && !flow.paused;
      return `<section class="card account-row">
        <div class="control-identity">
          ${avatar(a, handleOf(a.id))}
          <div>
            <h3>${esc(handleOf(a.id))}</h3>
            <p>${flow ? `每日 ${flow.config?.dailyLimit || 5} 篇 · 間隔 ${flow.config?.intervalMinutes || 120} 分鐘` : '尚未套用爆文發帖流程'}</p>
          </div>
        </div>
        <div class="account-row-actions">
          ${flow
            ? `<span class="badge ${active ? 'green' : 'orange'}">${active ? '運行中' : '已暫停'}</span>
               <label class="toggle-wrap"><input class="toggle-input" type="checkbox" data-toggle-flow="${esc(flow.id)}" ${active ? 'checked' : ''}><span class="toggle-track"></span></label>`
            : `<button type="button" class="button primary" data-apply-existing="${esc(a.id)}">一鍵套用爆文流程</button>`}
        </div>
      </section>`;
    }).join('')}
  `;
}

function renderLibrary() {
  return `
    <div class="toolbar">
      <input type="search" id="lib-search" class="search-input" placeholder="搜尋藍 V 爆文原帖內容或作者…" value="${esc(libraryState.query)}">
      <span class="small muted">共 ${esc(libraryState.total)} 篇</span>
    </div>
    ${libraryState.error ? `<div class="error-banner">${esc(libraryState.error)}</div>` : ''}
    ${libraryState.loading && !libraryState.rows.length
      ? `<div class="empty"><span class="empty-icon">◒</span><h2>載入原帖庫…</h2></div>`
      : libraryState.rows.length
        ? `<div class="post-list">${libraryState.rows.map((r) => `<article class="post-card">
            <div class="post-meta">
              <div class="post-meta-left">
                ${Number(r.views) >= 1000 ? '<span class="badge green">爆文</span>' : '<span class="badge">合格</span>'}
                <strong>@${esc(String(r.author || 'unknown').replace(/^@/, ''))}</strong>
                <span class="muted">${esc(stamp(r.postedAt || r.capturedAt))}</span>
              </div>
              ${extLink(r.url, '原帖')}
            </div>
            <p class="post-text">${esc(r.text || '')}</p>
            <div class="metrics-inline">
              <span>觀看 <strong>${esc(r.views ?? '—')}</strong></span>
              <span>回覆 <strong>${esc(r.replies ?? '—')}</strong></span>
              <span>按讚 <strong>${esc(r.likes ?? '—')}</strong></span>
            </div>
          </article>`).join('')}</div>
          <div style="display:flex;justify-content:center;gap:10px;margin-top:18px">
            <button type="button" class="button" data-lib-page="prev" ${libraryState.offset <= 0 ? 'disabled' : ''}>上一頁</button>
            <button type="button" class="button" data-lib-page="next" ${libraryState.offset + libraryState.limit >= libraryState.total ? 'disabled' : ''}>下一頁</button>
          </div>`
        : `<div class="empty"><span class="empty-icon">▤</span><h2>找不到符合條件的原帖</h2></div>`}
  `;
}

function render() {
  document.title = `${PAGE_TITLES[page] || '控制台'} · Orbit`;
  const titleEl = $('#page-title');
  if (titleEl) titleEl.textContent = PAGE_TITLES[page] || '控制台';
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active', a.dataset.page === page));
  const content = $('#content');
  if (!content) return;
  if (page === 'home') content.innerHTML = renderHome();
  else if (page === 'queue') content.innerHTML = renderQueue();
  else if (page === 'accounts') { content.innerHTML = renderAccounts(); loadChannels(); }
  else if (page === 'library') { content.innerHTML = renderLibrary(); if (!libraryState.loaded && !libraryState.loading) loadLibrary(); }
}

function route() {
  const hash = location.hash.replace(/^#/, '');
  if (hash === 'review') page = 'queue';
  else if (['home', 'queue', 'accounts', 'library'].includes(hash)) page = hash;
  else page = 'home';
  render();
}

/* ---------- Events ---------- */

function bindEvents() {
  window.addEventListener('hashchange', route);
  $('#refresh')?.addEventListener('click', () => loadState());
  $('#account-filter')?.addEventListener('change', (e) => { accountFilter = e.target.value; render(); });

  // Hand-write composer
  $('#open-composer')?.addEventListener('click', () => {
    const flows = postingFlows();
    if (!flows.length) { toast('請先新增發佈帳號並套用流程'); return; }
    const sel = $('#composer-form select[name="accountId"]');
    sel.innerHTML = flows.map((w) => `<option value="${esc(w.accountId)}" data-wf="${esc(w.id)}">${esc(handleOf(w.accountId))}</option>`).join('');
    $('#composer-form textarea').value = '';
    $('#composer-meta').textContent = '0 字 · 0 個 #標籤';
    $('#composer').showModal();
  });
  $('#close-composer')?.addEventListener('click', () => $('#composer').close());
  $('#cancel-composer')?.addEventListener('click', () => $('#composer').close());
  $('#composer-form textarea')?.addEventListener('input', (e) => { $('#composer-meta').textContent = textStats(e.target.value); });
  $('#composer-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const sel = form.elements.accountId;
    const wfId = sel.selectedOptions[0]?.dataset.wf;
    try {
      const res = await api('item-create', { accountId: sel.value, workflowId: wfId, text: form.elements.text.value });
      $('#composer').close();
      toast(res.message || '已加入排程');
      loadState();
    } catch (err) { toast(err.message); }
  });

  // Editor modal
  $('#close-editor')?.addEventListener('click', () => $('#editor').close());
  $('#cancel-editor')?.addEventListener('click', () => $('#editor').close());
  $('#editor-form textarea')?.addEventListener('input', (e) => { $('#editor-meta').textContent = textStats(e.target.value); });
  $('#editor-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    try {
      await api('item-save', { id: form.elements.id.value, text: form.elements.text.value });
      $('#editor').close();
      toast('已儲存修改');
      loadState();
    } catch (err) { toast(err.message); }
  });

  // Live slider feedback
  document.addEventListener('input', (e) => {
    const sliderForm = e.target.closest('form[data-slider-form]');
    if (sliderForm) {
      const dailyLimit = Number(sliderForm.elements.dailyLimit.value);
      const intervalMinutes = Number(sliderForm.elements.intervalMinutes.value);
      let startHour = Number(sliderForm.elements.startHour.value);
      let endHour = Number(sliderForm.elements.endHour.value);
      if (endHour <= startHour) { endHour = Math.min(23, startHour + 1); sliderForm.elements.endHour.value = String(endHour); }
      const sourceQueueTarget = Number(sliderForm.elements.sourceQueueTarget.value);
      sliderForm.querySelector('[data-out="dailyLimit"]').textContent = `${dailyLimit} 篇 / 天`;
      sliderForm.querySelector('[data-out="intervalMinutes"]').textContent = `${intervalMinutes} 分鐘 · ${speedLabel(intervalMinutes)}`;
      sliderForm.querySelector('[data-out="startHour"]').textContent = `${String(startHour).padStart(2, '0')}:00`;
      sliderForm.querySelector('[data-out="endHour"]').textContent = `${String(endHour).padStart(2, '0')}:00`;
      sliderForm.querySelector('[data-out="sourceQueueTarget"]').textContent = `${sourceQueueTarget} 篇`;
      const slots = computePeakSlots(dailyLimit, startHour, endHour);
      sliderForm.querySelector('[data-out="slots"]').innerHTML = `<span>預計時段（香港時間 ±15m 隨機）：</span>${slots.map((s) => `<span class="slot-chip">${esc(s)}</span>`).join('')}`;
      const hint = sliderForm.querySelector('[data-dirty-hint]');
      if (hint) hint.textContent = '參數已調整，記得按「套用參數」儲存';
      return;
    }

    const addForm = e.target.closest('#add-account-flow-form');
    if (addForm) {
      if (e.target.name === 'dailyLimit') addForm.querySelector('[data-out="newDailyLimit"]').textContent = `${e.target.value} 篇 / 天`;
      if (e.target.name === 'intervalMinutes') addForm.querySelector('[data-out="newInterval"]').textContent = `${e.target.value} 分鐘 · ${speedLabel(e.target.value)}`;
      return;
    }

    if (e.target.id === 'lib-search') {
      libraryState.query = e.target.value;
      libraryState.offset = 0;
      clearTimeout(libraryState.timer);
      libraryState.timer = setTimeout(loadLibrary, 260);
    }
  });

  // Channel auto-fill handle
  document.addEventListener('change', async (e) => {
    if (e.target.matches('#add-account-flow-form select[name="channelSelect"]')) {
      const form = e.target.closest('form');
      try {
        const chosen = JSON.parse(e.target.value || '{}');
        if (chosen.handle) form.elements.handle.value = '@' + chosen.handle;
      } catch {}
      return;
    }

    // Flow On/Off toggle switch
    if (e.target.matches('input[data-toggle-flow]')) {
      const id = e.target.dataset.toggleFlow;
      const enabled = e.target.checked;
      e.target.disabled = true;
      try {
        await api('workflow-toggle', { id, enabled });
        toast(enabled ? '已開啟自動發帖' : '已暫停自動發帖');
        loadState();
      } catch (err) {
        e.target.checked = !enabled;
        toast(err.message);
      } finally { e.target.disabled = false; }
    }
  });

  // Form submissions
  document.addEventListener('submit', async (e) => {
    const sliderForm = e.target.closest('form[data-slider-form]');
    if (sliderForm) {
      e.preventDefault();
      const id = sliderForm.dataset.sliderForm;
      const version = Number(sliderForm.dataset.version);
      const dailyLimit = Number(sliderForm.elements.dailyLimit.value);
      const intervalMinutes = Number(sliderForm.elements.intervalMinutes.value);
      const startHour = Number(sliderForm.elements.startHour.value);
      const endHour = Math.max(startHour + 1, Number(sliderForm.elements.endHour.value));
      const sourceQueueTarget = Number(sliderForm.elements.sourceQueueTarget.value);
      const instructions = sliderForm.elements.instructions.value;
      const scheduleSlots = computePeakSlots(dailyLimit, startHour, endHour);
      try {
        await api('workflow-config', { id, version, patch: { dailyLimit, intervalMinutes, startHour, endHour, sourceQueueTarget, scheduleSlots, instructions } });
        toast(`已套用：每日 ${dailyLimit} 篇 · 間隔 ${intervalMinutes} 分鐘`);
        loadState();
      } catch (err) { toast(err.message); }
      return;
    }

    if (e.target.id === 'connect-buffer-form') {
      e.preventDefault();
      const form = e.target;
      try {
        const res = await fetch('/api/buffer/connections', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: form.elements.name.value.trim(), key: form.elements.apiKey.value.trim() }),
        });
        const body = await res.json();
        if (!res.ok || body.error) throw new Error(body.error || body.message || '無法驗證 Buffer API Key');
        form.reset();
        toast('Buffer 連線已驗證，正在載入 X 頻道…');
        await loadChannels(true);
      } catch (err) { toast(err.message); }
      return;
    }

    if (e.target.id === 'add-account-flow-form') {
      e.preventDefault();
      const form = e.target;
      let chosen;
      try { chosen = JSON.parse(form.elements.channelSelect.value); } catch { toast('請先選擇已驗證的 X 頻道'); return; }
      const dailyLimit = Number(form.elements.dailyLimit.value);
      const intervalMinutes = Number(form.elements.intervalMinutes.value);
      const launchBoost = form.elements.launchBoost?.checked ? { enabled: true, totalPosts: 15, theme: 'new-blue-v-day1' } : { enabled: false, totalPosts: 15, theme: 'new-blue-v-day1' };
      try {
        const res = await api('account-apply-flow', {
          handle: form.elements.handle.value.trim(),
          channelId: chosen.id,
          organizationId: chosen.org,
          bufferConnectionId: chosen.conn,
          enableNow: true,
          configPatch: { dailyLimit, intervalMinutes, scheduleSlots: computePeakSlots(dailyLimit, 8, 23), launchBoost },
        });
        toast(res.message || '已新增帳號並套用爆文流程');
        await loadChannels(true);
        await loadState();
        location.hash = '#home';
      } catch (err) { toast(err.message); }
    }
  });

  // Button clicks
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.qtab) { queueTab = btn.dataset.qtab; render(); return; }
    if (btn.hasAttribute('data-sync-now')) {
      btn.disabled = true;
      try { await api('sync'); toast('已同步 Buffer'); loadState(); } catch (err) { toast(err.message); } finally { btn.disabled = false; }
      return;
    }
    if (btn.hasAttribute('data-refresh-channels')) {
      await loadChannels(true);
      toast('已更新 Buffer 頻道清單');
      return;
    }
    if (btn.dataset.edit) {
      const item = state.items.find((i) => i.id === btn.dataset.edit);
      if (!item) return;
      $('#editor-form').elements.id.value = item.id;
      $('#editor-form').elements.text.value = item.text || '';
      $('#editor-meta').textContent = textStats(item.text || '');
      $('#editor').showModal();
      return;
    }
    if (btn.dataset.remove) {
      const ok = await confirmModal('移除這篇草稿？', '若已排進 Buffer 會一併從 Buffer 刪除，系統將自動補寫新爆文。');
      if (!ok) return;
      try {
        await api('withdraw-exclude', { ids: [btn.dataset.remove] });
        toast('已移除草稿');
        loadState();
      } catch (err) { toast(err.message); }
      return;
    }
    if (btn.hasAttribute('data-clear-all')) {
      const ids = filteredPosts().filter((i) => ['scheduled', 'waiting', 'ready', 'approved', 'held', 'failed'].includes(i.status)).map((i) => i.id);
      if (!ids.length) return;
      const ok = await confirmModal('清空全部待發草稿？', `這會移除 ${ids.length} 則待發草稿（含已排進 Buffer 的排程），並讓系統重新用最新爆文生成。`);
      if (!ok) return;
      try {
        const res = await api('withdraw-exclude', { ids });
        toast(res.message || '已清空待發草稿');
        loadState();
      } catch (err) { toast(err.message); }
      return;
    }
    if (btn.dataset.applyExisting) {
      try {
        const res = await api('account-apply-flow', { accountId: btn.dataset.applyExisting, enableNow: true });
        toast(res.message || '已套用相同爆文流程');
        loadState();
      } catch (err) { toast(err.message); }
      return;
    }
    if (btn.dataset.libPage) {
      libraryState.offset = Math.max(0, libraryState.offset + (btn.dataset.libPage === 'next' ? libraryState.limit : -libraryState.limit));
      loadLibrary();
    }
  });
}

if (typeof document !== 'undefined') {
  bindEvents();
  route();
  loadState();
}
