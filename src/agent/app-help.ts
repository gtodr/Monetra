/* What the AI coach knows about the app itself (#89): what each feature does, where it is on the page, the steps, and
 * what the app can't do. The app_help tool returns it, so it costs tokens only when the user asks about the app.
 * Section and button names are read from en.js, so the coach names what the page shows; points, decor, the room's
 * things and the guide come from the same data the page draws from.
 * This is text for the model (like the [app] lines in loop.ts), not interface copy, so it isn't in en.js. When a
 * feature changes, change its entry here; tests/app-help.test.ts checks that every label it quotes still exists and
 * that the whole guide stays well under the size limit for one tool result.
 */
import { $t } from '../legacy/i18n';
import { DATA } from '../legacy/data';
import { RULES, activeRules, latestRule, type RuleKey } from '../legacy/memory';
import { startOf } from '../legacy/samples';
import { coachOf } from '../legacy/coach-profile';
import { chosenSegments, splitModules } from '../legacy/segments';
import type { State } from '../legacy/types';
import { HELP_TOPICS, type HelpTopic } from '../../shared/tools';

/** A label as the page shows it. Curly quotes, so the JSON sent to the model doesn't escape them */
const q = (key: string, p?: Record<string, unknown>) => `“${$t(key, p)}”`;
const topicName = (kind: string) => q(`data.kinds.${kind}`);
const quoted = (xs: string[]) => xs.map(x => `“${x}”`).join(', ');
const PREVIEWED = 'Previewed until saved.';

export interface HelpSection {
  topic: HelpTopic;
  title: string;
  where: string;
  how: string[];
  /** facts about this user's app right now, from the same data the page shows */
  now?: Record<string, unknown>;
}

// The things in the room and the topic each one opens (app.js openRoom; room.js draws them)
function roomThings(s: State): string[] {
  const wishes = s.purchases.filter(p => p.status !== 'dropped').length;
  const out = wishes ? [`each purchase wish (${wishes} now) is a sticky note on the ${q('room.wishWall')} → ${topicName('purchase')}`] : [];
  out.push(`${q('room.ef')} (the savings jar on the shelf) → ${topicName('emergency')}`);
  if (s.profile.kidAge != null) out.push(`${q('room.drawing')} → ${topicName('cat-edu')}`);
  out.push(`${q('room.futureMe')} (the photo frame) → ${topicName('cat-retire')}`);
  out.push(`${q('room.taxDocs')} (the box on the shelf) → ${topicName('tax')}`);
  out.push(`${q('room.reminders')} (the calendar) → lists the open tasks and reminders in the chat`);
  return out;
}

