// What the /score screen, the webapp's analysis cards and the API's Quick Scan Report say about a Layer 1 result: the
// one copy (the security and architecture review of 2026-12-01). Arca-front imports it from here; the API's PDF builds on
// it and only words the same facts in the third person. A sentence about a scan changes here, and both say it.

import type { Layer1Result } from "./layer1.js";

// Turning the engine's signals into sentences is copy, not scoring. Every card is anchored to
// a rule the engine actually scored, and `positive` comes from the sign of that rule's points,
// so the front never decides on its own whether a finding is good or bad. A rule the engine
// could not evaluate (points === null) produces no card: we say nothing rather than guess.

export type SignalView = {
  id: string;
  label: string;
  source: string;
  positive: boolean;
};

type Signals = Layer1Result["signals"];

const WEBSITE = "Website scan";
const BAR = "Florida Bar";
const AVVO = "Avvo";

const percent = (value: number) => `${Math.round(value * 100)}%`;
const rounded = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1));

/** One entry per scoring rule. `label` returns null when the evidence cannot be phrased
    honestly, which drops the card rather than shipping a vague one. */
const DESCRIPTORS: Array<{ rule: string; source: string; label: (s: Signals) => string | null }> = [
  {
    rule: "W1",
    source: WEBSITE,
    label: ({ website }) => {
      const { found, depth } = website.W1_aiPolicy;
      if (found === null) return null;
      if (!found) return depth === "mention_only"
        ? "AI is mentioned on the website, but no usage policy is published"
        : "No AI usage policy found on the website";
      return depth === "comprehensive"
        ? "Comprehensive AI usage policy published on the website"
        : "AI usage policy published on the website";
    },
  },
  {
    rule: "W2",
    source: WEBSITE,
    label: ({ website }) => {
      const { found, tools } = website.W2_aiInServices;
      if (found === null) return null;
      if (!found) return "No AI tooling named in client-facing services";
      const named = tools?.length ? `: ${tools.slice(0, 3).join(", ")}` : "";
      return `AI tooling named in client-facing services${named}`;
    },
  },
  {
    rule: "W3",
    source: WEBSITE,
    label: ({ website }) => website.W3_aiDisclosure.found === null ? null
      : website.W3_aiDisclosure.found
        ? "Client-facing AI disclosure published"
        : "No client-facing AI disclosure found",
  },
  {
    rule: "W4",
    source: WEBSITE,
    label: ({ website }) => {
      const { found, count } = website.W4_aiBlog;
      if (found === null) return null;
      if (!found) return "No AI-related writing published";
      return count ? `${count} AI-related article${count === 1 ? "" : "s"} published` : "AI-related writing published";
    },
  },
  {
    rule: "W6",
    source: WEBSITE,
    label: ({ website }) => {
      const { found, mentionsClientData } = website.W6_privacyPolicy;
      if (found === false) return "No privacy policy found on the website";
      if (found === true && mentionsClientData === false) return "Privacy policy does not cover client data";
      if (found === true && mentionsClientData === true) return "Privacy policy covers client data handling";
      return null;
    },
  },
  {
    rule: "W7",
    source: WEBSITE,
    label: ({ website }) => {
      const quality = website.W7_websiteQuality;
      if (quality === null) return null;
      if (quality === "robust") return "Substantial public website";
      if (quality === "minimal") return "Minimal public website";
      return "Standard public website";
    },
  },
  {
    rule: "W5a",
    source: WEBSITE,
    label: ({ website }) => {
      const quality = website.W5a_teamPageQuality;
      if (quality === null) return null;
      if (quality === "detailed") return "Detailed team page with attorney profiles";
      if (quality === "no_team_page") return "No team page published";
      return "Team page lists names only";
    },
  },
  {
    rule: "W8",
    source: WEBSITE,
    label: ({ website }) => website.W8_firmEstablished === null ? null
      : `Firm established in ${website.W8_firmEstablished}`,
  },
  {
    rule: "W9_A2",
    source: WEBSITE,
    label: ({ website, avvo }) => website.W9_practiceAreas === null || avvo.A2_practiceAreas === null ? null
      : "Practice areas on the website match the directory record",
  },
  {
    rule: "B1",
    source: BAR,
    label: ({ bar }) => bar.B1_allActive === null ? null
      : bar.B1_allActive
        ? "Every matched attorney is in active bar standing"
        : "At least one matched attorney is not in active standing",
  },
  {
    rule: "B2_clean",
    source: BAR,
    label: ({ bar }) => bar.B2_worstDisciplinary === null ? null
      : bar.B2_worstDisciplinary === "none"
        ? "No disciplinary history on record"
        : `Disciplinary history on record: ${bar.B2_worstDisciplinary}`,
  },
  {
    rule: "B2_sanction",
    source: BAR,
    label: ({ bar }) => bar.B2_worstDisciplinary && bar.B2_worstDisciplinary !== "none"
      ? `Recent sanction on record: ${bar.B2_worstDisciplinary}`
      : null,
  },
  {
    rule: "B3",
    source: BAR,
    label: ({ bar }) => bar.B3_consistency === null ? null
      : `${percent(bar.B3_consistency)} of the firm's attorneys matched a bar record`,
  },
  {
    rule: "B4",
    source: BAR,
    label: ({ bar }) => bar.B4_avgExperience === null ? null
      : `${rounded(bar.B4_avgExperience)} years average time since admission`,
  },
  {
    rule: "A1",
    source: AVVO,
    label: ({ avvo }) => avvo.A1_avgRating === null ? null
      : `Average peer rating of ${rounded(avvo.A1_avgRating)} out of 10`,
  },
  {
    rule: "A3",
    source: AVVO,
    label: ({ avvo }) => {
      const { A3_avgReviewRating: rating, A3_totalReviews: total } = avvo;
      if (rating === null || total === null) return null;
      if (total === 0) return "No client reviews published";
      return `${total} client review${total === 1 ? "" : "s"}, averaging ${rounded(rating)} out of 5`;
    },
  },
  {
    rule: "A6",
    source: AVVO,
    label: ({ avvo }) => {
      if (avvo.A6_hasAwards === null) return null;
      if (!avvo.A6_hasAwards) return "No peer awards recorded";
      return avvo.A6_topAward ? `Peer award: ${avvo.A6_topAward}` : "Peer awards recorded";
    },
  },
];

