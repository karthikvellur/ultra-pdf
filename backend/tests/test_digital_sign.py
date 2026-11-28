"""Tests for PAdES digital signing. Timestamps are off throughout so the suite
never depends on a third-party timestamp server being reachable."""
import io

import pikepdf
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw

from app.digital_sign import (
    Placement,
    SignError,
    _placement_to_box,
    create_self_signed_p12,
    load_certificate,
    sign_pdf,
    verify_pdf,
)
from app.main import app

PW = "test-pass-123"


def make_pdf(pages: int = 1, rotate: int = 0) -> bytes:
    doc = pikepdf.new()
    for _ in range(pages):
        doc.add_blank_page(page_size=(612, 792))
        if rotate:
            doc.pages[-1].obj["/Rotate"] = rotate
    out = io.BytesIO()
    doc.save(out)
    return out.getvalue()


def signature_png() -> bytes:
    img = Image.new("RGBA", (300, 100), (0, 0, 0, 0))
    ImageDraw.Draw(img).line([(10, 80), (150, 20), (290, 80)], fill=(11, 61, 145, 255), width=6)
    out = io.BytesIO()
    img.save(out, "PNG")
    return out.getvalue()


@pytest.fixture(scope="module")
def p12() -> bytes:
    return create_self_signed_p12("Asha Rao", "asha@example.com", PW)


def sign(pdf: bytes, p12: bytes, **kw) -> bytes:
    cert = load_certificate(p12, PW)
    return sign_pdf(
        pdf,
        cert,
        placement=kw.get("placement", Placement(page=0, x=0.55, y=0.8, width=0.38, height=0.1)),
        signature_png=kw.get("signature_png", signature_png()),
        reason=kw.get("reason", "Approved"),
        location=kw.get("location", "Bengaluru"),
        use_timestamp=False,
        tsa_url="",
        tz_offset_minutes=330,
    ).pdf


def test_signed_pdf_verifies_intact_with_signer_details(p12):
    result = verify_pdf(sign(make_pdf(), p12))
    assert len(result) == 1
    sig = result[0]
    assert sig["intact"] and sig["valid"]
    assert sig["signer_name"] == "Asha Rao"
    assert sig["signer_email"] == "asha@example.com"
    assert sig["self_signed"] is True
    assert sig["trusted"] is False  # no trust list: identity is never claimed as verified
    assert sig["changes_after_signing"] == "none"
    assert sig["reason"] == "Approved"
    assert sig["location"] == "Bengaluru"


def test_tampering_after_signing_is_detected(p12):
    signed = bytearray(sign(make_pdf(), p12))
    i = signed.find(b"/MediaBox")
    signed[i + 12 : i + 13] = b"9"  # alter a byte inside the signed range
    sig = verify_pdf(bytes(signed))[0]
    assert sig["intact"] is False


def test_second_signature_keeps_first_valid(p12):
    once = sign(make_pdf(), p12)
    twice = sign(once, p12, placement=Placement(page=0, x=0.05, y=0.8, width=0.38, height=0.1))
    result = verify_pdf(twice)
    assert [s["field"] for s in result] == ["Signature1", "Signature2"]
    assert all(s["intact"] for s in result)
    assert result[0]["changes_after_signing"] == "allowed"
    assert result[1]["changes_after_signing"] == "none"


def test_invisible_signature(p12):
    signed = sign(make_pdf(), p12, placement=None, signature_png=None)
    assert verify_pdf(signed)[0]["intact"]


def test_wrong_certificate_password_is_reported(p12):
    with pytest.raises(SignError) as err:
        load_certificate(p12, "nope")
    assert err.value.code == "bad_certificate"


def test_encrypted_pdf_is_rejected(p12):
    doc = pikepdf.open(io.BytesIO(make_pdf()))
    out = io.BytesIO()
    doc.save(out, encryption=pikepdf.Encryption(user="u", owner="o", R=6))
    with pytest.raises(SignError) as err:
        sign(out.getvalue(), p12)
    assert err.value.code == "encrypted"


