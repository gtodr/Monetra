import { AssetsUI } from './asset-ui';
/* Monetra — entry: rendering, events, tasks and reminders, points */
'use strict';

import { $t, I18N } from './i18n';
import { U } from './util';
import { DATA } from './data';
import { Store } from './store';
import { claimOnce } from './state-guard';
import { Charts } from './charts';
import { Room } from './room';
import { Coach } from './coach';
import { Panel } from './panel';
import { Agent } from '../agent';
import { disconnect } from '../agent/connect';
import { AttachmentComposer } from './attachment-composer';
import { ViewPrefs, DEFAULT_EXPANDED } from './ui-preferences';
import { CalcUI } from './calc-ui';
import { inspectProfile, parseFinancialInput } from './data-contract';
import { applyAll, draftChanges, draftValue, parseAbout, withAll } from './wishes';
import { actionVersion, DEMO_OWNER, dispatchAction } from './domain-actions';

// UI state used only on this page and not saved
// draft: unconfirmed profile edits from the right panel (path → new value), written to the shared profile only after confirming
export const UI = { avatar: { x: 300, dir: 1, walking: false, bubble: null }, mtab: 'coach', side: 'plan', avatarEdit: false, profileEdit: false, wishEdit: false, showDone: false, allAreas: false, pointsRules: false, shopOpen: false, panelCustomize: false, draft: {} };