const SECTIONS: Record<HelpTopic, (s: State) => Omit<HelpSection, 'topic'>> = {
  room: s => ({
    title: 'My room',
    where: `${q('app.colRoom')}`,
    how: [
      `The figure is the user; ${q('room.dressUp')} changes its name and picks one of 13 looks.`,
      `Tapping a thing in the room, or in ${q('room.things')} under it, walks the figure there and opens its topic in the chat with its context.`,
      'Planned and bought wishes are marked on the wish wall, and redeemed decor appears in the room. While the profile has missing numbers, the room shows a note instead.',
    ],
    now: { things_to_tap: roomThings(s) },
  }),

  points: s => ({
    title: 'Points',
    where: `${q('room.decor')} under the room (balance and items); ${q('room.rulesQ')} under it lists how to earn them`,
    how: [
      $t('room.rulesNote'),
      `Redeem an item with its ⭐ button; an owned item switches between ${q('room.placed')} and ${q('room.stored')}. ${q('app.reset')} clears points too.`,
    ],
    now: {
      point_count: s.points,
      earn: DATA.POINT_RULES.map(([what, n]) => `${what}: +${n}`),
      decor: DATA.DECOR.map(d => {
        const owned = s.decor.owned.includes(d.id);
        const status = owned ? (s.decor.hidden.includes(d.id) ? 'owned, stored' : 'owned, in the room')
          : s.points >= d.cost ? 'can redeem now' : `needs ${d.cost - s.points} more`;
        return `${d.icon} ${d.name}: ${d.cost} points (${status})`;
      }),
    },
  }),

  profile: s => ({
    title: 'Your financial profile (and other things called a profile)',
    where: `${q('panel.profile.title')}, right-hand panel`,
    how: [
      `${q('panel.profile.edit')}: income (monthly, after tax), fixed bills, everyday spending, debt payments, account balances and the chequing buffer; a blank amount stays unknown. ${PREVIEWED} The coach then rechecks the whole plan.`,
      `${q('panel.editor.about.title')} (top of the editor): age, household, the child’s age (blank: no child, no education goal), who relies on the income, how steady it is. These set the retirement and education years and the suggested emergency fund.`,
      `${q('panel.start.label', { name: $t(`panel.start.name.${startOf(s)}`) })} · ${q('panel.start.change')}, under the amounts: a sample, or ${q('coach.start.pick.blank')} asked one at a time (a skipped one stays unknown). Change works only during the opening questions, before any number changes; later, ${q('app.reset')} starts over.`,
      `${q('payday.open')}: record the day a salary arrived and how the user means to split it. No money moves and no balance changes.`,
      `${q('cgeb.open')}: check a CRA notice for the Canada Groceries and Essentials Benefit against the app’s estimate, and record a deposit that arrived.`,
      'The AI coach can propose everyday spending, debt payment and monthly saving amounts on a card; income, bills and balances change only in the editor.',
      `Not money: the avatar is ${q('room.dressUp')} in My room; coach settings are on ${q('panel.rules.title')}; ${q('app.reset')} (top right) clears everything and restarts the opening questions.`,
    ],
  }),

  budget: () => ({
    title: 'Budgets and the monthly split',
    where: `${q('panel.alloc.title')} and ${q('panel.profile.title')}, right-hand panel`,
    how: [
      `${q('panel.alloc.title')}: a slider for each monthly saving (emergency fund, education, retirement); ${q('engine.names.fund')} gets what’s left. ${PREVIEWED}`,
      `Everyday spending budgets: ${q('panel.profile.title')} → ${q('panel.profile.edit')}. A purchase’s budget is its price: ${q('panel.goals.title')} → ${q('wish.edit')}.`,
      `The AI coach can preview a change to a monthly saving, a spending budget, a debt payment, a purchase’s price or month, or the emergency fund size, and show a card; nothing changes until the user clicks ${q('card.adjust.ok')}.`,
      `The monthly review (${topicName('review')}, or “How did this month go?”) compares spending with the budgets, using sample transactions.`,
    ],
  }),

  wishes: () => ({
    title: 'Purchase wishes and long-term goals',
    where: `${q('panel.goals.title')}, right-hand panel; the ${topicName('purchase')} topic`,
    how: [
      'Add: the user tells the coach the item, its price and when they want it. The AI coach shows a card and adds it only when the user confirms. The right-hand panel has no add button.',
      `In ${topicName('purchase')}, ${q('coach.pu.editBudget')} (offered after options are compared) opens an editable list: price, monthly cost, month, ${q('card.pu.canWait')}, ${q('card.pu.remove')}, and ${q('card.pu.add')} for a new item; then ${q('card.pu.recalc')}.`,
      `${q('panel.goals.title')} → ${q('wish.edit')}: each wish’s price and month, the education savings goal and the retirement age. ${PREVIEWED}`,
      `Remove: ask the coach (it shows a card), or ${q('card.pu.remove')} in the editable list.`,
      `Tapping a wish opens ${topicName('purchase')}. Options A–D are compared there; picking one and clicking ${q('card.confirm.ok')} saves the plan as dated tasks.`,
      `After buying, the user ticks its task: a form asks what was paid, and ${q('app.buy.ok')} only records it (no money moves).`,
    ],
  }),

  tasks: s => ({
    title: 'Tasks and reminders',
    where: `${q('panel.tasks.title')}, right-hand panel; the calendar in My room lists them in the chat`,
    how: [
      'Confirming a plan adds its dated tasks here, with a monthly review reminder.',
      `${q('panel.tasks.add')}: the user’s own reminder (what, when, repeat weekly or monthly).`,
      `Tick the box when done (a purchase task asks what was paid first); ⏭ ${q('panel.tasks.snooze')}; 💬 ${q('panel.tasks.chat')}.`,
      `${q('panel.tasks.export')}: an .ics file for a phone or computer calendar. Reminders pop up only while this page is open.`,
      `${q('transactions.open')}: check a sample statement against the plan’s steps; it saves only whether each step was found.`,
      'Finishing a task earns points. The AI coach can’t add, move or tick tasks.',
    ],
    now: { open_task_count: s.tasks.filter(k => k.status === 'todo').length },
  }),

  numbers: () => ({
    title: 'How a number is worked out',
    where: `any amount with a dotted underline: on cards in the chat, and in ${q('panel.profile.title')} and ${q('panel.alloc.title')}`,
    how: [
      `Tap it for ${q('calc.ui.title')}: the formula, each input marked ${q('calc.ui.kind.fact')}, ${q('calc.ui.kind.setting')}, ${q('calc.ui.kind.rule')} or ${q('calc.ui.kind.calc')}, the assumptions and the date. Inputs open further; ${q('calc.ui.back')} goes back.`,
      `${q('card.sc.basisBtn')} next to each option on the options card: the numbers it uses, its assumptions and what it keeps.`,
      `${q('coach.did')} above each reply lists what the coach read and calculated; ${q('panel.checks.title')} on the right is rechecked after every change.`,
      'Amounts in the AI coach’s sentences can’t be tapped, but each one is checked against the calculator before it’s shown. The calculator leaves out interest, returns and inflation.',
    ],
  }),

  topics: s => ({
    title: 'The chat and its topics',
    where: 'the chat, middle column',
    how: [
      `The tabs above the chat are topics; each keeps its own progress, and all share one profile and budget. ＋ (${q('coach.newTopic')}) shows suggested questions.`,
      `The steps under a topic’s title: ${($t('data.phases') as string[]).join(' → ')}.`,
      'The user taps an answer under a question or types. Cards are drawn by the app; anything that saves needs the user’s click.',
      `${q('attachments.add')} (next to the message box, AI coach only): up to 3 PDF, image or TXT files such as a bill or statement. The coach reads them and lists money in and out, categories and unpaid items; the analysis changes nothing in the profile, balances or tasks.`,
    ],
    now: { topics_open: s.threadOrder.map(id => s.threads[id]?.title).filter(Boolean) },
  }),

  planning: s => {
    const { shown, more } = splitModules(s, DATA.CATEGORIES, c => c.key);
    const guides = chosenSegments(s).map(id => $t(`coach.seg.name.${id}`) as string);
    return {
      title: 'The six planning areas and the guide',
      where: `${q('card.six.title')}, right-hand panel`,
      how: [
        'Taxes, Estate, Protection, Retirement, Education and Investing, each showing how much of what it needs is known. Tapping one opens its topic: one question, then what a change affects.',
        `The guide line (${q('panel.guide.label', { guide: guides.join(' + ') || $t('panel.guide.none') })} · ${q('panel.guide.change')}) picks ${quoted(Object.values($t('coach.seg.name') as Record<string, string>))} or both. A guide changes which questions and areas come first, not the numbers or the plan; the other areas are under “More areas”.`,
        `With the starting-out guide, ${q('panel.forYou.title')} at the top shows a benefit you only get by filing a tax return, and a first emergency fund.`,
        'Investing explains account types and general principles, never specific products.',
      ],
      now: { guide: guides.length ? guides : 'none', areas_shown_first: shown.map(c => c.name), more_areas: more.map(c => c.name) },
    };
  },

  taxes: s => {
    // the same count as the tax box in the room (room.js)
    const docs = s.tax.docs as { status: string }[], ready = docs.filter(d => d.status === 'verified' || d.status === 'na').length;
    return {
      title: 'Taxes',
      where: `the ${topicName('tax')} topic: the ${q('room.taxDocs')} box in My room, Taxes in the planning areas, or ask the coach`,
      how: [
        'The coach confirms the tax year and province, lists the documents (last year’s notice of assessment, pay stubs, T4 slips, receipts) and what’s missing, and asks the user to check each number it read.',
        'Missing receipts can be uploaded (sample files in this demo); then it prepares a draft and a review checklist. Checking a document earns points.',
        'Filing is the user’s to do, with certified tax software or a tax preparer. The app doesn’t file, doesn’t send anything to CRA and doesn’t work out the tax owed or the refund.',
      ],
      now: { documents_ready: `${ready} of ${docs.length}` },
    };
  },

  coach: s => {
    const P = $t('card.prefs'), c = coachOf(s);
    return {
      title: 'My coach: preferences and rules',
      where: `${q('panel.rules.title')}, right-hand panel → ${q('panel.rules.edit')}`,
      how: [
        `When money is short: ${quoted(Object.values(P.tradeoff as Record<string, string>))}. Explanations: ${quoted(Object.values(P.depth as Record<string, string>))}.`,
        `${P.rulesQ}: ${quoted(Object.values($t('memory.rule') as Record<string, string>))}. Turning one on or off there, or keeping one a topic offers, shows a confirmation card first.`,
        `${q('card.memory.manage')} in ${q('panel.profile.title')}: pause one (it stops filtering options; it can be turned back on) or delete it (the AI coach also forgets earlier conversations in every topic, though the chat stays; old cards can’t restore it).`,
        'These change what the coach suggests first and how much it explains, not the numbers. The AI coach can’t change them.',
      ],
      now: {
        when_money_is_short: P.tradeoff[c.tradeoff ?? 'none'], explanations: P.depth[c.depth], rules_on: activeRules(s).map(m => $t(`memory.rule.${m.key}`)),
        rules_paused: (Object.keys(RULES) as RuleKey[]).filter(k => latestRule(s, k)?.status === 'disabled').map(k => $t(`memory.rule.${k}`)),
      },
    };
  },

  data: () => ({
    title: 'Your data and this demo',
    where: 'the top bar',
    how: [
      'A demo in Canadian dollars, starting from sample numbers or the user’s own; “today” is fixed.',
      `Progress is saved only in this browser: no accounts, logins or syncing. ${q('app.reset')} (top right) clears everything.`,
      'Nothing is connected to a bank, a brokerage or CRA.',
      'The top bar shows whether the AI coach or the rule-based coach is on; clicking it lets the user connect their own OpenRouter account. Buttons and cards always follow fixed rules.',
    ],
  }),
};

