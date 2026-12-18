// Rule-based, evidence-first fact extraction (mirror of backend/app/intelligence/extraction.py).
// Every fact carries the verbatim sentence it came from. Nothing is inferred beyond the text.
const AGENT_PREFIX = /^\s*(agent|ism|advisor|counsel+or|rep|sales|me)\s*[:\-]/i;
const LEARNER_PREFIX = /^\s*(learner|customer|lead|student|prospect|caller|client)\s*[:\-]/i;
const MONEY = /(?<cur>₹|rs\.?|inr|usd|us\$|\$|aed|£|gbp|€|eur|sgd)\s?(?<amt>\d[\d,]*(?:\.\d+)?)|(?<amt2>\d[\d,]*(?:\.\d+)?)\s?(?<cur2>inr|rupees|usd|dollars|aed|dirhams|gbp|pounds|eur|euros)/gi;
const CUR_MAP: Record<string, string> = { "₹": "INR", rs: "INR", "rs.": "INR", inr: "INR", rupees: "INR", usd: "USD", "us$": "USD",
  $: "USD", dollars: "USD", aed: "AED", dirhams: "AED", "£": "GBP", gbp: "GBP", pounds: "GBP", "€": "EUR", eur: "EUR", euros: "EUR", sgd: "SGD" };

const RULES: [string, RegExp, string][] = [
  ["no_contact_request", /\b(don'?t|do not|stop|never)\s+(call|contact|message|email|whatsapp)|remove my (number|details)|unsubscribe/i, "learner"],
  ["enrolled_elsewhere", /\b(already|have)\s+(enrolled|joined|bought|purchased|signed up)\b/i, "any"],
  ["discount_discussed", /\b\d{1,2}\s?%\s?(off|discount)|\bdiscount|\bcoupon|\bscholarship/i, "any"],
  ["payment_plan", /\b(emi|instal+ments?|payment plan|pay in parts|part payment|loan)\b/i, "any"],
  ["competitor", /\b(other (institute|provider|platform|course)|another (institute|provider|course)|competitor|cheaper elsewhere|coursera|upgrad|great learning|edureka|udemy|udacity)\b/i, "any"],
  ["objection", /\b(too (expensive|costly|long)|can'?t afford|not affordable|expensive|worried|concern(ed)?|not sure|doubt|no time|too busy|not convinced|hesitant)\b/i, "learner"],
  ["decision_timeline", /\b(next (week|month|quarter|year)|this (week|month|weekend)|by (monday|tuesday|wednesday|thursday|friday|saturday|sunday|end of)|after (my |the )?(salary|exam|bonus|appraisal|holidays?)|in \d+ (days?|weeks?|months?)|tomorrow)\b/i, "any"],
  ["decision_maker", /\b(my (wife|husband|spouse|manager|boss|parents?|father|mother|dad|mom|company|employer|hr)|discuss (it )?with|ask my|need approval)\b/i, "learner"],
  ["eligibility", /\b(eligib\w*|prerequisite|qualif(y|ication)|degree required|experience required)\b/i, "any"],
  ["exam_requirement", /\b(exam|certification test|voucher|retake|pass rate)\b/i, "any"],
  ["batch_requirement", /\b(batch|weekend class|weekday class|cohort|start date|schedule|timings?)\b/i, "any"],
  ["duration_requirement", /\b(duration|how long|\d+\s?(weeks?|months?) (course|program))\b/i, "any"],
  ["curriculum_interest", /\b(curriculum|syllabus|modules?|topics covered|projects?)\b/i, "any"],
  ["background", /\b(i (work|am working) (as|in|at)|i'?m an? \w+|i am an? \w+|years of experience|my (role|job|background))\b/i, "learner"],
  ["goal", /\b(i want to|my goal|looking to|career (switch|change|growth)|promotion|upskill|get a job|transition)\b/i, "learner"],
  ["refund_or_retake", /\b(refund|money back|retake|guarantee)\b/i, "any"],
];
const PROMISE_AGENT = /\b(i('| wi)ll|i will|we('| wi)ll|we will|let me)\s+(send|share|call|check|confirm|arrange|get back|email|whatsapp|follow up|apply|hold|block)\b/i;
const LEARNER_COMMIT = /\b(i('| wi)ll|i will|i can)\s+(pay|enrol+|join|decide|confirm|call you|get back|discuss|check)\b/i;
const SPLIT = /(?<=[.!?])\s+|\n+/;

export type Fact = { fact_type: string; value: string; evidence_quote: string; speaker: string };

// Dialer transcripts label lines "[m:ss] Full Name: text". A named speaker who shares a name with the
// lead is the learner; any other named speaker is the ISM.
const NAMED_LINE = /^\s*\[\d{1,2}(?::\d{2}){1,2}\]\s*([^:\[\]]{2,60}?)\s*:/;
const nameTokens = (s: string) => new Set((s || "").toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length >= 3));
const speakerOf = (line: string, leadTokens: Set<string>) => {
  const body = line.replace(/^\s*\[[\d:]+\]\s*/, "");
  if (AGENT_PREFIX.test(body)) return "agent";
  if (LEARNER_PREFIX.test(body)) return "learner";
  const m = NAMED_LINE.exec(line);
  if (m && leadTokens.size) return [...nameTokens(m[1])].some(t => leadTokens.has(t)) ? "learner" : "agent";
  return "unknown";
};
const pyStrip = (s: string) => s.replace(/^[\s\u00a0]+|[\s\u00a0]+$/g, "");

export function extractFacts(text: string, evidenceSource: string, leadName = ""): Fact[] {
  if (!text) return [];
  const leadTokens = nameTokens(leadName);
  const facts: Fact[] = [];
  let speaker = "unknown";
  for (const raw of text.split(SPLIT)) {
    const sent = pyStrip(raw ?? "");
    if ([...sent].length < 3) continue;
    const sp = speakerOf(sent, leadTokens);
    if (sp !== "unknown") speaker = sp;
    const quote = [...sent].slice(0, 500).join("");
    const v240 = [...sent].slice(0, 240).join("");
    for (const m of sent.matchAll(MONEY)) {
      const g = m.groups!;
      const cur = (g.cur || g.cur2 || "").toLowerCase();
      const amt = (g.amt || g.amt2 || "").replace(/,/g, "");
      facts.push({ fact_type: "price_discussed", value: `${CUR_MAP[cur] ?? cur.toUpperCase()} ${amt}`, evidence_quote: quote, speaker });
    }
    for (const [ftype, rx, who] of RULES)
      if (rx.test(sent) && (who === "any" || speaker === who || speaker === "unknown"))
        facts.push({ fact_type: ftype, value: v240, evidence_quote: quote, speaker });
    if (PROMISE_AGENT.test(sent) && (speaker === "agent" || speaker === "unknown") && evidenceSource !== "ism_note_learner")
      facts.push({ fact_type: "promise_by_ism", value: v240, evidence_quote: quote, speaker });
    if (LEARNER_COMMIT.test(sent) && speaker === "learner")
      facts.push({ fact_type: "learner_commitment", value: v240, evidence_quote: quote, speaker });
    if (sent.endsWith("?") && speaker === "learner")
      facts.push({ fact_type: "question", value: v240, evidence_quote: quote, speaker });
  }
  return facts;
}
