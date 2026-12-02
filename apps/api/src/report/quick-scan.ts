import { adaptScore, evaluatedAreas, hasInsufficientEvidence, type Layer1Result } from '@arca/contracts';
import { ATTORNEYS_OUTSIDE_FLORIDA, WEBSITE_UNAVAILABLE, outsideBarState } from '@arca/scoring';
import { BASE_STYLE, COLORS, escape, isoDay, longDate } from './layout.js';

// The Quick Scan Report: the /score screen on one A4 page. Every sentence comes from adaptScore
// and signalsToCards, the same code the screen renders, so the PDF can never say more than the
// scan observed. The page is self-contained: no external font, image or script is fetched.

const TIER_LINES: Record<string, string> = {
  FORTRESS: 'Strong public governance signals',
  FORTIFIED: 'Solid public signals with room to improve',
  GUARDED: 'Mixed public signals',
  EXPOSED: 'Weak public signals',
  CRITICAL: 'Very few positive public signals',
  UNKNOWN: 'Not enough public evidence to place the firm in a tier',
};

// What the report says in the place of the score when the firm website could not be read at all (WEBSITE_UNAVAILABLE): the
// /score notice in the third person (DN-12 §14). Low confidence, not high risk: no number, no tier, no manual review.
export const WEBSITE_UNREAD_NOTE = "We could not read the firm's website, so there is no public evidence to score. " +
  "A full assessment gives a score based on the firm's answers, marked as low confidence.";

/**
 * What the report says when some of the firm's attorneys are licensed outside Florida (flag ATTORNEYS_OUTSIDE_FLORIDA,
 * DN-12 §15): the Bar rules counted only the others. The count comes from the B3 rule's reason; without it the sentence
 * says the same without a number. /score says it in the second person (floridaOnlyNote in Arca-front lib/api/adapt.ts).
 */
export const FLORIDA_ONLY_NOTE = (count: { outside: number; total: number } | null) => count
  ? `Professional Standing covers Florida only. ${count.outside} of the firm's ${count.total} attorneys are licensed outside ` +
    'Florida, so they were not scored against the Florida Bar.'
  : 'Professional Standing covers Florida only. Attorneys licensed outside Florida were not scored against the Florida Bar.';

type PreScore = Pick<Layer1Result['preScore'], 'confidence' | 'categories' | 'flags'>;

// The thin-evidence rule and the count of evaluated areas are the ones /score uses, from @arca/contracts (views.ts).

/**
 * Why the report shows no number and no tier, or null when it shows them. An unreadable website comes first: there is no
 * public evidence at all, and the assessment scores the answers alone (DN-12 §14). Then thin evidence (§12). The front
 * draws the same two states (`notRated` in Arca-front lib/api/adapt.ts).
 */
export function scoreWithheld(preScore: PreScore): 'WEBSITE_UNAVAILABLE' | 'INSUFFICIENT_EVIDENCE' | null {
  if (preScore.flags.includes(WEBSITE_UNAVAILABLE)) return 'WEBSITE_UNAVAILABLE';
  return hasInsufficientEvidence(preScore) ? 'INSUFFICIENT_EVIDENCE' : null;
}

// The words /score shows in the place of the score, with the assessment named the way the footer names it.
function notRatedNote(evaluated: number) {
  return [evaluated === 0
    ? 'We could not evaluate any of the 4 areas from public sources, so we are not showing a score.'
    : `We could evaluate only ${evaluated} of 4 areas from public sources, so we are not showing a score.`,
  'A full assessment fills in what public sources cannot show.'].join(' ');
}

const SOURCE_NAMES: Record<string, string> = { website: 'Firm website', bar: 'Florida Bar', avvo: 'Avvo' };

function sourceLine(name: string, source: Layer1Result['sources'][keyof Layer1Result['sources']]) {
  const searched = source.attorneysSearched ?? null;
  const found = source.attorneysFound ?? null;
  const coverage = searched && found !== null ? `, ${found} of ${searched} attorneys matched` : '';
  // A directory that was skipped was never asked, so it was not unavailable. It is said the way /score says it ("We
  // could not look your firm up on Avvo."), whatever the reason: INSUFFICIENT_IDENTITY also covers a firm that was
  // identified but has no attorney names and no verified city, so "the firm could not be identified" would be false.
  const state = source.status === 'ok' ? 'complete' : source.status === 'partial' ? 'partial'
    : source.status === 'skipped' ? 'not searched; we could not look the firm up there' : 'unavailable';
  return `${SOURCE_NAMES[name] ?? name}: ${state}${coverage}`;
}

// The scan day in Florida, where the firms are (layout.ts): the same day the report prints.
export function reportFilename(result: Layer1Result) {
  return `arca-quick-scan-${result.domain}-${isoDay(result.meta.completedAt)}.pdf`;
}