// With attorneys licensed outside Florida, the engine measured B3 on the firm's Florida attorneys only (DN-12 §15 in
// Arca-back), so the card says whose share it is.
const floridaShare = ({ bar }: Signals) => bar.B3_consistency === null ? null
  : `${percent(bar.B3_consistency)} of the firm's Florida attorneys matched a Florida Bar record`;

export function signalsToCards(result: Layer1Result): SignalView[] {
  // The engine already decided what each rule was worth. Collect those verdicts once.
  const points = new Map<string, number>();
  for (const category of Object.values(result.preScore.categories)) {
    for (const rule of category.rules) {
      if (rule.points !== null) points.set(rule.id, rule.points);
    }
  }

  const cards: SignalView[] = [];
  for (const descriptor of DESCRIPTORS) {
    const score = points.get(descriptor.rule);
    if (score === undefined) continue;
    const label = descriptor.rule === "B3" && result.preScore.flags.includes("ATTORNEYS_OUTSIDE_FLORIDA")
      ? floridaShare(result.signals)
      : descriptor.label(result.signals);
    if (label === null) continue;
    cards.push({ id: descriptor.rule, label, source: descriptor.source, positive: score > 0 });
  }

  // What is carrying the score reads first, the same order the screen used with mock data.
  return [...cards.filter(card => card.positive), ...cards.filter(card => !card.positive)];
}

// Everything the /score screen renders, derived in one place so the null handling is written
// once and can be tested without a browser. Layer 1 leaves a field null whenever it could not
// observe it, and `identity` can be null outright, so almost nothing here is guaranteed.

export type CategoryView = {
  key: string;
  label: string;
  score: number | null;
  max: number;
  /** KNOWN, PARTIAL or UNKNOWN. A partial category scored only the rules it could evaluate. */
  status: string;
  /** false: shown as context and not part of the score. Since bank 4.0 (contracts 0.6.0) that is Reputation. */
  scored: boolean;
};

/** Which of the three evidence cases /score tells the visitor about. `gaps` holds one plain
    sentence per kind of gap, and only for `limited`: an unreadable website is the one cause
    behind everything else that is missing, so it is said once. */
export type EvidenceView = {
  kind: "complete" | "limited" | "website_unavailable";
  gaps: string[];
};

/** Why /score shows no number and no tier. `website_unavailable`: the firm website could not be read at all, so there is
    no public evidence and the assessment scores the answers alone (DN-12 §14). `thin_evidence`: too little was seen to
    rate the firm (DN-12 §12). */
export type NotRatedView = { reason: "website_unavailable" } | { reason: "thin_evidence"; evaluated: number };

