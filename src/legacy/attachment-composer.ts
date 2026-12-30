import { ATTACHMENT_LIMITS } from '../../shared/attachments';
import { validateFile, prepareAttachment, type PendingAttachment } from '../agent/attachments';
import { CoachApiError, extractAttachment } from '../agent/api';
import { Agent } from '../agent';
import { U } from './util';
import { $t } from './i18n';

export const AttachmentComposer = (() => {
  const drafts = new Map<string, PendingAttachment[]>();
  let busy = false, active = '', message = '', failed = false;
  const list = (tid = active) => drafts.get(tid) || [];
  const icon = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6Z" stroke="currentColor" stroke-width="1.6"/><path d="M14 3v6h6M8 13h8M8 17h5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  function render(tid: string) {
    active = tid;
    const box = document.getElementById('attachmentDrafts');
    if (!box) return;
    box.innerHTML = list().map(item => `<div class="attachment-chip">${item.preview ? `<img src="${item.preview}" alt="">` : `<span class="attachment-file-icon">${icon}</span>`}<div><b>${U.esc(item.file.name)}</b><span>${Math.max(1, Math.ceil(item.file.size / 1024))} KB · ${item.report ? $t('attachments.read') : $t('attachments.ready')}</span></div><button type="button" class="attachment-remove" data-action="attachment-remove" data-id="${item.id}" aria-label="${U.esc($t('attachments.remove', { name: item.file.name }))}"${busy ? ' disabled' : ''}>×</button></div>`).join('');
    const status = document.getElementById('attachmentStatus');
    status.textContent = message || (list().length ? $t('attachments.sharing') : '');
    status.classList.toggle('attachment-error', failed);
    const form = document.getElementById('composer');
    form.setAttribute('aria-busy', String(busy));
    form.querySelectorAll<HTMLButtonElement>('button').forEach(b => { b.disabled = busy; });
    document.getElementById('attachmentHelp').hidden = !list().length;
  }
  function add(files: File[]) {
    if (busy) return;
    const items = [...list()];
    message = ''; failed = false;
    for (const file of files) {
      try {
        if (items.length >= ATTACHMENT_LIMITS.files) throw new Error($t('attachments.tooMany'));
        validateFile(file);
        if (items.some(i => i.file.name === file.name && i.file.size === file.size && i.file.lastModified === file.lastModified)) continue;
        items.push({ id: U.uid('file'), file, ...(file.type.startsWith('image/') && { preview: URL.createObjectURL(file) }) });
      } catch (e) { message = e instanceof Error ? e.message : $t('attachments.unreadable'); failed = true; }
    }
    drafts.set(active, items); render(active);
  }
  function remove(id: string) {
    if (busy) return;
    const item = list().find(i => i.id === id);
    if (item?.preview) URL.revokeObjectURL(item.preview);
    drafts.set(active, list().filter(i => i.id !== id));
    message = ''; failed = false; render(active);
  }
  async function submit(text: string, tid: string): Promise<boolean> {
    if (busy || !list(tid).length) return false;
    if (!Agent.enabled() || Agent.status().replay === 'replay') {
      message = $t('attachments.offline'); failed = true; render(active); return false;
    }
    busy = true; failed = false;
    const items = list(tid), turn = Agent.newTurn();   // reading the files and answering is one question
    try {
      for (const [i, item] of items.entries()) {
        message = $t('attachments.reading', { n: i + 1, total: items.length }); render(active);
        if (!item.report) item.report = (await extractAttachment(await prepareAttachment(item.file), turn)).report;
      }
      message = $t('attachments.analyzing'); render(active);
      const ok = await Agent.analyzeAttachments(tid, text.trim() || $t('attachments.defaultQuestion'), items.map(i => i.report), items.map(i => i.id).join('|'), turn);
      if (!ok) throw new Error($t('attachments.agentFailed'));
      for (const item of items) if (item.preview) URL.revokeObjectURL(item.preview);
      drafts.delete(tid); message = ''; return true;
    } catch (e) {
      message = e instanceof Error ? e.message : $t('attachments.failed'); failed = true;
      if (e instanceof CoachApiError && (e.reason === 'free_limit' || e.reason === 'own_key') && await Agent.settings(e.reason)) { message = $t('attachments.keyReady'); failed = false; }
      return false;
    } finally { busy = false; render(active); }
  }
  function init() {
    const input = document.getElementById('attachmentInput') as HTMLInputElement;
    input.addEventListener('change', () => { add(Array.from(input.files || [])); input.value = ''; });
    const area = document.querySelector('.composer');
    area.addEventListener('dragover', (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault(); area.classList.add('dragging-files');
    });
    area.addEventListener('dragleave', () => area.classList.remove('dragging-files'));
    area.addEventListener('drop', (event: DragEvent) => {
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault(); area.classList.remove('dragging-files'); add(Array.from(event.dataTransfer?.files || []));
    });
    document.getElementById('input').addEventListener('paste', (event: ClipboardEvent) => {
      const files = Array.from(event.clipboardData?.files || []);
      if (!files.length) return;
      event.preventDefault(); add(files);
    });
  }
  return { init, render, add, remove, submit, hasFiles: (tid: string) => list(tid).length > 0, busy: () => busy,
    pick: () => { if (!busy) document.getElementById('attachmentInput').click(); } };
})();
