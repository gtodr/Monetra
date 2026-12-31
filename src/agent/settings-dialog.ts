/* Monetra — the AI coach settings dialog: which coach is on, and connecting the visitor's own OpenRouter account */
import { $t } from '../legacy/i18n';
import { U } from '../legacy/util';
import { connect } from './connect';

export type SettingsResult = 'disconnect' | 'closed';
export interface SettingsOptions {
  /** What the coach label's tooltip says about the coach that is on */
  about: string;
  /** Why it opened by itself, if it did */
  notice?: string;
  /** False for a recorded replay, which never calls a provider */
  canConnect: boolean;
  connected: boolean;
  /** The question to put back in the message box after connecting */
  draft?: string;
}

/** Connecting leaves the page, so the promise only settles when the visitor stays */
export function openSettings(o: SettingsOptions): Promise<SettingsResult> {
  const dlg = document.getElementById('dlg') as HTMLDialogElement | null;
  if (!dlg || dlg.open) return Promise.resolve('closed');
  const D = (k: string) => $t(`agent.key.${k}`);
  dlg.innerHTML = `<form method="dialog" class="dlg key-dlg">
    <h3 id="keyTitle">${D('title')}</h3>
    <p class="dlg-note${o.notice ? ' dlg-warn' : ''}" ${o.notice ? 'role="alert"' : ''}>${U.esc(o.notice ?? o.about)}</p>
    ${o.canConnect ? `<p class="dlg-note">${D(o.connected ? 'connected' : 'how')}</p>
    <p class="dlg-note">${D('privacy')}</p>
    <p class="dlg-note dlg-warn" data-connect-error role="alert" hidden>${D('cantStart')}</p>` : ''}
    <div class="dlg-a">
      ${o.connected ? `<button type="button" class="btn btn-ghost" data-close="disconnect">${D('disconnect')}</button>` : ''}
      <button type="button" class="btn btn-ghost" data-close="closed">${D(o.notice ? 'rules' : 'close')}</button>
      ${o.canConnect && (!o.connected || o.notice) ? `<button type="button" class="btn btn-primary" data-connect>${D(o.connected ? 'reconnect' : 'connect')}</button>` : ''}
    </div>
  </form>`;
  const go = dlg.querySelector<HTMLButtonElement>('[data-connect]');
  go?.addEventListener('click', async () => {
    go.disabled = true;
    if (await connect(o.draft)) return;
    go.disabled = false;
    dlg.querySelector<HTMLElement>('[data-connect-error]')!.hidden = false;
  });
  dlg.querySelectorAll<HTMLElement>('[data-close]').forEach(b => b.addEventListener('click', () => dlg.close(b.dataset.close)));
  dlg.setAttribute('aria-labelledby', 'keyTitle');
  dlg.returnValue = '';
  return new Promise(resolve => {
    dlg.onclose = () => {
      dlg.removeAttribute('aria-labelledby');
      dlg.innerHTML = '';
      resolve(dlg.returnValue === 'disconnect' ? 'disconnect' : 'closed');
    };
    dlg.showModal();
  });
}