export type ScoreView = {
  firm: {
    name: string | null;
    city: string | null;
    state: string | null;
    attorneys: number | null;
    practice: string | null;
  };
  score: number | null;
  tier: Layer1Result["preScore"]["tier"];
  confidence: string;
  categories: CategoryView[];
  signals: SignalView[];
  evidence: EvidenceView;
  /** Layer 1 could not underwrite on this evidence, so no commercial decision is shown
      (CLAUDE.md §7: an insurer does not imply a decision it has not made). */
  decisionWithheld: boolean;
  /** Set when the score is withheld: the number and the tier are not shown, only why. Null when the firm is rated. */
  notRated: NotRatedView | null;
  /** The line that says Professional Standing covers Florida only, when some of the firm's attorneys are licensed
      elsewhere and were left out of the Florida Bar rules. Null otherwise. */
  floridaOnly: string | null;
};

type PreScore = Pick<Layer1Result["preScore"], "confidence" | "categories" | "flags">;

/** How many of the four Layer 1 categories the scan could evaluate, in full or in part. */
export function evaluatedAreas(preScore: PreScore): number {
  return Object.values(preScore.categories).filter(category => category.status !== "UNKNOWN").length;
}

/**
 * Too little evidence to present the score and tier as a judgement of the firm: low confidence and fewer than half of
 * the four categories evaluated. The live scan of hklaw.com printed 3 / 100, CRITICAL, from one partial category; that
 * was a gap in what we could see, not a verdict. An unreadable website (WEBSITE_UNAVAILABLE) is left to its sibling
 * state, which has its own words (`notRated.reason`). The Quick Scan PDF applies the same rule
 * (apps/api/src/report/quick-scan.ts in Arca-back).
 */
export function hasInsufficientEvidence(preScore: PreScore): boolean {
  return preScore.confidence === "LOW"
    && evaluatedAreas(preScore) < 2
    && !preScore.flags.includes("WEBSITE_UNAVAILABLE");
}

/** The API's flag for a firm with attorneys licensed outside Florida: they neither add to nor subtract from the Florida
    Bar rules (DN-12 §15 in Arca-back). */
export const ATTORNEYS_OUTSIDE_FLORIDA = "ATTORNEYS_OUTSIDE_FLORIDA";

// The API puts the count in the reason of rule B3, a free string of the contract, in this one sentence.
const OUTSIDE_COUNT = /(\d+) of (\d+) website attorneys are licensed outside /;

/** How many of the firm's attorneys the Florida Bar rules left out as licensed elsewhere, out of how many. Null without
    the flag or when the count cannot be read. The Quick Scan PDF reads it the same way (outsideBarState in @arca/scoring). */
export function attorneysOutsideFlorida(preScore: Pick<PreScore, "categories" | "flags">): { outside: number; total: number } | null {
  if (!preScore.flags.includes(ATTORNEYS_OUTSIDE_FLORIDA)) return null;
  const reason = preScore.categories.professionalStanding.rules.find(rule => rule.id === "B3")?.reason ?? "";
  const found = OUTSIDE_COUNT.exec(reason);
  return found ? { outside: Number(found[1]), total: Number(found[2]) } : null;
}

/** The line /score shows for that flag. The PDF says the same in the third person (FLORIDA_ONLY_NOTE in Arca-back). */
export function floridaOnlyNote(count: { outside: number; total: number } | null): string {
  return count
    ? `Professional Standing covers Florida only. ${count.outside} of your ${count.total} attorneys are licensed outside `
      + "Florida, so they were not scored against the Florida Bar."
    : "Professional Standing covers Florida only. Attorneys licensed outside Florida were not scored against the Florida Bar.";
}

/** The sentence that stands in for the score when it is not shown. The PDF prints the same words. */
export function notRatedSentence(evaluated: number): string {
  return evaluated === 0
    ? "We could not evaluate any of the 4 areas from public sources, so we are not showing a score."
    : `We could evaluate only ${evaluated} of 4 areas from public sources, so we are not showing a score.`;
}

/** The one notice /score shows when the firm website could not be read at all: low confidence, not high risk (DN-12 §14).
    The Quick Scan PDF says the same in the third person. */
export const WEBSITE_UNREAD_NOTICE = "We could not read your firm's website, so we have no public evidence to score. "
  + "The assessment below gives you a score based on your answers, marked as low confidence.";

