from app.intelligence.extraction import extract_facts

TX = ("[0:01] Priya Sharma: Hi, this is Priya from the admissions team. I will send you the brochure.\n"
      "[0:09] Rahul Verma: Okay. Is there an EMI option?\n"
      "[0:15] Rahul Verma: I will discuss with my manager and confirm.")


def test_named_lines_split_ism_and_learner():
    facts = extract_facts(TX, "transcript", "Rahul Verma")
    by = {(f["fact_type"], f["speaker"]) for f in facts}
    assert ("promise_by_ism", "agent") in by
    assert ("question", "learner") in by
    assert ("learner_commitment", "learner") in by
    assert not any(f["fact_type"] == "promise_by_ism" and f["speaker"] == "learner" for f in facts)


def test_without_lead_name_stays_unknown():
    facts = extract_facts(TX, "transcript")
    assert all(f["speaker"] == "unknown" for f in facts)
