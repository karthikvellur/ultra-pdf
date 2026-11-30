import { useMemo, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { ToolDef } from '@/tools/registry';
import { RunsBadge } from './RunsBadge';
import { countSignatures } from '@/lib/pdf/signatures';
import './ToolShell.css';

interface ToolShellProps {
  tool: ToolDef;
  children: ReactNode;
  /**
   * Bytes of the PDF(s) this tool will rewrite. Rewriting a file breaks
   * every digital signature in it, so a warning is shown when any is signed.
   * Leave unset for read-only tools and for Digital Signature (which appends).
   */
  rewrites?: Uint8Array | Uint8Array[] | null;
}

export function ToolShell({ tool, children, rewrites }: ToolShellProps) {
  const { signatures, multipleFiles } = useMemo(() => {
    if (!rewrites) return { signatures: 0, multipleFiles: false };
    const files = Array.isArray(rewrites) ? rewrites : [rewrites];
    return {
      signatures: files.reduce((sum, bytes) => sum + countSignatures(bytes), 0),
      multipleFiles: files.length > 1,
    };
  }, [rewrites]);

  return (
    <div className="container tool-shell">
      <Link to="/" className="tool-shell__back">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M19 12H5" />
          <path d="M12 19l-7-7 7-7" />
        </svg>
        All tools
      </Link>

      <header className="tool-shell__header">
        <span className="tool-shell__icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d={tool.icon} />
          </svg>
        </span>
        <div>
          <div className="tool-shell__title-row">
            <h1 className="tool-shell__title">{tool.title}</h1>
            <RunsBadge runtime={tool.runtime} />
          </div>
          <p className="tool-shell__desc">{tool.description}</p>
        </div>
      </header>

      {signatures > 0 && (
        <p className="notice notice--warning" role="status">
          <strong>
            {multipleFiles
              ? `Your files contain ${signatures} digital signature${signatures === 1 ? '' : 's'}.`
              : signatures === 1
                ? 'This PDF is digitally signed.'
                : `This PDF has ${signatures} digital signatures.`}
          </strong>{' '}
          This tool rewrites the file, so the result will no longer carry a valid signature.
          Make your changes first, then sign with Digital Signature.
        </p>
      )}

      <div className="tool-shell__body">{children}</div>
    </div>
  );
}
