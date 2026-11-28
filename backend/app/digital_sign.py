"""PAdES digital signatures: create a certificate, sign a PDF, verify signatures.

Unlike the Sign PDF tool (which stamps a picture of a signature), these are
cryptographic signatures in the PAdES format (ETSI EN 319 142) — the format
Adobe Acrobat and e-signature regulations recognise. A signature binds the
signer's certificate to a SHA-256 digest of the document, so any later change
is detectable.

Signing is done with pyHanko as an incremental update, so existing signatures
in the file stay valid. Private keys only ever exist in memory for the
duration of one request; nothing here writes key material to disk or logs.
"""
from __future__ import annotations

import datetime as dt
import io
import logging
from dataclasses import dataclass
from pathlib import Path

import pikepdf
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
from PIL import Image, ImageDraw, ImageFont
from pyhanko_certvalidator import ValidationContext
from pyhanko import stamp
from pyhanko.pdf_utils import images, layout
from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
from pyhanko.pdf_utils.misc import PdfStrictReadError
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign import fields, signers, timestamps
from pyhanko.sign.general import SigningError
from pyhanko.sign.validation import validate_pdf_signature
from pyhanko.sign.validation.status import SignatureCoverageLevel

FONTS_DIR = Path(__file__).parent / "fonts"

# Untrusted certificates (every self-signed one) make pyHanko log a full
# traceback explaining why no trust path exists. That's an expected outcome
# we report to the user, not a server error.
logging.getLogger("pyhanko.sign.validation").setLevel(logging.CRITICAL)
logging.getLogger("pyhanko_certvalidator").setLevel(logging.CRITICAL)


