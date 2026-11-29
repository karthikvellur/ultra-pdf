import { Fragment, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ToolShell } from '@/components/ToolShell';
import { Dropzone } from '@/components/Dropzone';
import { PageCanvas } from '@/components/PageCanvas';
import { ServerGate } from '@/components/ServerGate';
import { getTool } from '@/tools/registry';
import { fileToBytes, stripPdfExtension } from '@/lib/pdf/load';
import { downloadBytes, ensurePdfName } from '@/lib/pdf/download';
import { ApiError } from '@/lib/api/client';
import { createCertificate, signPdf, type SignPlacement } from '@/lib/api/sign';
import { usePdfRenderer } from '@/hooks/usePdfRenderer';
import { SignaturePad } from './SignaturePad';
import './tools.css';

const TOOL = getTool('digital-sign')!;
const PAGE_WIDTH = 520;
// Signature box: fraction of page width, and its on-screen height/width ratio.
const BOX_W = 0.4;
const BOX_ASPECT = 0.25;
const MIN_BOX_W = 0.15;

interface Drag {
  mode: 'move' | 'resize';
  startX: number;
  startY: number;
  start: SignPlacement;
  rect: DOMRect;
}

type CertMode = 'have' | 'create';

interface Certificate {
  bytes: Uint8Array;
  fileName: string;
  password: string;
  /** Known only for certificates created here; uploaded ones are read server-side. */
  holder: string | null;
  created: boolean;
}