def break_xref(pdf: bytes) -> bytes:
    """Reproduce a real-world quirk: generation 65536 on object 0, which
    pyHanko's strict parser rejects."""
    good = b"0000000000 65535 f"
    assert good in pdf
    return pdf.replace(good, b"0000000000 65536 f", 1)


def classic_xref_pdf() -> bytes:
    out = io.BytesIO()
    pikepdf.open(io.BytesIO(make_pdf())).save(
        out, object_stream_mode=pikepdf.ObjectStreamMode.disable
    )
    return out.getvalue()


def test_malformed_xref_pdf_is_repaired_and_signed(p12):
    signed = sign(break_xref(classic_xref_pdf()), p12)
    sig = verify_pdf(signed)[0]
    assert sig["intact"] and sig["valid"]


def test_malformed_pdf_that_is_already_signed_is_refused(p12):
    signed = sign(classic_xref_pdf(), p12)
    with pytest.raises(SignError) as err:
        sign(break_xref(signed), p12)
    assert err.value.code == "malformed_signed_pdf"


def test_verify_reads_malformed_xref_pdf():
    assert verify_pdf(break_xref(classic_xref_pdf())) == []


def test_weak_certificate_password_is_rejected():
    with pytest.raises(SignError):
        create_self_signed_p12("Asha", "", "123")


@pytest.mark.parametrize("rotate", [0, 90, 180, 270])
def test_placement_lands_inside_page_for_every_rotation(rotate):
    pdf = make_pdf(rotate=rotate)
    box, rotation, size = _placement_to_box(pdf, Placement(page=0, x=0.1, y=0.1, width=0.3, height=0.1))
    llx, lly, urx, ury = box
    assert rotation == rotate
    assert 0 <= llx < urx <= 612 and 0 <= lly < ury <= 792
    disp_w = 612 if rotate in (0, 180) else 792
    assert size[0] == pytest.approx(0.3 * disp_w)


def test_top_left_placement_maps_to_top_of_unrotated_page():
    box, _, _ = _placement_to_box(make_pdf(), Placement(page=0, x=0.0, y=0.0, width=0.5, height=0.1))
    assert box[3] == pytest.approx(792)  # top edge of the page in PDF space
    assert box[0] == pytest.approx(0)


def test_verify_reports_no_signatures_for_plain_pdf():
    assert verify_pdf(make_pdf()) == []


# ---- HTTP layer --------------------------------------------------------------

client = TestClient(app)


def test_api_certificate_sign_and_verify_round_trip():
    cert = client.post("/api/sign/certificate", data={"name": "Asha Rao", "password": PW})
    assert cert.status_code == 200
    assert cert.headers["content-type"] == "application/x-pkcs12"

    signed = client.post(
        "/api/sign/pades",
        files={
            "file": ("contract.pdf", make_pdf(), "application/pdf"),
            "certificate": ("asha.p12", cert.content, "application/x-pkcs12"),
            "signature_image": ("sig.png", signature_png(), "image/png"),
        },
        data={"cert_password": PW, "timestamp": "false", "reason": "Approved"},
    )
    assert signed.status_code == 200, signed.text
    assert signed.headers["x-timestamp"] == "off"
    assert signed.headers["x-signer"] == "Asha Rao"
    assert 'filename="contract-signed.pdf"' in signed.headers["content-disposition"]

    verified = client.post(
        "/api/sign/verify",
        files={"file": ("contract-signed.pdf", signed.content, "application/pdf")},
    )
    assert verified.status_code == 200
    [sig] = verified.json()["signatures"]
    assert sig["intact"] and sig["signer_name"] == "Asha Rao"


def test_api_wrong_password_returns_structured_error(p12):
    res = client.post(
        "/api/sign/pades",
        files={
            "file": ("a.pdf", make_pdf(), "application/pdf"),
            "certificate": ("c.p12", p12, "application/x-pkcs12"),
        },
        data={"cert_password": "wrong", "timestamp": "false"},
    )
    assert res.status_code == 422
    assert res.json()["detail"]["code"] == "bad_certificate"


def test_health_reports_signing_capability():
    assert client.get("/api/health").json()["tools"]["signing"] is True
