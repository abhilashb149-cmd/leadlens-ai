// Conversation evidence: transcripts, summaries, availability status, provenance, fact extraction.
// Mirror of backend/app/services/conversations.py.
import { Db, Row, sha } from "../db";
import { extractFacts } from "../extraction";
import { addEvent } from "./leads";

export const TRANSCRIPT_STATUSES = ["AVAILABLE", "PARTIAL", "SUMMARY_ONLY", "RECORD_ONLY", "ACCESS_DENIED", "RETRIEVAL_FAILED", "NOT_FOUND"];
const RANK: Record<string, number> = { AVAILABLE: 6, PARTIAL: 5, SUMMARY_ONLY: 4, RECORD_ONLY: 3, ACCESS_DENIED: 2, RETRIEVAL_FAILED: 1, NOT_FOUND: 0 };

/** Never downgrade: a later row lacking a transcript must not hide an existing one. */
export async function upgradeStatus(db: Db, conv: Row, status: string) {
  if ((RANK[status] ?? -1) > (RANK[conv.transcript_status] ?? -1)) await db.update("conversations", conv, { transcript_status: status });
}

const pyStrip = (s: string) => s.replace(/^\s+|\s+$/g, "");

export async function storeFacts(db: Db, lead: Row, conv: Row | null, text: string, evidenceSource: string,
                                 actor: Row | null = null, extractedBy = "rule_engine"): Promise<number> {
  let n = 0;
  const facts = extractFacts(text, evidenceSource, lead.name || "");
  if (!facts.length) return 0;
  let seen: Set<string> | undefined = db.memo.get("facts:" + lead.id);
  if (!seen) {
    seen = new Set<string>((await db.raw("SELECT content_sha256 AS h FROM lead_facts WHERE lead_id = ? AND content_sha256 IS NOT NULL", lead.id)).map(r => r.h));
    for (const p of db.pending.lead_facts || []) if (p.lead_id === lead.id && p.content_sha256) seen.add(p.content_sha256);
    db.memo.set("facts:" + lead.id, seen);
  }
  for (const f of facts) {
    const h = await sha(lead.id, f.fact_type, f.evidence_quote);
    if (seen.has(h)) continue;
    seen.add(h);
    await db.insert("lead_facts", { lead_id: lead.id, conversation_id: conv ? conv.id : null, fact_type: f.fact_type, value: f.value,
      evidence_quote: f.evidence_quote, evidence_source: evidenceSource, extracted_by: extractedBy,
      created_by_id: actor ? actor.id : null, content_sha256: h });
    n++;
    if (f.fact_type === "no_contact_request" && (f.speaker === "learner" || f.speaker === "unknown")) {
      // Flag for human confirmation; do not silently assume.
      const sd = { ...(lead.stage_details || {}), no_contact_signal: { quote: f.evidence_quote, conversation_id: conv ? conv.id : null } };
      await db.update("leads", lead, { stage_details: sd });
    }
  }
  return n;
}

export async function addTranscript(db: Db, conv: Row, lead: Row, content: string, o: { sourceType: string; partial?: boolean;
  batchId?: number | null; actor?: Row | null }): Promise<boolean> {
  const c = pyStrip(content || "");
  if (!c) return false;
  const h = await sha(c);
  const memo: Set<string> | undefined = db.memo.get("tx:" + conv.id);
  if (memo ? memo.has(h) : ((db.pending.transcripts || []).some(t => t.conversation_id === conv.id && t.content_sha256 === h)
      || await db.scalar("SELECT id FROM transcripts WHERE conversation_id = ? AND content_sha256 = ?", conv.id, h))) return false;
  memo?.add(h);
  const status = o.partial ? "PARTIAL" : "AVAILABLE";
  await db.insert("transcripts", { conversation_id: conv.id, content: c, content_sha256: h, completeness: status,
    source_type: o.sourceType, batch_id: o.batchId ?? null, created_by_id: o.actor ? o.actor.id : null });
  if (!(o.partial && conv.transcript_status === "AVAILABLE")) await upgradeStatus(db, conv, status);
  await db.insert("conversation_sources", { conversation_id: conv.id, source_type: o.sourceType, batch_id: o.batchId ?? null,
    retrieval_status: status, detail: "Transcript supplied in source data" });
  await storeFacts(db, lead, conv, c, "transcript", o.actor ?? null);
  await addEvent(db, lead, "transcript_added", `Transcript added (${status.toLowerCase()}) for ${conv.conversation_name || "conversation #" + conv.id}`, {
    actor: o.actor, actorLabel: o.actor ? null : "Salesforce import", source: o.batchId ? "import" : "manual",
    refTable: "conversations", refId: conv.id });
  return true;
}

export async function addSummary(db: Db, conv: Row, lead: Row, summary: string, o: { sourceType: string; batchId?: number | null;
  actor?: Row | null }): Promise<boolean> {
  const sm = pyStrip(summary || "");
  if (!sm) return false;
  const h = await sha(sm);
  const memo: Set<string> | undefined = db.memo.get("sm:" + conv.id);
  if (memo ? memo.has(h) : ((db.pending.conversation_summaries || []).some(t => t.conversation_id === conv.id && t.content_sha256 === h)
      || await db.scalar("SELECT id FROM conversation_summaries WHERE conversation_id = ? AND content_sha256 = ?", conv.id, h))) return false;
  memo?.add(h);
  await db.insert("conversation_summaries", { conversation_id: conv.id, summary: sm, source_type: o.sourceType, content_sha256: h,
    batch_id: o.batchId ?? null, created_by_id: o.actor ? o.actor.id : null });
  await upgradeStatus(db, conv, "SUMMARY_ONLY");
  await storeFacts(db, lead, conv, sm, "summary", o.actor ?? null);
  return true;
}

/** Record a retrieval attempt outcome (e.g. ACCESS_DENIED from a future adapter). */
export async function markRetrieval(db: Db, conv: Row, status: string, sourceType: string, detail: string) {
  if (!(status in RANK)) throw new RangeError("unknown status");
  await db.insert("conversation_sources", { conversation_id: conv.id, source_type: sourceType, retrieval_status: status, detail });
  if (["ACCESS_DENIED", "RETRIEVAL_FAILED", "NOT_FOUND"].includes(status)) {
    if (["RECORD_ONLY", "NOT_FOUND", "RETRIEVAL_FAILED", "ACCESS_DENIED"].includes(conv.transcript_status))
      await db.update("conversations", conv, { transcript_status: status });
  } else await upgradeStatus(db, conv, status);
}
