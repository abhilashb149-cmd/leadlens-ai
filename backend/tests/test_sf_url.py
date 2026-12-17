import pytest

from .conftest import REMOTE

from app.services.sf_url import SalesforceUrlError, normalise, validate_record_id

HOST = "simplilearn.lightning.force.com"


@pytest.mark.inprocess
def test_example_url():
    r = normalise("https://simplilearn.lightning.force.com/lightning/r/a1Te200000SUoDlEAL/view", HOST)
    assert r.record_id == "a1Te200000SUoDlEAL"
    assert r.normalized_url == "https://simplilearn.lightning.force.com/lightning/r/a1Te200000SUoDlEAL/view"


@pytest.mark.inprocess
def test_object_segment_and_query_are_normalised_without_inferring_type():
    r = normalise("https://Simplilearn.Lightning.Force.com/lightning/r/Conversation__c/a1Te200000SUoDlEAL/view?x=1", HOST)
    assert r.normalized_url.endswith("/lightning/r/a1Te200000SUoDlEAL/view")
    assert "Conversation__c" not in r.normalized_url


@pytest.mark.inprocess
def test_15_char_preserves_case_and_matches_18():
    r15 = normalise("a1Te200000SUoDl", HOST)
    assert r15.record_id == "a1Te200000SUoDl"
    assert r15.record_key == "a1Te200000SUoDlEAL"
    assert validate_record_id("a1Te200000SUoDleal") == "a1Te200000SUoDlEAL"


@pytest.mark.inprocess
@pytest.mark.parametrize("bad", [
    "https://evil.com/lightning/r/a1Te200000SUoDlEAL/view",
    "http://simplilearn.lightning.force.com/lightning/r/a1Te200000SUoDlEAL/view",
    "https://user:pw@simplilearn.lightning.force.com/lightning/r/a1Te200000SUoDlEAL/view",
    "https://simplilearn.lightning.force.com:8443/lightning/r/a1Te200000SUoDlEAL/view",
    "https://simplilearn.lightning.force.com.evil.com/lightning/r/a1Te200000SUoDlEAL/view",
    "javascript:alert(1)",
    "https://simplilearn.lightning.force.com/lightning/r/a1Te200000SUoDlXXX/view",  # bad checksum
    "https://simplilearn.lightning.force.com/lightning/o/Lead/list",
    "https://simplilearn.lightning.force.com/lightning/r/a1Te2000/view",
    "",
])
def test_rejects_unsafe(bad):
    with pytest.raises(SalesforceUrlError):
        normalise(bad, HOST)


def test_api_tool(client, asha):
    r = client.post("/api/tools/normalise-url", headers=asha,
                    json={"url": "https://simplilearn.lightning.force.com/lightning/r/a1Te200000SUoDlEAL/view"})
    assert r.status_code == 200 and "does not grant" in r.json()["note"]
    assert client.post("/api/tools/normalise-url", headers=asha, json={"url": "https://x.com/a"}).status_code == 422


@pytest.mark.inprocess
def test_future_adapters_are_inactive():
    from app.services.transcript_adapters import NotApproved, retrieve
    for n in ("salesforce_api", "dialer_api", "browser"):
        with pytest.raises(NotApproved):
            retrieve(n, "a1Te200000SUoDlEAL")


BAD_URLS = ["https://evil.com/lightning/r/a1Te200000SUoDlEAL/view",
            "http://simplilearn.lightning.force.com/lightning/r/a1Te200000SUoDlEAL/view",
            "https://user:pw@simplilearn.lightning.force.com/lightning/r/a1Te200000SUoDlEAL/view",
            "https://simplilearn.lightning.force.com:8443/lightning/r/a1Te200000SUoDlEAL/view",
            "https://simplilearn.lightning.force.com.evil.com/lightning/r/a1Te200000SUoDlEAL/view",
            "javascript:alert(1)", "https://simplilearn.lightning.force.com/lightning/r/a1Te200000SUoDlXXX/view",
            "https://simplilearn.lightning.force.com/lightning/o/Lead/list",
            "https://simplilearn.lightning.force.com/lightning/r/a1Te2000/view", ""]


def test_normalisation_via_api(client, asha):
    """Same rules as the unit tests above, through the API (runs on both backends)."""
    n = lambda u: client.post("/api/tools/normalise-url", headers=asha, json={"url": u})  # noqa: E731
    r = n("https://Simplilearn.Lightning.Force.com/lightning/r/Conversation__c/a1Te200000SUoDlEAL/view?x=1").json()
    assert r["normalized_url"] == "https://simplilearn.lightning.force.com/lightning/r/a1Te200000SUoDlEAL/view"
    r = n("a1Te200000SUoDl").json()
    assert r["record_id"] == "a1Te200000SUoDl" and r["record_key"] == "a1Te200000SUoDlEAL"
    assert n("a1Te200000SUoDleal").json()["record_key"] == "a1Te200000SUoDlEAL"
    for bad in BAD_URLS:
        assert n(bad).status_code == 422, bad
