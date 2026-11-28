import { useState } from 'react';
import { ToolShell } from '@/components/ToolShell';
import { Dropzone } from '@/components/Dropzone';
import { ServerGate } from '@/components/ServerGate';
import { getTool } from '@/tools/registry';
import { fileToBytes, stripPdfExtension } from '@/lib/pdf/load';
import { formatBytes } from '@/lib/pdf/download';
import { verifySignatures, type VerifiedSignature } from '@/lib/api/sign';
import './tools.css';

const TOOL = getTool('verify-signature')!;

export function VerifySignature() {
  const [file, setFile] = useState<{ name: string; size: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signatures, setSignatures] = useState<VerifiedSignature[] | null>(null);

  async function handleFiles(files: File[]) {
    const f = files[0];
    const bytes = await fileToBytes(f);
    setFile({ name: stripPdfExtension(f.name), size: bytes.length });
    setSignatures(null);
    setError(null);
    setBusy(true);
    try {
      setSignatures(await verifySignatures(bytes, f.name));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not check this PDF.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <ToolShell tool={TOOL}>
      <ServerGate requiredTool="signing">
        <Dropzone
          label={file ? 'Drop another PDF to check' : 'Drop a signed PDF'}
          hint="checks every digital signature in the file"
          onFiles={handleFiles}
        />

        {file && (
          <div className="card panel" style={{ marginTop: 'var(--space-4)' }}>
            <div className="file-chip">
              <div className="file-chip__meta">
                <span className="file-chip__name" title={`${file.name}.pdf`}>{file.name}.pdf</span>
                <span className="muted">{formatBytes(file.size)}</span>
              </div>
            </div>

            {busy && <p className="notice notice--info">Checking signatures…</p>}
            {error && <p className="notice notice--error">{error}</p>}

            {signatures && signatures.length === 0 && (
              <p className="notice notice--info">
                This PDF has no digital signatures. A pasted-in picture of a signature isn’t a
                digital signature and can’t be verified.
              </p>
            )}

            {signatures && signatures.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
                {signatures.length > 1 && (
                  <p className="muted" style={{ margin: 0 }}>
                    {signatures.length} signatures, oldest first.
                  </p>
                )}
                {signatures.map((sig) => (
                  <SignatureResult key={sig.field} sig={sig} />
                ))}
                <p className="muted" style={{ fontSize: 13, margin: 0 }}>
                  Ultra PDF checks that each signature is mathematically sound and the document
                  hasn’t changed since it was signed. It doesn’t check the signer’s identity
                  against a list of trusted authorities, so confirm the certificate really belongs
                  to the person named.
                </p>
              </div>
            )}
          </div>
        )}
      </ServerGate>
    </ToolShell>
  );
}

function verdict(sig: VerifiedSignature): {
  tone: 'ok' | 'warn' | 'bad';
  title: string;
  subtitle: string;
} {
  if (sig.error) {
    return { tone: 'bad', title: 'Couldn’t check this signature', subtitle: sig.error };
  }
  if (!sig.intact || !sig.valid) {
    return {
      tone: 'bad',
      title: 'Document was altered after signing',
      subtitle: 'The signed content no longer matches the signature. Don’t rely on this copy.',
    };
  }
  if (sig.changes_after_signing === 'other') {
    return {
      tone: 'warn',
      title: 'Signature is valid, but the PDF was edited afterwards',
      subtitle: 'The signed version is intact; later edits aren’t covered by this signature.',
    };
  }
  if (sig.changes_after_signing === 'allowed') {
    return {
      tone: 'ok',
      title: 'Valid signature',
      subtitle: 'Later changes were only more signatures or form filling.',
    };
  }
  return {
    tone: 'ok',
    title: 'Valid signature',
    subtitle: 'The document hasn’t changed since it was signed.',
  };
}

function SignatureResult({ sig }: { sig: VerifiedSignature }) {
  const v = verdict(sig);
  const icon = v.tone === 'ok' ? '✓' : v.tone === 'warn' ? '!' : '✕';

  return (
    <div className="sig-result">
      <div className="sig-result__head">
        <span className={`sig-result__badge sig-result__badge--${v.tone}`} aria-hidden="true">
          {icon}
        </span>
        <div>
          <div className="sig-result__title">{v.title}</div>
          <div className="sig-result__subtitle">{v.subtitle}</div>
        </div>
      </div>

      {!sig.error && (
        <dl className="sig-result__details">
          <dt>Signed by</dt>
          <dd>
            <strong>{sig.signer_name ?? 'Unknown'}</strong>
            {sig.signer_email && <> · {sig.signer_email}</>}
          </dd>

          <dt>Certificate</dt>
          <dd>
            {sig.self_signed
              ? 'Self-signed: created by the signer, not issued by an authority'
              : `Issued by ${sig.issuer_name ?? 'an unknown authority'}`}
            {sig.cert_valid_to && <> · valid until {formatDate(sig.cert_valid_to, false)}</>}
          </dd>

          <dt>Signed at</dt>
          <dd>
            {sig.timestamp_at ? (
              <>
                {formatDate(sig.timestamp_at, true)}{' '}
                <span className="muted">(confirmed by a timestamp authority)</span>
              </>
            ) : sig.signed_at ? (
              <>
                {formatDate(sig.signed_at, true)}{' '}
                <span className="muted">(from the signer’s computer clock, unconfirmed)</span>
              </>
            ) : (
              'Not recorded'
            )}
          </dd>

          {sig.reason && (
            <>
              <dt>Reason</dt>
              <dd>{sig.reason}</dd>
            </>
          )}
          {sig.location && (
            <>
              <dt>Location</dt>
              <dd>{sig.location}</dd>
            </>
          )}
        </dl>
      )}
    </div>
  );
}

function formatDate(iso: string, withTime: boolean): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  });
}