export const App = (() => {
  const $ = id => document.getElementById(id);
  const S = () => Store.s;

  function render() {
    const s = S();
    U.morph($('roomCol'), Room.render(s));
    Coach.render(s);
    U.morph($('planCol'), Panel.render(s));
    U.morph($('planFoot'), Panel.saveBar(s));
    AttachmentComposer.render(s.active);
    $('pointsVal').textContent = s.points;
    $('layout').dataset.mtab = UI.mtab;
    $('layout').dataset.side = UI.side;
    document.querySelectorAll('#mobileTabs button').forEach(b => {
      b.classList.toggle('on', b.dataset.tab === UI.mtab);
      b.classList.toggle('side-on', b.dataset.tab === UI.side);
    });
  }
  // A phone shows one of the three sections (mtab). A medium screen keeps the conversation and shows the room or
  // the plan beside it (side), so going back to the coach leaves the side panel as it was.
  function showTab(tab) {
    if (UI.mtab === tab) return;
    UI.mtab = tab;
    if (tab !== 'coach') UI.side = tab;
    render();
  }

  /* ---------- Points ---------- */
  function points(delta, reason, key) {
    const s = S();
    if (key && s.awarded[key]) return false;
    Store.set(st => {
      st.points += delta;
      st.pointsLog.unshift({ at: new Date().toISOString(), reason, delta });
      if (key) st.awarded[key] = true;
    });
    U.toast(`<b>+${delta} ⭐</b> ${U.esc(reason)}`, { kind: 'toast-points', timeout: 2600 });
    Room.say(`+${delta} ⭐`);
    const el = $('points');
    el.classList.remove('pop');
    void el.offsetWidth;
    el.classList.add('pop');
    return true;
  }

  /* ---------- Tasks and reminders ---------- */
  function addTask(o) {
    const id = U.uid('k');
    Store.set(s => {
      s.tasks.push({
        id, title: o.title, due: o.due, kind: o.kind || 'task', repeat: o.repeat || 'none', status: 'todo',
        verificationExpected: o.verificationExpected || null,
        thread: o.thread || null, group: o.group || null, link: o.link || null, level: o.level || null, history: [], notified: false, created: new Date().toISOString(),
      });
    });
    return id;
  }
  const nextDue = (iso, rep) => { const d = new Date(iso); if (rep === 'weekly') d.setDate(d.getDate() + 7); else d.setMonth(d.getMonth() + 1); return d.toISOString(); };
  const TASK_POINTS = 10;
  // Returns true when done; purchase tasks first ask what was actually spent, and return false
  function completeTask(id) {
    const k = S().tasks.find(x => x.id === id);
    if (!k) return false;
    if (k.status === 'done') {
      // #77: reopening takes back the points given for finishing it; finishing it again gives them again
      const last = [...k.history].reverse().find(h => h.a === 'done'), key = last && `task-${k.id}-${last.due}`;
      const refund = !!(key && S().awarded[key]);
      Store.set(s => {
        k.status = 'todo';
        k.history.push({ a: 'reopen', at: new Date().toISOString() });
        if (!refund) return;
        s.points -= TASK_POINTS;
        s.pointsLog.unshift({ at: new Date().toISOString(), reason: $t('app.reopenReason', { title: k.title }), delta: -TASK_POINTS });
        delete s.awarded[key];
      });
      return true;
    }
    if (k.status === 'cancelled') return false;
    const p = k.link && k.link.purchase && S().purchases.find(x => x.id === k.link.purchase);
    // #93: a removed purchase can't be recorded through its old task
    if (p && p.status === 'dropped') { U.toast($t('app.taskDropped', { name: U.esc(p.name) })); Store.emit(); return false; }   // emit: redraw so the box unticks
    if (p && !p.bought) { purchaseDialog(k, p); return false; }
    finishTask(k);
    return true;
  }
  // rec: the purchase record the user confirmed { amount, date, monthly }. This only records it; no transfer is made
  function finishTask(k, rec) {
    const occurrence = k.due;
    let bought = null;
    Store.set(s => {
      k.history.push({ a: 'done', at: new Date().toISOString(), due: k.due });
      if (k.repeat === 'monthly' || k.repeat === 'weekly') { k.due = nextDue(k.due, k.repeat); k.notified = false; }
      else { k.status = 'done'; k.doneAt = new Date().toISOString(); }
      // The user confirmed the purchase: take the actual amount off the chequing balance, add ongoing costs to the bills, and drop the item from the purchase plan
      const p = rec && k.link && k.link.purchase && s.purchases.find(x => x.id === k.link.purchase);
      // One record per purchase: the chequing balance is only reduced once (STATE-01)
      if (p && !p.bought && p.status !== 'dropped' && claimOnce(s, `bought:${p.id}`, 'record-purchase', { ref: p.id })) {
        bought = p;
        p.bought = true;
        p.status = 'bought';
        p.record = { amount: rec.amount, date: rec.date, monthly: rec.monthly, recordedAt: new Date().toISOString() };
        p.monthly = rec.monthly;
        s.profile.accounts.checking -= rec.amount;
        if (rec.monthly) s.profile.fixed.push({ id: `sub-${p.id}`, name: $t('app.subName', { name: p.name, note: p.monthlyNote || $t('app.buy.follow') }), amount: rec.monthly });
      }
    });
    if (bought) Coach.resnap();
    points(TASK_POINTS, $t('app.doneReason', { title: k.title }), `task-${k.id}-${occurrence}`);
    if (bought) {
      setTimeout(() => Room.say($t('app.gotIt')), 2700);
      U.toast($t('app.bought', { icon: bought.icon, name: U.esc(bought.name), amt: U.money(rec.amount), date: U.fmtDate(rec.date), monthly: rec.monthly ? U.money(rec.monthly) : '', note: bought.monthlyNote || $t('app.buy.follow') }), { timeout: 6000 });
    }
    if (k.repeat !== 'none') U.toast($t('app.nextTime', { when: U.fmtDT(k.due) }));
  }
  // Before marking something as bought, ask for the actual amount, the date and the monthly cost afterwards
  function purchaseDialog(k, p) {
    const dlg = $('dlg'), D = $t('app.buy');
    const today = new Date();
    const ymd = `${today.getFullYear()}-${U.pad(today.getMonth() + 1)}-${U.pad(today.getDate())}`;
    dlg.innerHTML = `<form method="dialog" class="dlg">
      <h3>${$t('app.buy.title', { icon: p.icon, name: U.esc(p.name) })}</h3>
      <p class="dlg-note">${$t('app.buy.note', { amt: U.money(p.plannedPrice ?? p.price) })}</p>
      <label><span>${D.amount}</span><input name="amount" type="number" min="0" step="1" required value="${p.plannedPrice ?? p.price}"></label>
      <label><span>${D.date}</span><input name="date" type="date" required value="${ymd}"></label>
      <label><span>${D.monthly}</span><input name="monthly" type="number" min="0" step="1" required value="${p.monthly ?? ''}"></label>
      <p class="dlg-note">${D.wont}</p>${S().plan?.stale ? `<p class="dlg-note dlg-warn" role="status">${D.stale}</p>` : ''}
      <div class="dlg-a"><button value="cancel" class="btn btn-ghost" formnovalidate>${D.cancel}</button><button value="ok" class="btn btn-primary">${D.ok}</button></div>
    </form>`;
    dlg.returnValue = '';
    dlg.onclose = () => {
      if (dlg.returnValue !== 'ok') { render(); return; }   // not confirmed: restore the checkbox
      const f = new FormData(dlg.querySelector('form'));
      const amount = parseFinancialInput(String(f.get('amount') ?? ''));
      const monthly = parseFinancialInput(String(f.get('monthly') ?? ''));
      if (amount == null || monthly == null || !Number.isFinite(amount) || !Number.isFinite(monthly)) { U.toast($t('dataQuality.required')); render(); return; }
      // the purchase may have been removed while the dialog was open
      if (S().purchases.find(x => x.id === p.id)?.status === 'dropped') { U.toast($t('app.taskDropped', { name: U.esc(p.name) })); render(); return; }
      finishTask(k, { amount, date: String(f.get('date') || ymd), monthly });
    };
    dlg.showModal();
  }
  function snoozeTask(id, days = 1) {
    Store.set(s => {
      const k = s.tasks.find(x => x.id === id);
      if (!k) return;
      const base = Math.max(Date.now(), new Date(k.due).getTime());
      k.due = new Date(base + days * 864e5).toISOString();
      k.history.push({ a: 'snooze', at: new Date().toISOString() });
      k.notified = false;
    });
  }

  // Reminders pop up only while the page is open
  function tick() {
    const now = Date.now();
    const due = S().tasks.filter(k => k.status === 'todo' && k.kind === 'reminder' && !k.notified && new Date(k.due).getTime() <= now);
    if (!due.length) return;
    Store.set(s => due.forEach(k => { s.tasks.find(x => x.id === k.id).notified = true; }));
    const RM = $t('app.rem');
    due.slice(0, 3).forEach(k => U.toast($t('app.rem.toast', { title: U.esc(k.title) }), {
      timeout: 0, kind: 'toast-rem',
      actions: [
        { label: RM.done, attrs: `data-action="task-done" data-id="${k.id}"`, cls: 'btn-primary' },
        { label: RM.snooze, attrs: `data-action="task-snooze" data-id="${k.id}"` },
        { label: RM.chat, attrs: `data-action="task-chat" data-id="${k.id}"` },
      ],
    }));
  }

  function exportICS() {
    const todo = S().tasks.filter(k => k.status === 'todo');
    if (!todo.length) { U.toast($t('app.ics.none')); return; }
    const fmt = iso => { const d = new Date(iso); return `${d.getFullYear()}${U.pad(d.getMonth() + 1)}${U.pad(d.getDate())}T${U.pad(d.getHours())}${U.pad(d.getMinutes())}00`; };
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    const e = t => String(t).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
    const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Monetra//Wealth Coach Demo//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];
    for (const k of todo) {
      L.push('BEGIN:VEVENT', `UID:${k.id}@monetra.demo`, `DTSTAMP:${stamp}`, `DTSTART:${fmt(k.due)}`, 'DURATION:PT15M',
        `SUMMARY:${e(k.title)}`, `DESCRIPTION:${e($t('app.ics.desc'))}`);
      if (k.repeat === 'monthly') L.push('RRULE:FREQ=MONTHLY');
      if (k.repeat === 'weekly') L.push('RRULE:FREQ=WEEKLY');
      L.push('BEGIN:VALARM', 'TRIGGER:-PT0M', 'ACTION:DISPLAY', `DESCRIPTION:${e(k.title)}`, 'END:VALARM', 'END:VEVENT');
    }
    L.push('END:VCALENDAR');
    U.download('monetra-reminders.ics', L.join('\r\n'), 'text/calendar');
    U.toast($t('app.ics.done', { n: todo.length }));
  }

  function reminderDialog() {
    const dlg = $('dlg'), D = $t('app.dlg');
    dlg.innerHTML = `<form method="dialog" class="dlg reminder-dlg">
      <div class="reminder-nav"><button value="cancel" class="reminder-text-btn" formnovalidate>${D.cancel}</button><h3 id="reminderTitle">${D.title}</h3><button value="ok" class="reminder-text-btn reminder-add">${D.save}</button></div>
      <div class="reminder-heading" aria-hidden="true">≡</div>
      <div class="reminder-group"><label><span>${D.what}</span><input name="title" required maxlength="40" placeholder="${U.esc(D.default)}" autofocus></label></div><div class="reminder-group">
      <label><span>${D.when}</span><input name="due" type="datetime-local" required value="${U.toInput(U.daysFrom(new Date(), 1, 20))}"></label>
      <label><span>${D.repeat}</span><select name="repeat"><option value="none">${D.none}</option><option value="weekly">${D.weekly}</option><option value="monthly">${D.monthly}</option></select></label>
      </div><details class="reminder-options"><summary>${D.options}</summary><label class="chk"><input type="checkbox" name="soon"> ${D.soon}</label></details>
    </form>`;
    dlg.setAttribute('aria-labelledby', 'reminderTitle');
    dlg.returnValue = '';
    dlg.onclose = () => {
      dlg.removeAttribute('aria-labelledby');
      if (dlg.returnValue !== 'ok') return;
      const f = new FormData(dlg.querySelector('form'));
      const due = f.get('soon') ? new Date(Date.now() + 60e3).toISOString() : U.fromInput(f.get('due'));
      addTask({ title: String(f.get('title')).trim() || D.fallback, due, repeat: f.get('repeat'), kind: 'reminder', thread: S().active });
      U.toast($t('app.dlg.set', { when: U.fmtDT(due) }));
    };
    dlg.showModal();
  }

  /* ---------- Click actions ---------- */
  const ROOM_OPEN = { ef: 'emergency', edu: 'cat-edu', retire: 'cat-retire', tax: 'tax' };
  const domainHandlers = {
    open_matter: a => Coach.open(a.matterId, a.payload),
    compare_scenarios: () => Coach.open('purchase', { then: 'compare' }),
    follow_suggestion: a => Coach.suggest(a.payload.id),
    request_review: () => Coach.open('review', { then: 'restart' }),
    preview_change: a => Coach.cardOp(a.payload.element),
    card_action: a => Coach.cardOp(a.payload.element),
    explain_number: a => CalcUI.open(a.payload.element),
    snooze_proposal: a => snoozeTask(a.payload.id, a.payload.days),
    record_task_event: a => {
      if (a.payload.event === 'cgeb') return Coach.cgeb();
      if (a.payload.event === 'transactions') return Coach.transactions();
      if (a.payload.event === 'payday') return Coach.payday();
      if (a.payload.event === 'discuss') return Coach.discussTask(a.payload.id);
      if (a.payload.event === 'reminders') return Coach.showReminders(a.matterId);
      if (a.payload.event === 'complete') return completeTask(a.payload.id);
      return false;
    },
  };
  function runAction(type, payload = {}, source = 'matter') {
    const task = payload.id && S().tasks.find(k => k.id === payload.id);
    const matterId = (type === 'compare_scenarios' ? 'purchase' : type === 'request_review' ? 'review' : null) || payload.kind || task?.thread || payload.element?.dataset.t || S().active;
    const action = { type, payload, source, matterId, ownerId: DEMO_OWNER,
      expectedVersion: actionVersion(S()), idempotencyKey: U.uid('action') };
    return dispatch(action);
  }
  function dispatch(action) {
    return dispatchAction(action, { state: S(), ownerId: DEMO_OWNER, handlers: domainHandlers,
      record: a => Store.set(s => claimOnce(s, a.idempotencyKey, 'domain-action', { source: a.source, matterId: a.matterId, ref: a.type })) });
  }
  function openRoom(id) {
    if (id === 'calendar') return runAction('record_task_event', { event: 'reminders' }, 'room');
    if (S().purchases.some(p => p.id === id)) return runAction('open_matter', { kind: 'purchase', focus: id }, 'room');
    if (ROOM_OPEN[id]) return runAction('open_matter', { kind: ROOM_OPEN[id] }, 'room');
  }
  const actions = {
    async reset() {
      if (!confirm($t('app.resetConfirm'))) return;
      Store.clear();
      await disconnect();
      location.reload();
    },
    'coach-settings': () => Agent.settings(),
    mtab: el => showTab(el.dataset.tab),
    'attachment-pick': () => AttachmentComposer.pick(),
    'attachment-remove': el => AttachmentComposer.remove(el.dataset.id),
    'points-rules': () => { UI.pointsRules = !UI.pointsRules; render(); },
    'shop-toggle': () => { UI.shopOpen = !UI.shopOpen; render(); },
    'panel-customize': () => { UI.panelCustomize = !UI.panelCustomize; render(); },
    'panel-toggle': el => { ViewPrefs.toggle('expanded', el.dataset.id); render(); },
    'panel-visible': el => { ViewPrefs.toggle('hidden', el.dataset.id); render(); },
    'panel-move': el => { ViewPrefs.move(el.dataset.id, Number(el.dataset.direction)); render(); },
    'panel-reset': () => { ViewPrefs.order = [...Panel.ids]; ViewPrefs.hidden = []; ViewPrefs.expanded = [...DEFAULT_EXPANDED]; ViewPrefs.save(); render(); },
    'close-thread': el => Coach.closeTopic(el.dataset.id),
    thread: el => Coach.switchTo(el.dataset.id),
    'new-thread': () => { Coach.open('overview'); Coach.act('overview', 'hub'); },
    chip: el => Coach.chip(el.dataset.t, el.dataset.m, Number(el.dataset.i)),
    card: el => runAction(['pick', 'edit'].includes(el.dataset.op) ? 'preview_change' : 'card_action', { element: el }, 'card'),
    // NUM-01: an amount was clicked, show how it is worked out
    calc: el => runAction('explain_number', { element: el }, 'card'),
    'calc-back': () => CalcUI.back(),
    'calc-close': () => CalcUI.close(),
    suggest: el => runAction('follow_suggestion', { id: el.dataset.id }, 'matter'),
    open: el => runAction('open_matter', { kind: el.dataset.kind, ...(el.dataset.focus ? { focus: el.dataset.focus } : {}) }),
    room(el) {
      const id = el.dataset.hot;
      if (id === 'me') { const hi = $t('app.hi'); Room.say(hi[Math.floor(Math.random() * hi.length)]); return; }
      Room.walkTo(id);
      return openRoom(id);
    },
    'avatar-edit': () => { UI.avatarEdit = !UI.avatarEdit; render(); },
    avatar: el => { if (el.dataset.f === 'character' && DATA.AVATAR.characters.includes(el.dataset.v)) Store.set(s => { s.user.character = el.dataset.v; }); },
    'decor-buy'(el) {
      const d = DATA.DECOR.find(x => x.id === el.dataset.id), s = S();
      if (!d || s.decor.owned.includes(d.id)) return;
      if (s.points < d.cost) { U.toast($t('app.decor.short', { n: d.cost - s.points })); return; }
      Store.set(st => { st.points -= d.cost; st.decor.owned.push(d.id); st.pointsLog.unshift({ at: new Date().toISOString(), reason: $t('app.decor.reason', { name: d.name }), delta: -d.cost }); });
      Room.say($t('app.decor.say', { icon: d.icon }));
      U.toast($t('app.decor.placed', { icon: d.icon, name: d.name }));
    },
    'decor-toggle': el => Store.set(s => { const h = s.decor.hidden, i = h.indexOf(el.dataset.id); if (i < 0) h.push(el.dataset.id); else h.splice(i, 1); }),
    'memory-manage': () => { Coach.switchTo('overview'); showTab('coach'); Coach.act('overview', 'mem_manage'); },
    cgeb: () => runAction('record_task_event', { event: 'cgeb' }),
    transactions: () => runAction('record_task_event', { event: 'transactions' }),
    payday: () => runAction('record_task_event', { event: 'payday' }),
    'profile-edit': () => { UI.profileEdit = !UI.profileEdit; ViewPrefs.reveal('profile'); render(); },
    // #86: change where the numbers start; the coach says no once that would replace anything the user confirmed
    start: () => { Coach.switchTo('overview'); showTab('coach'); Coach.act('overview', 'ob_start_ask'); },
    'wish-edit': () => { UI.wishEdit = !UI.wishEdit; render(); },
    'toggle-done': () => { UI.showDone = !UI.showDone; render(); },
    // COACH-01: open the "My coach" card
    prefs: () => { Coach.open('overview'); Coach.act('overview', 'prefs'); },
    'areas-more': () => { UI.allAreas = !UI.allAreas; render(); },
    // SEG-02: the user asked for a reminder to file; one open reminder at a time
    'benefit-remind'() {
      if (S().tasks.some(k => k.group === 'tax-file' && k.status === 'todo')) return;
      addTask({ title: $t('panel.forYou.benefit.task'), due: U.daysFrom(DATA.NOW, 7), kind: 'reminder', thread: 'tax', group: 'tax-file' });
      U.toast($t('panel.forYou.benefit.reminded'));
    },
    guide: () => { Coach.open('overview'); Coach.act('overview', 'guide'); },
    // #76: jump past the room; on a phone, switch to that tab first
    skip(el, e) {
      e?.preventDefault();
      showTab(el.dataset.tab);
      $(el.dataset.target)?.focus();
    },
    'task-done': el => runAction('record_task_event', { id: el.dataset.id, event: 'complete' }, 'task'),
    'task-snooze': el => { runAction('snooze_proposal', { id: el.dataset.id }, 'task'); U.toast($t('app.snoozed')); },
    'task-chat': el => runAction('record_task_event', { id: el.dataset.id, event: 'discuss' }, 'task'),
    'add-reminder': () => reminderDialog(),
    'export-ics': () => exportICS(),
    'draft-ok': () => confirmDraft(),
    // #145: Discard drops every change in the save bar and ends the editing, as saving does
    'draft-cancel': () => { UI.draft = {}; UI.profileEdit = false; UI.wishEdit = false; Store.emit(); },
  };

  /* #84: a wish or goal field in the right panel. undefined: not valid (nothing is drafted) */
  function wishInput(el) {
    const path = el.dataset.path, raw = el.value.trim();
    if (path.endsWith('.wantBy')) return /^20\d\d-(0[1-9]|1[0-2])$/.test(raw) && raw >= DATA.START ? raw : undefined;
    if (!raw) return path.startsWith('cats.') ? null : undefined;   // a goal can be cleared; a price can't
    const n = parseFinancialInput(raw, path.endsWith('.age'));
    if (Number.isNaN(n) || el.validity.badInput) return undefined;
    if (path.endsWith('.age')) return n > S().user.age && n <= 80 ? n : undefined;
    if (path.endsWith('.price')) return n > 0 && n <= 1_000_000 ? n : undefined;
    return n;
  }

  /* ---------- Right-panel edits: preview first, apply after confirming ---------- */
  function setDraft(path, v) {
    if (v === draftValue(S(), path)) delete UI.draft[path];
    else UI.draft[path] = v;
    // #86: chequing given while the buffer is unknown: draft the same amount as the buffer, as in both samples
    // (shown in the draft and editable before confirming)
    if (path === 'accounts.checking' && S().profile.bufferMin == null) {
      if (v == null) delete UI.draft.bufferMin;
      else UI.draft.bufferMin = v;
    }
    render();
  }
  function confirmDraft() {
    const changes = draftChanges(UI.draft);
    if (!changes.length) return;
    // #86: amounts filled in can be saved while others are still blank; a blank never replaces a known amount,
    // and nothing invalid is saved
    // #87: "no child" is a real answer, not a missing amount
    const clears = changes.some(c => c.op === 'path' && c.path !== 'kidAge' && c.to == null && draftValue(S(), String(c.path)) != null);
    const after = withAll(S(), changes);
    if (clears || inspectProfile(after.profile).status === 'invalid') { U.toast($t('dataQuality.required')); return; }
    // #87: a retirement age has to stay later than the user's age
    if (after.cats.retire?.age != null && after.cats.retire.age <= after.user.age) { U.toast($t('dataQuality.retireAge')); return; }
    const wishes = changes.some(c => c.op !== 'path' && c.op !== 'user');
    UI.draft = {};
    // #145: everything was saved at once, so the editors close in the same redraw
    UI.profileEdit = false;
    UI.wishEdit = false;
    Store.set(s => applyAll(s, changes));
    U.toast($t('panel.draft.done'));
    Coach.recheckSoon({ reason: $t(wishes ? 'app.reason.wishes' : 'app.reason.profile') });
  }

  function handleAction(el, event) {
    if (!el || el.disabled) return;
    if (AssetsUI.handle(el.dataset.action, el)) return;
    return actions[el.dataset.action]?.(el, event);
  }

  function bind() {
    document.addEventListener('click', e => {
      const el = e.target.closest('[data-action]');
      handleAction(el, e);
    });
    document.addEventListener('keydown', e => {
      const el = e.target;
      if ((e.key === 'Enter' || e.key === ' ') && el.matches && el.matches('[data-action]:not(button):not(input)')) {
        e.preventDefault();
        el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      }
    });
    document.addEventListener('input', e => {
      const el = e.target;
      if (el.dataset.input === 'alloc') setDraft(`alloc.${el.dataset.key}`, Number(el.value));
      else if (el.dataset.change === 'card' && el.dataset.live) Coach.cardInput(el, true);
    });
    document.addEventListener('change', e => {
      const el = e.target;
      if (el.dataset.input === 'alloc') return;
      if (el.dataset.change === 'card') return Coach.cardInput(el, false);
      if (el.dataset.change === 'profile') {
        const value = parseFinancialInput(el.value, el.dataset.path.endsWith('.months'));
        if (Number.isNaN(value) || el.validity.badInput) { el.setCustomValidity($t('dataQuality.invalid')); el.reportValidity(); return; }
        el.setCustomValidity('');
        return setDraft(el.dataset.path, value);
      }
      if (el.dataset.change === 'about') {
        const v = el.validity.badInput ? undefined : parseAbout(el.dataset.path, el.value);
        if (v === undefined) { el.setCustomValidity($t('panel.editor.aboutInvalid')); el.reportValidity(); return; }
        el.setCustomValidity('');
        return setDraft(el.dataset.path, v);
      }
      if (el.dataset.change === 'wish') {
        const v = wishInput(el);
        if (v === undefined) { el.setCustomValidity($t('dataQuality.invalid')); el.reportValidity(); return; }
        el.setCustomValidity('');
        return setDraft(el.dataset.path, v);
      }
      if (el.dataset.change === 'name') Store.set(s => { s.user.name = el.value.trim().slice(0, $t('room.editor.nameMax')) || $t('app.me'); });
    });
    $('composer').addEventListener('submit', async e => {
      e.preventDefault();
      const v = $('input').value, tid = S().active;
      if (AttachmentComposer.busy()) return;
      if (AttachmentComposer.hasFiles(tid)) {
        const ok = await AttachmentComposer.submit(v, tid);
        if (ok && S().active === tid && $('input').value === v) $('input').value = '';
        return;
      }
      if (!v.trim()) return;
      $('input').value = '';
      Coach.text(v, { ai: true });
    });
  }

  function init() {
    I18N.apply();
    Store.init();
    Store.on(render);
    Store.onSaveFail(() => U.toast($t('dataQuality.notSaved'), { timeout: 9000 }));
    Charts.bind();
    CalcUI.bind();
    bind();
    AttachmentComposer.init();
    AssetsUI.init();
    render();
    Coach.init();
    const recovery = Store.recovery;
    if (recovery.notice) U.toast($t(`dataQuality.${recovery.notice === 'migrated' ? 'migrated' : recovery.preserved ? 'recovered' : 'unavailable'}`), { timeout: 10000 });
    setTimeout(tick, 1500);
    setInterval(tick, 15000);
  }

  return { init, render, showTab, points, addTask, completeTask, snoozeTask, runAction, openRoom, handleAction, dispatchAction: dispatch };
})();

