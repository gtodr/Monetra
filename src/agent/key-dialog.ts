/* Monetra — the AI coach settings dialog: which coach is on, and the visitor's own API key */
import { OWN_PROVIDERS } from '../../shared/own-key';
import { $t } from '../legacy/i18n';
import { U } from '../legacy/util';
import { OwnKeyStore } from './own-key';

export type KeyDialogResult = 'saved' | 'removed' | 'closed';
export interface KeyDialogOptions {
  /** What the coach label's tooltip says about the coach that is on */
  about: string;
  /** Why it opened by itself, if it did */
  notice?: string;
  /** False for a recorded replay, which never calls a provider */
  canUseKey: boolean;
}

export function openKeyDialog(o: KeyDialogOptions): Promise<KeyDialogResult> {
  const dlg = document.getElementById('dlg') as HTMLDialogElement | null;
  if (!dlg || dlg.open) return Promise.resolve('closed');
  const D = (k: string, p?: Record<string, unknown>) => $t(`agent.key.${k}`, p), own = OwnKeyStore.get();
  const links = Object.values(OWN_PROVIDERS).map(p => `<a href="${p.keysUrl}" target="_blank" rel="noopener noreferrer">${p.label}</a>`).join(' · ');
  dlg.innerHTML = `<form method="dialog" class="dlg key-dlg">
    <h3 id="keyTitle">${D('title')}</h3>
    <p class="dlg-note${o.notice ? ' dlg-warn' : ''}" ${o.notice ? 'role="alert"' : ''}>${U.esc(o.notice ?? o.about)}</p>
    ${o.canUseKey ? `<label><span>${D('provider')}</span><select name="provider">${Object.entries(OWN_PROVIDERS).map(([id, p]) => `<option value="${id}"${own?.provider === id ? ' selected' : ''}>${p.label} (${p.model})</option>`).join('')}</select></label>
    <label><span>${D('label')}</span><input name="key" type="password" required autocomplete="off" spellcheck="false" placeholder="${U.esc(D(own ? 'replace' : 'placeholder'))}"></label>
    <p class="dlg-note dlg-warn" data-key-error role="alert" hidden>${D('invalid')}</p>
    <p class="dlg-note">${D('privacy')}</p>
    <p class="dlg-note">${D('get')} ${links}</p>` : ''}
    <div class="dlg-a">
      ${own ? `<button type="button" class="btn btn-ghost" data-close="removed">${D('remove')}</button>` : ''}
      <button type="button" class="btn btn-ghost" data-close="closed">${D(o.notice ? 'rules' : 'close')}</button>
      ${o.canUseKey ? `<button class="btn btn-primary">${D('save')}</button>` : ''}
    </div>
  </form>`;
  const form = dlg.querySelector('form')!;
  form.addEventListener('submit', e => {
    e.preventDefault();
    const f = new FormData(form);
    if (OwnKeyStore.set(f.get('provider'), f.get('key'))) return dlg.close('saved');
    form.querySelector<HTMLElement>('[data-key-error]')!.hidden = false;
  });
  form.querySelectorAll<HTMLElement>('[data-close]').forEach(b => b.addEventListener('click', () => dlg.close(b.dataset.close)));
  dlg.setAttribute('aria-labelledby', 'keyTitle');
  dlg.returnValue = '';
  return new Promise(resolve => {
    dlg.onclose = () => {
      dlg.removeAttribute('aria-labelledby');
      dlg.innerHTML = '';   // don't leave the key in the page
      const r = dlg.returnValue;
      if (r === 'removed') OwnKeyStore.clear();
      resolve(r === 'saved' || r === 'removed' ? r : 'closed');
    };
    dlg.showModal();
  });
}
