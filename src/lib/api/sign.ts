/** Digital signatures (PAdES) — backend calls for certificates, signing, verifying. */
import { postForBytes, postForBytesWithHeaders, postForJson } from './client';

function blobFile(bytes: Uint8Array, name: string, type: string): File {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy.buffer], name, { type });
}

/** Create a self-signed certificate; returns the password-protected .p12. */
export async function createCertificate(
  name: string,
  email: string,
  password: string,
): Promise<Uint8Array> {
  const form = new FormData();
  form.append('name', name);
  form.append('email', email);
  form.append('password', password);
  const res = await postForBytes('/api/sign/certificate', form);
  return res.bytes;
}

export interface SignPlacement {
  page: number;
  /** Normalized 0..1, top-left origin, in the page's displayed orientation. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SignRequest {
  pdf: Uint8Array;
  pdfName: string;
  certificate: Uint8Array;
  certificateName: string;
  certPassword: string;
  reason: string;
  location: string;
  timestamp: boolean;
  /** Null for an invisible signature. */
  placement: SignPlacement | null;
  signaturePng: Uint8Array | null;
}

export interface SignResult {
  bytes: Uint8Array;
  signer: string;
  timestamp: 'applied' | 'failed' | 'off';
}

export async function signPdf(req: SignRequest): Promise<SignResult> {
  const form = new FormData();
  form.append('file', blobFile(req.pdf, req.pdfName, 'application/pdf'));
  form.append('certificate', blobFile(req.certificate, req.certificateName, 'application/x-pkcs12'));
  form.append('cert_password', req.certPassword);
  form.append('reason', req.reason);
  form.append('location', req.location);
  form.append('timestamp', String(req.timestamp));
  form.append('visible', String(req.placement !== null));
  // Server renders the stamp's date in the signer's own timezone.
  form.append('tz_offset_minutes', String(-new Date().getTimezoneOffset()));
  if (req.placement) {
    form.append('page', String(req.placement.page));
    form.append('x', String(req.placement.x));
    form.append('y', String(req.placement.y));
    form.append('width', String(req.placement.width));
    form.append('height', String(req.placement.height));
  }
  if (req.signaturePng) {
    form.append('signature_image', blobFile(req.signaturePng, 'signature.png', 'image/png'));
  }
  const res = await postForBytesWithHeaders('/api/sign/pades', form);
  const ts = res.headers.get('X-Timestamp');
  return {
    bytes: res.bytes,
    signer: res.headers.get('X-Signer') ?? '',
    timestamp: ts === 'applied' || ts === 'failed' ? ts : 'off',
  };
}

export interface VerifiedSignature {
  field: string;
  /** Present only when the signature couldn't be validated at all. */
  error?: string;
  signer_name?: string | null;
  signer_email?: string | null;
  issuer_name?: string | null;
  self_signed?: boolean;
  /** The signed bytes are unchanged (digest matches). */
  intact?: boolean;
  /** The cryptographic signature itself checks out. */
  valid?: boolean;
  trusted?: boolean;
  signed_at?: string | null;
  timestamp_at?: string | null;
  changes_after_signing?: 'none' | 'allowed' | 'other';
  reason?: string | null;
  location?: string | null;
  cert_valid_to?: string | null;
}

export async function verifySignatures(
  pdf: Uint8Array,
  pdfName: string,
): Promise<VerifiedSignature[]> {
  const form = new FormData();
  form.append('file', blobFile(pdf, pdfName, 'application/pdf'));
  const res = await postForJson<{ signatures: VerifiedSignature[] }>('/api/sign/verify', form);
  return res.signatures;
}