// What people ask for that the app doesn't do. The coach says so and, where it can be done outside the app, gives steps.
const NOT_IN_APP = [
  'Moving money (transfers, payments, deposits): the user does it in their bank; the app only records what they report.',
  'Connecting to a bank, a brokerage or CRA (a bill or statement can be attached in the chat for a read-only analysis).',
  'Filing taxes or working out the tax owed or the refund.',
  'Buying or selling investments, or recommending specific products, funds, banks or apps.',
  'Projecting investment returns, interest or inflation.',
  'Texts, emails or push notifications (reminders can be exported to a calendar).',
  'Accounts, logins, sharing with a partner, or syncing across devices.',
  'Exchanging points for cash, gift cards or anything outside the room.',
  'Languages other than English.',
  'The AI coach changing anything itself: it only shows cards the user confirms; it can’t add reminders, tick tasks, or change settings or rules.',
];

/** What app_help returns: one topic, or all of them; the layout and what the app can't do are always included */
export function appHelp(s: State, topic?: HelpTopic) {
  const ids = topic ? [topic] : [...HELP_TOPICS];
  return {
    layout: `On a computer: ${q('app.colRoom')} on the left, the chat in the middle, ${q('app.colPlan')} on the right (the right-hand panel). `
      + `On a phone these are the tabs ${q('app.tabRoom')}, ${q('app.tabCoach')} and ${q('app.tabPlan')}. `
      + `Edits in the right-hand panel wait in a bar at its bottom: ${q('panel.draft.ok')} saves them all at once, ${q('panel.draft.cancel')} drops them, ${q('panel.draft.review')} lists them with their impact.`,
    sections: ids.map((id): HelpSection => ({ topic: id, ...SECTIONS[id](s) })),
    ...(topic && { other_topics: HELP_TOPICS.filter(t => t !== topic) }),
    not_in_the_app: NOT_IN_APP,
    note: 'Answer from this: where it is and the steps, with the names in quotes as the page shows them. If it isn’t described here, the app doesn’t have it: say so, and don’t describe a button, menu or setting that isn’t listed.',
  };
}
