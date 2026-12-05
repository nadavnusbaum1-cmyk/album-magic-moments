// Google Drive import — paste a shared ("Anyone with the link") folder URL; the
// gdrive edge function lists + downloads the folder (recursing subfolders) with our
// server API key, returning File[] that flow into the normal upload pipeline
// (renditions, HEIC, face matching). No user OAuth, no scopes.
//
// (A private "connect & pick" flow was prototyped but dropped: the privacy-friendly
// drive.file scope only grants access to individually-picked files, not a whole
// folder's contents — reading a full folder privately needs drive.readonly, which
// requires Google's heavy security verification.)
import { authedFetch } from "@/lib/auth";

// Show the card once the flag is set (after the Google API key + Drive API are ready).
export const driveImportEnabled = () => import.meta.env.VITE_GDRIVE_ENABLED === "true";

export interface DriveProgress { phase: "listing" | "downloading"; done?: number; total?: number }

/** Extract the folder id from any Drive folder URL (or a bare id). */
export function parseDriveFolderId(input: string): string | null {
  const s = (input || "").trim();
  const m = s.match(/\/folders\/([a-zA-Z0-9_-]{10,})/) || s.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{20,}$/.test(s)) return s; // looks like a bare folder id
  return null;
}

type DriveListFile = { id: string; name: string; mimeType: string };

async function listFolder(folderId: string): Promise<DriveListFile[]> {
  const r = await authedFetch("gdrive", { method: "POST", body: JSON.stringify({ action: "list", folderId }) });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || "Could not read that Drive folder");
  return (d.files || []) as DriveListFile[];
}

async function downloadAll(files: DriveListFile[], onProgress?: (p: DriveProgress) => void): Promise<File[]> {
  const out: File[] = [];
  let done = 0;
  onProgress?.({ phase: "downloading", done, total: files.length });
  for (const f of files) {
    try {
      const r = await authedFetch("gdrive", { method: "POST", body: JSON.stringify({ action: "download", fileId: f.id }) });
      if (r.ok) {
        const blob = await r.blob();
        out.push(new File([blob], f.name, { type: f.mimeType || blob.type || "image/jpeg" }));
      }
    } catch { /* skip a failed item */ }
    done++;
    onProgress?.({ phase: "downloading", done, total: files.length });
  }
  return out;
}

/** Import from a shared folder link (server lists/downloads with the API key). */
export async function importFromDriveLink(folderUrl: string, onProgress?: (p: DriveProgress) => void): Promise<File[]> {
  const folderId = parseDriveFolderId(folderUrl);
  if (!folderId) throw new Error("That doesn't look like a Google Drive folder link");
  onProgress?.({ phase: "listing" });
  const files = await listFolder(folderId);
  if (!files.length) return [];
  return downloadAll(files, onProgress);
}