export function DigitalSign() {
  const [file, setFile] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const [pageIndex, setPageIndex] = useState(0);

  const [certMode, setCertMode] = useState<CertMode>('have');
  const [cert, setCert] = useState<Certificate | null>(null);
  const [uploadPassword, setUploadPassword] = useState('');
  const [newName, setNewName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newConfirm, setNewConfirm] = useState('');
  const [creating, setCreating] = useState(false);

  const [visible, setVisible] = useState(true);
  const [sigPng, setSigPng] = useState<Uint8Array | null>(null);
  const [sigUrl, setSigUrl] = useState<string | null>(null);
  const [placement, setPlacement] = useState<SignPlacement | null>(null);
  const [reason, setReason] = useState('');
  const [location, setLocation] = useState('');
  const [timestamp, setTimestamp] = useState(true);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ signer: string; timestamp: string } | null>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);

  const { doc } = usePdfRenderer(file?.bytes ?? null);

  async function handleFiles(files: File[]) {
    const f = files[0];
    setFile({ name: stripPdfExtension(f.name), bytes: await fileToBytes(f) });
    setPageIndex(0);
    setPlacement(null);
    setResult(null);
    setError(null);
  }

  async function handleCertFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    setCert({
      bytes: await fileToBytes(f),
      fileName: f.name,
      password: uploadPassword,
      holder: null,
      created: false,
    });
    setResult(null);
    setError(null);
  }

  async function handleCreateCert() {
    if (!newName.trim() || newPassword.length < 6 || newPassword !== newConfirm) return;
    setCreating(true);
    setError(null);
    try {
      const bytes = await createCertificate(newName.trim(), newEmail.trim(), newPassword);
      setCert({
        bytes,
        fileName: `${newName.trim()}.p12`,
        password: newPassword,
        holder: newName.trim(),
        created: true,
      });
      setResult(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the certificate.');
    } finally {
      setCreating(false);
    }
  }

  function handleSignature(png: Uint8Array) {
    if (sigUrl) URL.revokeObjectURL(sigUrl);
    const copy = new Uint8Array(png.byteLength);
    copy.set(png);
    setSigPng(png);
    setSigUrl(URL.createObjectURL(new Blob([copy.buffer], { type: 'image/png' })));
    setResult(null);
  }

  /** Center a box (keeping the current size, if any) on a normalized point. */
  function placeAt(cx: number, cy: number) {
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = placement?.width ?? BOX_W;
    const height = boxHeight(width, rect);
    setPlacement({
      page: pageIndex,
      x: clamp(cx - width / 2, 0, 1 - width),
      y: clamp(cy - height / 2, 0, 1 - height),
      width,
      height,
    });
    setResult(null);
  }

  function handlePlace(e: React.MouseEvent) {
    if (!visible) return;
    const rect = overlayRef.current!.getBoundingClientRect();
    placeAt((e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height);
  }

  function placeDefault() {
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect) return;
    const h = boxHeight(BOX_W, rect);
    placeAt(1 - BOX_W / 2 - 0.06, 1 - h / 2 - 0.06);
  }

  /** Resize keeping the top-left corner where possible and the box on the page. */
  function resizeTo(width: number) {
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect || !placement) return;
    const w = clamp(width, MIN_BOX_W, maxBoxWidth(0, 0, rect));
    const h = boxHeight(w, rect);
    setPlacement({
      ...placement,
      x: clamp(placement.x, 0, 1 - w),
      y: clamp(placement.y, 0, 1 - h),
      width: w,
      height: h,
    });
    setResult(null);
  }

  function handleBoxPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!placement || !overlayRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const onHandle = (e.target as HTMLElement).classList.contains('ds-box__handle');
    dragRef.current = {
      mode: onHandle ? 'resize' : 'move',
      startX: e.clientX,
      startY: e.clientY,
      start: placement,
      rect: overlayRef.current.getBoundingClientRect(),
    };
  }

  function handleBoxPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    const { start, rect } = drag;
    const dx = (e.clientX - drag.startX) / rect.width;
    const dy = (e.clientY - drag.startY) / rect.height;
    if (drag.mode === 'move') {
      setPlacement({
        ...start,
        x: clamp(start.x + dx, 0, 1 - start.width),
        y: clamp(start.y + dy, 0, 1 - start.height),
      });
    } else {
      const w = clamp(start.width + dx, MIN_BOX_W, maxBoxWidth(start.x, start.y, rect));
      setPlacement({ ...start, width: w, height: boxHeight(w, rect) });
    }
    setResult(null);
  }

  function handleBoxPointerUp() {
    dragRef.current = null;
  }

  // Keep the password typed for an uploaded certificate in sync.
  const effectiveCert = cert && !cert.created ? { ...cert, password: uploadPassword } : cert;

  const ready = !!file && !!effectiveCert && (!visible || placement !== null);

  async function handleSign() {
    if (!file || !effectiveCert || !ready) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const res = await signPdf({
        pdf: file.bytes,
        pdfName: `${file.name}.pdf`,
        certificate: effectiveCert.bytes,
        certificateName: effectiveCert.fileName,
        certPassword: effectiveCert.password,
        reason: reason.trim(),
        location: location.trim(),
        timestamp,
        placement: visible ? placement : null,
        signaturePng: visible ? sigPng : null,
      });
      downloadBytes(res.bytes, ensurePdfName(`${file.name}-signed`));
      setResult({ signer: res.signer, timestamp: res.timestamp });
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setBusy(false);
    }
  }

  const createValid =
    newName.trim().length > 0 && newPassword.length >= 6 && newPassword === newConfirm;

  return (
    <ToolShell tool={TOOL}>
      <ServerGate requiredTool="signing">
        {!file ? (
          <>
            <Dropzone label="Drop a PDF to sign digitally" onFiles={handleFiles} />
            <p className="notice notice--info">
              A digital signature is cryptographic proof of who signed and that the document
              hasn’t changed since. It shows in Adobe Acrobat’s signature panel. To just add a
              picture of your signature, use <Link to="/tools/sign">Sign PDF</Link> instead.
            </p>
          </>
        ) : (
          <div className="editor">
            <div className="card editor__tools">
              {/* ---- Certificate ---- */}
              <div className="field" style={{ marginBottom: 0 }}>
                <label>1. Certificate</label>
                <div className="sig-tabs" style={{ marginBottom: 0 }}>
                  <button
                    className={`btn btn-secondary btn-sm ${certMode === 'have' ? 'active' : ''}`}
                    onClick={() => setCertMode('have')}
                  >
                    I have one
                  </button>
                  <button
                    className={`btn btn-secondary btn-sm ${certMode === 'create' ? 'active' : ''}`}
                    onClick={() => setCertMode('create')}
                  >
                    Create one
                  </button>
                </div>
              </div>

              {/* Keyed so React mounts fresh inputs per tab instead of reusing
                  the uncontrolled file input as a controlled text field. */}
              {certMode === 'have' ? (
                <Fragment key="have">
                  <div className="field" style={{ marginBottom: 0 }}>
                    <label htmlFor="ds-cert-file" style={{ fontWeight: 400, fontSize: 13 }}>
                      Certificate file (.p12 or .pfx)
                    </label>
                    <input
                      id="ds-cert-file"
                      type="file"
                      accept=".p12,.pfx,application/x-pkcs12"
                      onChange={handleCertFile}
                      style={{ fontSize: 12 }}
                    />
                  </div>
                  <div className="field" style={{ marginBottom: 0 }}>
                    <label htmlFor="ds-cert-pw" style={{ fontWeight: 400, fontSize: 13 }}>
                      Certificate password
                    </label>
                    <input
                      id="ds-cert-pw"
                      type="password"
                      value={uploadPassword}
                      onChange={(e) => setUploadPassword(e.target.value)}
                      autoComplete="off"
                    />
                  </div>
                </Fragment>
              ) : (
                <Fragment key="create">
                  <div className="field" style={{ marginBottom: 0 }}>
                    <label htmlFor="ds-name" style={{ fontWeight: 400, fontSize: 13 }}>
                      Your name (shown on the signature)
                    </label>
                    <input id="ds-name" type="text" value={newName} onChange={(e) => setNewName(e.target.value)} />
                  </div>
                  <div className="field" style={{ marginBottom: 0 }}>
                    <label htmlFor="ds-email" style={{ fontWeight: 400, fontSize: 13 }}>
                      Email (optional)
                    </label>
                    <input id="ds-email" type="text" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} />
                  </div>
                  <div className="field-row" style={{ gap: 8 }}>
                    <div className="field" style={{ marginBottom: 0, minWidth: 0 }}>
                      <label htmlFor="ds-new-pw" style={{ fontWeight: 400, fontSize: 13 }}>Password</label>
                      <input id="ds-new-pw" type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} autoComplete="new-password" />
                    </div>
                    <div className="field" style={{ marginBottom: 0, minWidth: 0 }}>
                      <label htmlFor="ds-new-pw2" style={{ fontWeight: 400, fontSize: 13 }}>Confirm</label>
                      <input id="ds-new-pw2" type="password" value={newConfirm} onChange={(e) => setNewConfirm(e.target.value)} autoComplete="new-password" />
                    </div>
                  </div>
                  {newConfirm.length > 0 && newPassword !== newConfirm && (
                    <p className="notice notice--error" style={{ margin: 0 }}>Passwords don’t match.</p>
                  )}
                  {newPassword.length > 0 && newPassword.length < 6 && (
                    <p className="muted" style={{ fontSize: 12, margin: 0 }}>Use at least 6 characters.</p>
                  )}
                  <button className="btn btn-secondary btn-sm" onClick={handleCreateCert} disabled={!createValid || creating}>
                    {creating ? 'Creating…' : 'Create certificate'}
                  </button>
                </Fragment>
              )}

              {cert && (
                <div
                  className="notice notice--success"
                  style={{ margin: 0, fontSize: 13, display: 'flex', flexDirection: 'column', gap: 8 }}
                >
                  {cert.created ? (
                    <>
                      <span>
                        Certificate for <strong>{cert.holder}</strong> is ready as{' '}
                        <code style={{ wordBreak: 'break-all' }}>{cert.fileName}</code>.
                      </span>
                      <button
                        className="btn btn-secondary btn-sm"
                        onClick={() => downloadBytes(cert.bytes, cert.fileName, 'application/x-pkcs12')}
                      >
                        ⬇ Download certificate
                      </button>
                      <span>
                        Download it and keep the password: next time choose <strong>I have one</strong>{' '}
                        and upload this file to sign as the same person. Ultra PDF doesn’t keep a copy.
                      </span>
                      <span>
                        A certificate you create here vouches for itself, so Adobe Acrobat shows
                        “Signature validity is UNKNOWN” until the reader trusts it. The document is
                        still protected against changes.
                      </span>
                    </>
                  ) : (
                    <span>Using <strong>{cert.fileName}</strong></span>
                  )}
                </div>
              )}

              <hr style={{ width: '100%', border: 0, borderTop: '1px solid var(--color-border)' }} />

              {/* ---- Appearance ---- */}
              <label className="suffix-toggle" style={{ fontSize: 14, color: 'var(--color-text)' }}>
                <input
                  type="checkbox"
                  checked={visible}
                  onChange={(e) => {
                    setVisible(e.target.checked);
                    setResult(null);
                  }}
                />
                2. Show the signature on the page
              </label>

              {visible && (
                <>
                  <SignaturePad onChange={handleSignature} />
                  <p className="muted" style={{ fontSize: 12, margin: 0 }}>
                    The handwritten part is optional. Click the page preview to place the
                    signature box, then drag it to move it or drag its corner to resize it.
                  </p>
                  {placement && (
                    <div className="field" style={{ marginBottom: 0 }}>
                      <label htmlFor="ds-size" style={{ fontWeight: 400, fontSize: 13 }}>
                        Signature size: {Math.round(placement.width * 100)}% of page width
                      </label>
                      <input
                        id="ds-size"
                        type="range"
                        min={Math.round(MIN_BOX_W * 100)}
                        max={100}
                        value={Math.round(placement.width * 100)}
                        onChange={(e) => resizeTo(Number(e.target.value) / 100)}
                      />
                    </div>
                  )}
                </>
              )}

              <div className="field" style={{ marginBottom: 0 }}>
                <label htmlFor="ds-reason" style={{ fontWeight: 400, fontSize: 13 }}>Reason (optional)</label>
                <input id="ds-reason" type="text" value={reason} placeholder="e.g. I approve this document" onChange={(e) => setReason(e.target.value)} />
              </div>
              <div className="field" style={{ marginBottom: 0 }}>
                <label htmlFor="ds-location" style={{ fontWeight: 400, fontSize: 13 }}>Location (optional)</label>
                <input id="ds-location" type="text" value={location} placeholder="e.g. Bengaluru" onChange={(e) => setLocation(e.target.value)} />
              </div>

              <label className="suffix-toggle">
                <input type="checkbox" checked={timestamp} onChange={(e) => setTimestamp(e.target.checked)} />
                Add a trusted timestamp
              </label>

              <hr style={{ width: '100%', border: 0, borderTop: '1px solid var(--color-border)' }} />

              <p className="muted" style={{ fontSize: 12, margin: 0 }}>
                Your certificate and its password are sent securely to the Ultra PDF server
                to create the signature. They’re used in memory for this one request and never stored.
              </p>

              {error && <p className="notice notice--error" style={{ margin: 0 }}>{error}</p>}
              {result && (
                <p className="notice notice--success" style={{ margin: 0 }}>
                  Signed by <strong>{result.signer}</strong> and downloaded.{' '}
                  {result.timestamp === 'applied' && 'Timestamp added. '}
                  {result.timestamp === 'failed' &&
                    'The timestamp server didn’t respond, so it was signed without a timestamp. '}
                  Check it with <Link to="/tools/verify-signature">Verify Signatures</Link>.
                </p>
              )}
              {result && (
                <details className="notice notice--info ds-acrobat" style={{ margin: 0, fontSize: 13 }}>
                  <summary>Acrobat says “Signature validity is UNKNOWN”?</summary>
                  <p>
                    That’s expected for a certificate you created yourself. Acrobat confirms the
                    document hasn’t changed and the timestamp is valid, but it can’t confirm who
                    owns the certificate because no certificate authority vouched for it.
                  </p>
                  <p>To trust it on your computer:</p>
                  <ol>
                    <li>In the Signature Properties dialog, click <strong>Show Signer’s Certificate</strong>.</li>
                    <li>On the <strong>Trust</strong> tab, click <strong>Add to Trusted Certificates</strong>.</li>
                    <li>Tick <strong>Use this certificate as a trusted root</strong> and click <strong>OK</strong>.</li>
                    <li>Click <strong>Validate Signature</strong>. It now shows as valid.</li>
                  </ol>
                  <p>
                    Other people who open the file still see UNKNOWN unless they do the same. For a
                    signature every reader trusts automatically, sign with a certificate from a
                    certificate authority Adobe trusts (such as GlobalSign or DigiCert) using{' '}
                    <strong>I have one</strong>.
                  </p>
                </details>
              )}

              {!effectiveCert ? (
                <p className="notice notice--info ds-next">
                  <span>
                    <strong>Next:</strong> upload or create a certificate in step 1.
                  </span>
                </p>
              ) : (
                visible &&
                !placement && (
                  <div className="notice notice--info ds-next">
                    <span>
                      <strong>Next:</strong> click the page preview where the signature should
                      go. The outlined page is the preview.
                    </span>
                    <button className="btn btn-secondary btn-sm" onClick={placeDefault}>
                      Place it for me (bottom right)
                    </button>
                  </div>
                )
              )}

              <button className="btn btn-primary" onClick={handleSign} disabled={busy || !ready}>
                {busy ? 'Signing…' : 'Sign & download'}
              </button>
              {visible && placement && placement.page !== pageIndex && (
                <p className="muted" style={{ fontSize: 12, margin: 0 }}>
                  The signature box is on page {placement.page + 1}.
                </p>
              )}
              <button className="btn btn-ghost btn-sm" onClick={() => setFile(null)}>
                Change file
              </button>
            </div>

            <div className="editor__stage">
              {doc && (
                <div className="page-nav">
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => setPageIndex((i) => Math.max(0, i - 1))}
                    disabled={pageIndex === 0}
                  >
                    ‹ Prev
                  </button>
                  <span className="muted">Page {pageIndex + 1} of {doc.numPages}</span>
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => setPageIndex((i) => Math.min(doc.numPages - 1, i + 1))}
                    disabled={pageIndex >= doc.numPages - 1}
                  >
                    Next ›
                  </button>
                </div>
              )}

              {doc && (
                <div
                  className={`editor__page${visible && !placement ? ' ds-await' : ''}`}
                  style={{ width: PAGE_WIDTH }}
                >
                  <PageCanvas key={pageIndex} doc={doc} pageNumber={pageIndex + 1} width={PAGE_WIDTH} />
                  <div
                    ref={overlayRef}
                    className="editor__overlay"
                    style={{ cursor: visible ? 'copy' : 'default' }}
                    onClick={handlePlace}
                  >
                    {visible && placement && placement.page === pageIndex && (
                      <div
                        className="ds-box"
                        style={{
                          left: `${placement.x * 100}%`,
                          top: `${placement.y * 100}%`,
                          width: `${placement.width * 100}%`,
                          height: `${placement.height * 100}%`,
                        }}
                        title="Drag to move. Drag the corner to resize."
                        onClick={(e) => e.stopPropagation()}
                        onPointerDown={handleBoxPointerDown}
                        onPointerMove={handleBoxPointerMove}
                        onPointerUp={handleBoxPointerUp}
                        onPointerCancel={handleBoxPointerUp}
                      >
                        {sigUrl && <img src={sigUrl} alt="" className="ds-box__sig" draggable={false} />}
                        <div className="ds-box__text">
                          <span>Digitally signed by</span>
                          <strong>{effectiveCert?.holder ?? 'Certificate holder'}</strong>
                          <span>Date: when signed</span>
                        </div>
                        <div className="ds-box__handle" aria-label="Resize signature" />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </ServerGate>
    </ToolShell>
  );
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/** Box height (fraction of page height) for a width (fraction of page width). */
function boxHeight(width: number, rect: DOMRect): number {
  return (width * rect.width * BOX_ASPECT) / rect.height;
}

/** Widest box that still fits on the page from this top-left corner. */
function maxBoxWidth(x: number, y: number, rect: DOMRect): number {
  const byHeight = ((1 - y) * rect.height) / (rect.width * BOX_ASPECT);
  return Math.max(MIN_BOX_W, Math.min(1 - x, byHeight));
}

function messageFor(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return 'Could not sign the PDF.';
}
