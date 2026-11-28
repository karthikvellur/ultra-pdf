"""Digital signatures (PAdES): create a certificate, sign, verify.

Certificates and their passwords arrive with the request, are used in memory,
and are never stored or logged. Don't add logging of form fields here.
"""
import logging

from fastapi import APIRouter, Form, HTTPException, UploadFile
from starlette.concurrency import run_in_threadpool

from ..config import settings
from ..deps import bytes_response, pdf_response, read_upload
from ..digital_sign import (
    Placement,
    SignError,
    create_self_signed_p12,
    load_certificate,
    sign_pdf,
    verify_pdf,
)

router = APIRouter(prefix="/api/sign", tags=["sign"])
log = logging.getLogger(__name__)

MAX_CERT_BYTES = 256 * 1024
MAX_IMAGE_BYTES = 2 * 1024 * 1024


def _fail(exc: SignError, status: int = 422) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": exc.code, "message": exc.message})


def _unexpected(action: str) -> HTTPException:
    # A raw 500 skips the CORS middleware, which the browser reports only as
    # "Failed to fetch"; an HTTPException keeps the headers and a real message.
    log.exception("Unexpected error while %s", action)
    return HTTPException(
        status_code=500,
        detail={"code": "internal", "message": f"Something went wrong while {action}. Please try again."},
    )


@router.post("/certificate")
async def create_certificate(
    name: str = Form(...),
    email: str = Form(""),
    password: str = Form(...),
):
    """Generate a self-signed signing certificate (.p12) for the user to keep."""
    try:
        p12 = create_self_signed_p12(name, email, password)
    except SignError as exc:
        raise _fail(exc)
    except Exception:  # noqa: BLE001
        raise _unexpected("creating the certificate")
    safe = "".join(c for c in name if c.isalnum() or c in " -_").strip() or "certificate"
    return bytes_response(p12, f"{safe}.p12", "application/x-pkcs12")


@router.post("/pades")
async def sign(
    file: UploadFile,
    certificate: UploadFile,
    cert_password: str = Form(""),
    reason: str = Form(""),
    location: str = Form(""),
    timestamp: bool = Form(True),
    visible: bool = Form(True),
    page: int = Form(0),
    x: float = Form(0.55),
    y: float = Form(0.82),
    width: float = Form(0.38),
    height: float = Form(0.1),
    tz_offset_minutes: int = Form(0),
    signature_image: UploadFile | None = None,
):
    """Sign a PDF with the given certificate. Returns the signed PDF.

    Headers: `X-Signer` (certificate name) and `X-Timestamp`
    (`applied` | `failed` | `off`) so the UI can report what happened.
    """
    pdf = await read_upload(file)

    p12 = await certificate.read()
    if not p12 or len(p12) > MAX_CERT_BYTES:
        raise _fail(SignError("bad_certificate", "Choose a .p12 or .pfx certificate file."))

    sig_png = None
    if signature_image is not None:
        sig_png = await signature_image.read()
        if len(sig_png) > MAX_IMAGE_BYTES:
            raise _fail(SignError("image_too_large", "The signature image is too large."))

    placement = None
    if visible:
        for value in (x, y, width, height):
            if not 0 <= value <= 1:
                raise _fail(SignError("bad_placement", "The signature box is off the page."))
        if width <= 0 or height <= 0:
            raise _fail(SignError("bad_placement", "The signature box is empty."))
        placement = Placement(page=page, x=x, y=y, width=width, height=height)

    # pyHanko's synchronous API calls asyncio.run() internally, which fails
    # inside this handler's running event loop — so it runs in a worker thread.
    try:
        cert = load_certificate(p12, cert_password)
        outcome = await run_in_threadpool(
            sign_pdf,
            pdf,
            cert,
            placement=placement,
            signature_png=sig_png,
            reason=reason.strip(),
            location=location.strip(),
            use_timestamp=timestamp,
            tsa_url=settings.tsa_url,
            tz_offset_minutes=max(-14 * 60, min(14 * 60, tz_offset_minutes)),
        )
    except SignError as exc:
        raise _fail(exc)
    except Exception:  # noqa: BLE001
        raise _unexpected("signing the PDF")

    stem = file.filename or "document.pdf"
    stem = stem[:-4] if stem.lower().endswith(".pdf") else stem
    response = pdf_response(outcome.pdf, f"{stem}-signed")
    response.headers["X-Signer"] = outcome.signer_name.encode("ascii", "replace").decode()
    response.headers["X-Timestamp"] = outcome.timestamp
    response.headers["Access-Control-Expose-Headers"] = "X-Signer, X-Timestamp"
    return response


@router.post("/verify")
async def verify(file: UploadFile):
    """List every digital signature in a PDF and whether each still holds."""
    pdf = await read_upload(file)
    try:
        return {"signatures": await run_in_threadpool(verify_pdf, pdf)}
    except SignError as exc:
        raise _fail(exc, 400)
    except Exception:  # noqa: BLE001
        raise _unexpected("checking signatures")