class SignError(Exception):
    """A user-correctable problem, carried to the API as (code, message)."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


# --------------------------------------------------------------------------
# Certificates
# --------------------------------------------------------------------------

def create_self_signed_p12(name: str, email: str, password: str, years: int = 3) -> bytes:
    """Generate an RSA-2048 key and a self-signed document-signing certificate,
    returned as a password-protected PKCS#12 (.p12) the user keeps."""
    name = name.strip()
    email = email.strip()
    if not name:
        raise SignError("missing_name", "Enter the name to show on the signature.")
    if len(password) < 6:
        raise SignError("weak_password", "Use a certificate password of at least 6 characters.")

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    attrs = [x509.NameAttribute(NameOID.COMMON_NAME, name)]
    if email:
        attrs.append(x509.NameAttribute(NameOID.EMAIL_ADDRESS, email))
    subject = x509.Name(attrs)
    now = dt.datetime.now(dt.timezone.utc)

    builder = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=5))
        .not_valid_after(now + dt.timedelta(days=365 * years))
        .add_extension(
            x509.KeyUsage(
                digital_signature=True, content_commitment=True,
                key_encipherment=False, data_encipherment=False, key_agreement=False,
                key_cert_sign=False, crl_sign=False, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(
            x509.ExtendedKeyUsage([ExtendedKeyUsageOID.EMAIL_PROTECTION]), critical=False
        )
    )
    if email:
        builder = builder.add_extension(
            x509.SubjectAlternativeName([x509.RFC822Name(email)]), critical=False
        )
    cert = builder.sign(key, hashes.SHA256())

    return pkcs12.serialize_key_and_certificates(
        name.encode("utf-8"), key, cert, None,
        serialization.BestAvailableEncryption(password.encode("utf-8")),
    )


@dataclass
class LoadedCertificate:
    signer: signers.SimpleSigner
    common_name: str
    email: str | None


def load_certificate(p12: bytes, password: str) -> LoadedCertificate:
    """Open a .p12/.pfx and check it can sign right now."""
    try:
        _key, cert, _chain = pkcs12.load_key_and_certificates(
            p12, password.encode("utf-8") if password else None
        )
    except (ValueError, TypeError):
        raise SignError(
            "bad_certificate",
            "Couldn't open the certificate. Check the password, and that the file "
            "is a .p12 or .pfx certificate.",
        )
    if cert is None:
        raise SignError("bad_certificate", "The certificate file contains no certificate.")

    now = dt.datetime.now(dt.timezone.utc)
    if now < cert.not_valid_before_utc:
        raise SignError("cert_not_yet_valid", "This certificate isn't valid yet.")
    if now > cert.not_valid_after_utc:
        raise SignError(
            "cert_expired",
            f"This certificate expired on {cert.not_valid_after_utc:%d %b %Y}.",
        )

    signer = signers.SimpleSigner.load_pkcs12_data(
        p12, other_certs=[], passphrase=password.encode("utf-8") if password else None
    )
    return LoadedCertificate(
        signer=signer,
        common_name=_name_attr(cert.subject, NameOID.COMMON_NAME) or "Unknown signer",
        email=_name_attr(cert.subject, NameOID.EMAIL_ADDRESS),
    )


def _name_attr(name: x509.Name, oid) -> str | None:
    values = name.get_attributes_for_oid(oid)
    return str(values[0].value) if values else None


# --------------------------------------------------------------------------
# Signing
# --------------------------------------------------------------------------

@dataclass
class Placement:
    """Visible signature box in the page's *displayed* orientation,
    normalized 0..1 with a top-left origin (same convention as the frontend)."""
    page: int
    x: float
    y: float
    width: float
    height: float


@dataclass
class SignOutcome:
    pdf: bytes
    signer_name: str
    timestamp: str  # "applied" | "failed" | "off"


def sign_pdf(
    pdf: bytes,
    cert: LoadedCertificate,
    *,
    placement: Placement | None,
    signature_png: bytes | None,
    reason: str,
    location: str,
    use_timestamp: bool,
    tsa_url: str,
    tz_offset_minutes: int,
) -> SignOutcome:
    """Sign `pdf` with PAdES (B-T when a timestamp is applied, else B-B)."""
    _reject_encrypted(pdf)
    pdf = _repair_if_needed(pdf)
    field_name = _next_field_name(pdf)

    stamp_style = None
    field_spec = fields.SigFieldSpec(sig_field_name=field_name)
    if placement is not None:
        box, rotation, box_size = _placement_to_box(pdf, placement)
        field_spec = fields.SigFieldSpec(
            sig_field_name=field_name, on_page=placement.page, box=box
        )
        when = dt.datetime.now(dt.timezone(dt.timedelta(minutes=tz_offset_minutes)))
        appearance = compose_appearance(
            box_size, signature_png, cert.common_name, when, reason, location
        )
        if rotation:
            # Content is drawn in unrotated page space and the viewer then
            # rotates the page clockwise; pre-rotate the other way so the
            # stamp reads upright on screen.
            appearance = appearance.rotate(rotation, expand=True)
        stamp_style = stamp.StaticStampStyle(
            border_width=0,
            background=images.PdfImage(appearance),
            background_opacity=1,
            background_layout=layout.SimpleBoxLayoutRule(
                x_align=layout.AxisAlignment.ALIGN_MID,
                y_align=layout.AxisAlignment.ALIGN_MID,
                inner_content_scaling=layout.InnerScaling.STRETCH_FILL,
            ),
        )

    meta = signers.PdfSignatureMetadata(
        field_name=field_name,
        md_algorithm="sha256",
        subfilter=fields.SigSeedSubFilter.PADES,
        reason=reason or None,
        location=location or None,
    )

    def run(timestamper):
        out = io.BytesIO()
        signers.PdfSigner(
            meta,
            signer=cert.signer,
            timestamper=timestamper,
            stamp_style=stamp_style,
            new_field_spec=field_spec,
        ).sign_pdf(IncrementalPdfFileWriter(io.BytesIO(pdf)), output=out)
        return out.getvalue()

    try:
        if use_timestamp:
            try:
                signed = run(timestamps.HTTPTimeStamper(tsa_url, timeout=10))
                ts_state = "applied"
            except Exception:  # noqa: BLE001 - TSA outage must not block signing
                signed = run(None)
                ts_state = "failed"
        else:
            signed = run(None)
            ts_state = "off"
    except SigningError as exc:
        raise SignError("signing_failed", f"Signing failed: {exc}")

    return SignOutcome(pdf=signed, signer_name=cert.common_name, timestamp=ts_state)


def _reject_encrypted(pdf: bytes) -> None:
    try:
        with pikepdf.open(io.BytesIO(pdf)) as doc:
            encrypted = doc.is_encrypted
    except pikepdf.PasswordError:
        encrypted = True
    except Exception:  # noqa: BLE001
        raise SignError("bad_pdf", "This file couldn't be read as a PDF.")
    if encrypted:
        raise SignError(
            "encrypted",
            "This PDF is password-protected. Remove the password first, then sign it.",
        )


def _repair_if_needed(pdf: bytes) -> bytes:
    """pyHanko signs only PDFs that pass its strict parser, so slightly
    malformed files (e.g. a broken xref table) are rewritten through qpdf
    first. A rewrite invalidates existing signatures, so a malformed file
    that is already signed is refused instead."""
    try:
        PdfFileReader(io.BytesIO(pdf))
        return pdf
    except PdfStrictReadError:
        pass
    except Exception:  # noqa: BLE001
        raise SignError("bad_pdf", "This file couldn't be read as a PDF.")

    try:
        with pikepdf.open(io.BytesIO(pdf)) as doc:
            if _has_signature_fields(doc):
                raise SignError(
                    "malformed_signed_pdf",
                    "This PDF is already signed but its internal structure is damaged, "
                    "so another signature can't be added without breaking the existing one.",
                )
            out = io.BytesIO()
            doc.save(out)
    except SignError:
        raise
    except Exception:  # noqa: BLE001
        raise SignError("bad_pdf", "This file couldn't be read as a PDF.")

    repaired = out.getvalue()
    try:
        PdfFileReader(io.BytesIO(repaired))
    except Exception:  # noqa: BLE001
        raise SignError("bad_pdf", "This PDF's structure is damaged and couldn't be repaired for signing.")
    return repaired


def _has_signature_fields(doc: pikepdf.Pdf) -> bool:
    acroform = doc.Root.get("/AcroForm")
    if acroform is None:
        return False
    stack = list(acroform.get("/Fields", []))
    while stack:
        field = stack.pop()
        if field.get("/FT") == pikepdf.Name.Sig and field.get("/V") is not None:
            return True
        stack.extend(field.get("/Kids", []))
    return False


def _next_field_name(pdf: bytes) -> str:
    reader = PdfFileReader(io.BytesIO(pdf))
    existing = {s.field_name for s in reader.embedded_signatures}
    n = 1
    while f"Signature{n}" in existing:
        n += 1
    return f"Signature{n}"


def _placement_to_box(
    pdf: bytes, p: Placement
) -> tuple[tuple[float, float, float, float], int, tuple[float, float]]:
    """Map a displayed-orientation normalized box to an unrotated PDF user-space
    rectangle. Returns (box, page rotation, displayed box size in points)."""
    with pikepdf.open(io.BytesIO(pdf)) as doc:
        if not 0 <= p.page < len(doc.pages):
            raise SignError("bad_page", "That page doesn't exist in this PDF.")
        page = doc.pages[p.page]
        mb = [float(v) for v in page.mediabox]
        rotation = int(page.obj.get("/Rotate", 0)) % 360

    llx, lly, urx, ury = mb
    W, H = urx - llx, ury - lly
    disp_w, disp_h = (W, H) if rotation in (0, 180) else (H, W)

    # Displayed corners in points, top-left origin.
    u0, v0 = p.x * disp_w, p.y * disp_h
    u1, v1 = (p.x + p.width) * disp_w, (p.y + p.height) * disp_h

    def to_user(u: float, v: float) -> tuple[float, float]:
        if rotation == 90:
            px, py = v, u
        elif rotation == 180:
            px, py = W - u, v
        elif rotation == 270:
            px, py = W - v, H - u
        else:
            px, py = u, H - v
        return llx + px, lly + py

    (ax, ay), (bx, by) = to_user(u0, v0), to_user(u1, v1)
    box = (min(ax, bx), min(ay, by), max(ax, bx), max(ay, by))
    return box, rotation, (u1 - u0, v1 - v0)


def compose_appearance(
    box_size: tuple[float, float],
    signature_png: bytes | None,
    name: str,
    when: dt.datetime,
    reason: str,
    location: str,
) -> Image.Image:
    """Render the visible signature: handwritten signature on the left,
    'Digitally signed by …' details on the right. Rendered at 4x the box's
    point size so it stays crisp when zoomed."""
    scale = 4
    w = max(1, round(box_size[0] * scale))
    h = max(1, round(box_size[1] * scale))
    img = Image.new("RGBA", (w, h), (255, 255, 255, 0))
    draw = ImageDraw.Draw(img)
    pad = round(h * 0.08)

    text_left = pad
    if signature_png:
        try:
            sig = Image.open(io.BytesIO(signature_png)).convert("RGBA")
            area_w, area_h = w // 2 - pad * 2, h - pad * 2
            sig.thumbnail((area_w, area_h), Image.LANCZOS)
            img.alpha_composite(sig, (pad + (area_w - sig.width) // 2, pad + (area_h - sig.height) // 2))
            text_left = w // 2
            draw.line([(w // 2 - pad // 2, pad), (w // 2 - pad // 2, h - pad)],
                      fill=(150, 150, 150, 255), width=max(1, scale // 2))
        except Exception:  # noqa: BLE001 - a bad image just means text-only
            pass

    stamp_time = when.strftime("%d %b %Y, %H:%M ") + when.strftime("%z")[:3] + ":" + when.strftime("%z")[3:]
    lines: list[tuple[str, str]] = [
        ("regular", "Digitally signed by"),
        ("bold", name),
        ("regular", f"Date: {stamp_time}"),
    ]
    if reason:
        lines.append(("regular", f"Reason: {reason}"))
    if location:
        lines.append(("regular", f"Location: {location}"))

    avail_w = w - text_left - pad
    avail_h = h - pad * 2
    size = max(8, int(avail_h / (len(lines) * 1.25)))
    while size > 8:
        fonts = _fonts(size)
        widest = max(draw.textlength(t, font=fonts[k]) for k, t in lines)
        if widest <= avail_w:
            break
        size -= 2
    fonts = _fonts(size)

    line_h = size * 1.25
    y = pad + (avail_h - line_h * len(lines)) / 2
    for kind, text in lines:
        draw.text((text_left, y), text, font=fonts[kind], fill=(28, 28, 30, 255))
        y += line_h
    return img


def _fonts(size: int) -> dict[str, ImageFont.FreeTypeFont]:
    try:
        return {
            "regular": ImageFont.truetype(str(FONTS_DIR / "Roboto-Regular.ttf"), size),
            "bold": ImageFont.truetype(str(FONTS_DIR / "Roboto-Bold.ttf"), size),
        }
    except OSError:
        default = ImageFont.load_default(size)
        return {"regular": default, "bold": default}


# --------------------------------------------------------------------------
# Verification
# --------------------------------------------------------------------------

def verify_pdf(pdf: bytes) -> list[dict]:
    """Validate every signature in the file. Integrity is checked
    cryptographically; signer identity is reported but NOT judged against a
    trust list (we don't ship one), so the UI must say so."""
    try:
        try:
            reader = PdfFileReader(io.BytesIO(pdf))
        except PdfStrictReadError:
            reader = PdfFileReader(io.BytesIO(pdf), strict=False)
        embedded = list(reader.embedded_signatures)
    except Exception:  # noqa: BLE001
        raise SignError("bad_pdf", "This file couldn't be read as a PDF.")

    # An explicit empty trust list: the OS store holds TLS roots, not
    # document-signing roots, so "trusted" would mean nothing useful. No
    # fetching either — verification never calls out to the network.
    context = ValidationContext(trust_roots=[], allow_fetching=False)

    results = []
    for sig in embedded:
        try:
            status = validate_pdf_signature(
                sig, signer_validation_context=context, ts_validation_context=context
            )
        except Exception as exc:  # noqa: BLE001
            results.append({"field": sig.field_name, "error": f"Couldn't validate: {exc}"})
            continue

        cert = status.signing_cert
        subject = cert.subject.native
        issuer = cert.issuer.native
        ts = status.timestamp_validity.timestamp if status.timestamp_validity else None

        if status.coverage == SignatureCoverageLevel.ENTIRE_FILE:
            changes = "none"
        elif status.coverage == SignatureCoverageLevel.ENTIRE_REVISION:
            # Later incremental updates exist; pyHanko classifies them.
            level = status.modification_level.name if status.modification_level else "OTHER"
            changes = "allowed" if level in ("NONE", "LTA_UPDATES", "FORM_FILLING") else "other"
        else:
            changes = "other"

        signed_obj = sig.sig_object
        results.append({
            "field": sig.field_name,
            "signer_name": subject.get("common_name"),
            "signer_email": subject.get("email_address"),
            "issuer_name": issuer.get("common_name") or issuer.get("organization_name"),
            "self_signed": cert.self_signed == "maybe" or cert.subject == cert.issuer,
            "intact": bool(status.intact),
            "valid": bool(status.valid),
            "trusted": bool(status.trusted),
            "signed_at": _iso(status.signer_reported_dt),
            "timestamp_at": _iso(ts),
            "changes_after_signing": changes,
            "reason": _pdf_str(signed_obj.get("/Reason")),
            "location": _pdf_str(signed_obj.get("/Location")),
            "cert_valid_to": _iso(cert["tbs_certificate"]["validity"]["not_after"].native),
        })
    return results


def _iso(value) -> str | None:
    return value.isoformat() if value else None


def _pdf_str(value) -> str | None:
    return str(value) if value is not None else None
