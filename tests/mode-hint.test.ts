/* #98: the demo / coach-mode hint stays visible on narrow screens, and the footer matches the coach that is on. */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { $t } from '../src/legacy/i18n';
import { Store } from '../src/legacy/store';
import { Panel } from '../src/legacy/panel';
import { Agent } from '../src/agent';
import { DATA } from '../src/legacy/data';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('mode hint', () => {
  it('has a long and a short label; narrow screens swap them instead of hiding the hint', () => {
    expect(html).toMatch(/id="coachPill"[^>]*>.*class="pl-long" data-i18n="app.protoPill".*class="pl-short" data-i18n="app.protoPillShort"/);
    expect(css).not.toMatch(/\.pill-muted\s*\{\s*display:\s*none/);
    expect(css).toContain('.topbar-r .pill:not(.pill-mode) { display: none; }');
    expect($t('app.protoPillShort')).toBe('Demo · Rules');
  });

  it('with the AI coach on, both labels and the page say so', async () => {
    const long = { textContent: '' }, short = { textContent: '' }, body = { dataset: {} as Record<string, string> };
    const pill = { dataset: {} as Record<string, string>, textContent: '', querySelector: (q: string) => (q === '.pl-long' ? long : short) };
    vi.stubGlobal('document', { getElementById: () => pill, body });
    vi.stubGlobal('fetch', async () => Response.json({ enabled: true, model: 'fake', maxToolRounds: 6 }));
    await Agent.init();
    expect(long.textContent).toBe($t('agent.pill'));
    expect(short.textContent).toBe($t('agent.pillShort'));
    expect(body.dataset.coach).toBe('ai');
  });
});

describe('free questions used up', () => {
  const open = async (status: object) => {
    const long = { textContent: '' }, short = { textContent: '' }, notice = { hidden: true };
    const pill = { dataset: {} as Record<string, string>, querySelector: (q: string) => (q === '.pl-long' ? long : short) };
    vi.stubGlobal('document', { getElementById: (id: string) => (id === 'coachPill' ? pill : id === 'freeUsed' ? notice : null), body: { dataset: {} } });
    vi.stubGlobal('fetch', async () => Response.json({ model: 'fake', maxToolRounds: 6, ...status }));
    await Agent.init();
    return { long, short, notice, tip: pill.dataset.tip };
  };

  it('a page opened with none left says why the rule-based coach is on, next to the message box', async () => {
    const o = await open({ enabled: false, free: { limit: 5, left: 0 } });
    expect(o.notice.hidden).toBe(false);
    expect(o.long.textContent).toBe('Free AI used up · Connect');
    expect(o.short.textContent).toBe('Connect AI');
    expect(o.tip).toBe($t('agent.key.noticeFree'));
  });

  it('says nothing when questions are left, an account is connected or no model is set up', async () => {
    for (const status of [{ enabled: true, free: { limit: 5, left: 3 } }, { enabled: true, own: true }, { enabled: false }]) {
      expect((await open(status)).notice.hidden).toBe(true);
    }
  });

  it('the notice is in the composer, hidden at first, and opens the coach settings', () => {
    const composer = html.slice(html.indexOf('class="composer"'), html.indexOf('id="composer"'));
    expect(composer).toMatch(/id="freeUsed"[^>]* hidden/);
    expect(composer).toMatch(/<button type="button"[^>]*data-action="coach-settings"/);
    expect($t('agent.freeUsed')).toContain('used up');
  });
});

describe('panel footer', () => {
  it('carries both texts; the stylesheet shows the one for the coach that is on', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    vi.stubGlobal('requestAnimationFrame', () => 0);
    Store.init();
    Store.set(s => { Object.assign(s, DATA.initialState()); });
    const out = Panel.render(Store.s);
    expect(out).toContain(`<p class="boundary foot-rules">${$t('panel.foot')}</p>`);
    expect(out).toContain(`<p class="boundary foot-ai">${$t('panel.footAi')}</p>`);
    expect($t('panel.footAi')).not.toContain('no real AI');
    expect(css).toContain('body[data-coach="ai"] .foot-ai { display: block; }');
  });
});