export function renderQuickScanHtml(result: Layer1Result, status: 'COMPLETED' | 'PARTIAL') {
  const view = adaptScore(result, status);
  const date = longDate(result.meta.completedAt);
  const place = [view.firm.city, view.firm.state].filter(Boolean).join(', ');
  const facts = [place, view.firm.practice, view.firm.attorneys ? `${view.firm.attorneys} attorneys` : null].filter(Boolean) as string[];
  // When the firm name fell back to the domain, the title already is the domain: the line under it does not repeat it.
  const details = [...(view.firm.name === result.domain ? [] : [result.domain]), ...facts];
  // signalsToCards already says the bar-record share is of the Florida attorneys when some are licensed elsewhere.
  const floridaOnly = result.preScore.flags.includes(ATTORNEYS_OUTSIDE_FLORIDA);
  const signals = view.signals;
  const helping = signals.filter(signal => signal.positive);
  const holding = signals.filter(signal => !signal.positive);
  const list = (items: typeof helping, mark: string) => items.length
    ? `<ul>${items.map(item => `<li><span class="dot" style="background:${mark}"></span><span>${escape(item.label)} <em>${escape(item.source)}</em></span></li>`).join('')}</ul>`
    : '<p class="none">Nothing observed.</p>';
  // With the website unread the score block says why, so the generic notice about incomplete sources is not repeated.
  // Nothing here names a decision or a price.
  const withheld = scoreWithheld(result.preScore);
  const notes = [
    withheld === 'WEBSITE_UNAVAILABLE' ? null
      : view.evidence.kind !== 'complete' ? `Some sources did not answer in full${withheld ? '.' : ', so this score rests on partial evidence.'}` : null,
    view.decisionWithheld ? 'There is not enough public evidence yet for an underwriting decision.' : null,
    floridaOnly && withheld !== 'WEBSITE_UNAVAILABLE' ? FLORIDA_ONLY_NOTE(outsideBarState(result.preScore)) : null,
  ].filter(Boolean) as string[];

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Arca Quick Scan Report: ${escape(view.firm.name ?? result.domain)}</title>
<style>${BASE_STYLE}</style></head>
<body>
  <header><span class="brand">Arca</span><span class="kind">Quick Scan Report</span></header>
  <h1>${escape(view.firm.name ?? result.domain)}</h1>
  <div class="meta">${details.length ? `${escape(details.join(' · '))}<br>` : ''}Scanned ${escape(date)}</div>

  <section class="score">${withheld === 'WEBSITE_UNAVAILABLE'
    // No number and no tier: with no public evidence a 0 and CRITICAL would read as a verdict. Low confidence instead.
    ? `
    <div><div class="tier">No score from public evidence</div><div class="tier-line">${escape(WEBSITE_UNREAD_NOTE)}</div>
      <div class="meta">Confidence: low</div></div>`
    : withheld
    // No number and no tier: on this little evidence they would read as a judgement of the firm.
    ? `
    <div><div class="tier">Not enough evidence to rate</div><div class="tier-line">${escape(notRatedNote(evaluatedAreas(result.preScore)))}</div></div>`
    : `
    <div class="total">${view.score === null ? '—' : view.score}<small> / 100</small></div>
    <div><div class="tier">${escape(view.tier)}</div><div class="tier-line">${escape(TIER_LINES[view.tier] ?? '')}</div>
      <div class="meta">Confidence: ${escape(view.confidence.toLowerCase())}</div></div>`}
  </section>
  ${notes.length ? `<ul class="notes">${notes.map(note => `<li>${escape(note)}</li>`).join('')}</ul>` : ''}

  <h2>AI Governance Score by category</h2>
  ${view.categories.map(category => {
    const share = category.score === null ? 0 : Math.max(0, Math.min(100, (category.score / category.max) * 100));
    // Reputation has been context only since bank 4.0 (contracts 0.6.0): said as /score says it.
    const caption = !category.scored ? 'context only, not scored'
      : category.status === 'KNOWN' ? null : category.status === 'PARTIAL' ? 'partial evidence' : 'not enough evidence';
    const partial = caption ? `<div class="partial">${caption}</div>` : '';
    return `<div class="category"><div>${escape(category.label)}${partial}</div><div class="bar"><span style="width:${share}%"></span></div><div class="points">${category.score ?? '—'} / ${category.max}</div></div>`;
  }).join('')}

  <div class="columns">
    <section><h2>What supports the score</h2>${list(helping, COLORS.cielo)}</section>
    <section><h2>What holds it back</h2>${list(holding, COLORS.oroOscuro)}</section>
  </div>

  <h2>Sources</h2>
  <ul class="sources">${(['website', 'bar', 'avvo'] as const).map(name => `<li>${escape(sourceLine(name, result.sources[name]))}</li>`).join('')}</ul>

  <footer>This pre-score is based only on public information observed on ${escape(date)}: the firm's website, the Florida Bar
  directory and Avvo. It is not an offer of insurance, a quote or an underwriting decision. A full assessment adds what public
  sources cannot show, such as how the firm reviews AI-assisted work. Scan ${escape(result.scanId)}.</footer>
</body></html>`;
}