/** Why there is no score, in one sentence: what the webapp cards print in the place of the number. */
export function notRatedText(notRated: NotRatedView): string {
  return notRated.reason === "website_unavailable"
    ? "We could not read your firm's website, so we have no public evidence to score."
    : notRatedSentence(notRated.evaluated);
}

// The four categories Layer 1 measures, with the weight each carries. These are not the six
// Layer 2 domains: Layer 1 never observes oversight, training or incident preparedness.
const CATEGORIES: Array<{ key: keyof Layer1Result["preScore"]["categories"]; label: string }> = [
  { key: "aiGovernance", label: "AI Governance & Policy" },
  { key: "professionalStanding", label: "Professional Standing" },
  { key: "reputation", label: "Reputation" },
  { key: "firmMaturity", label: "Firm Maturity" },
];

// How each directory reads in a sentence: as its subject, and after "look your firm up".
const DIRECTORIES = [
  { key: "bar", name: "the Florida Bar register", where: "in the Florida Bar register" },
  { key: "avvo", name: "Avvo", where: "on Avvo" },
] as const;

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

// Copy, like signals-view.ts: the source statuses are the API's, the words are ours. The API's
// own codes and reasons are written for operators and never reach the visitor.
function adaptEvidence(result: Layer1Result, incomplete: boolean): EvidenceView {
  const { sources, preScore } = result;
  const websiteRead = sources.website.status === "ok" || sources.website.status === "partial";
  if (preScore.flags.includes("WEBSITE_UNAVAILABLE") || !websiteRead) return { kind: "website_unavailable", gaps: [] };

  const directories = (wanted: (status: string) => boolean) =>
    DIRECTORIES.filter(({ key }) => wanted(sources[key].status));
  const unanswered = directories(status => status === "error" || status === "timeout");
  const partlyRead = directories(status => status === "partial");
  const notSearched = directories(status => status === "skipped");
  const gaps = [
    sources.website.status === "partial" ? "We could only read part of your website." : null,
    unanswered.length ? sentence(`${unanswered.map(({ name }) => name).join(" and ")} did not answer`) : null,
    partlyRead.length ? sentence(`${partlyRead.map(({ name }) => name).join(" and ")} answered only in part`) : null,
    notSearched.length ? sentence(`we could not look your firm up ${notSearched.map(({ where }) => where).join(" or ")}`) : null,
  ].filter((gap): gap is string => gap !== null);

  return { kind: incomplete ? "limited" : "complete", gaps };
}

export function adaptScore(result: Layer1Result, status: "COMPLETED" | "PARTIAL"): ScoreView {
  const { preScore, identity, signals, multipliers, sources } = result;
  // The scan finished without every source answering, so the score rests on less evidence: it picks evidence.kind.
  const incomplete = status === "PARTIAL"
    || Object.values(sources).some(source => source.status !== "ok")
    || preScore.flags.includes("INCOMPLETE_SOURCES");

  const evidence = adaptEvidence(result, incomplete);

  return {
    firm: {
      // Falling back to the domain keeps the header honest when identity extraction failed:
      // it is the one thing we always know, because it is what was scanned.
      name: identity?.firmName ?? result.domain,
      city: identity?.city ?? null,
      state: multipliers.jurisdiction.known ? multipliers.jurisdiction.state : null,
      attorneys: signals.website.W5_teamSize,
      practice: multipliers.practiceArea.known ? multipliers.practiceArea.area : null,
    },
    score: preScore.total,
    tier: preScore.tier,
    confidence: preScore.confidence,
    categories: CATEGORIES.map(({ key, label }) => {
      const category = preScore.categories[key];
      return { key, label, score: category.score, max: category.max, status: category.status, scored: category.scored !== false };
    }),
    signals: signalsToCards(result),
    evidence,
    decisionWithheld: preScore.assessmentStatus === "INSUFFICIENT_EVIDENCE" || preScore.decision === "UNKNOWN",
    // An unreadable website comes first, also one that failed without the flag: there is no public evidence at all.
    notRated: evidence.kind === "website_unavailable"
      ? { reason: "website_unavailable" }
      : hasInsufficientEvidence(preScore)
        ? { reason: "thin_evidence", evaluated: evaluatedAreas(preScore) }
        : null,
    // An unreadable website has no Professional Standing to qualify.
    floridaOnly: preScore.flags.includes(ATTORNEYS_OUTSIDE_FLORIDA) && evidence.kind !== "website_unavailable"
      ? floridaOnlyNote(attorneysOutsideFlorida(preScore))
      : null,
  };
}
