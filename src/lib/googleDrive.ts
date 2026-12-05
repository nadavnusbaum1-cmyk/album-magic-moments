// Google Drive import. Two paths, both ending in File[] that flow into the normal
// upload pipeline (renditions, HEIC, face matching) — nothing special downstream.
//   A) importFromDriveLink  — paste a "anyone with the link" folder URL. The server
//      lists/downloads with our API key; no user OAuth. Works with just GOOGLE_API_KEY.
//   B) importFromDrivePicker — the user signs in and picks a folder in Google's own
//      Picker (drive.file scope → access only to what they pick). Handles private
//      folders. Needs VITE_GOOGLE_CLIENT_ID + VITE_GOOGLE_API_KEY.
import { authedFetch } from "@/lib/auth";

const SCOPE = "https://www.googleapis.com/auth/drive.file";
const GIS_SRC = "https://accounts.google.com/gsi/client";
const GAPI_SRC = "https://apis.google.com/js/api.js";

// Show the card at all once we flip the flag (after the Google setup is done).
export const driveImportEnabled = () => import.meta.env.VITE_GDRIVE_ENABLED === "true";
// The "connect & pick" path additionally needs a browser OAuth client + API key.
export const drivePickerEnabled = () =>
  driveImportEnabled() &&
  !!import.meta.env.VITE_GOOGLE_CLIENT_ID &&
  !!import.meta.env.VITE_GOOGLE_API_KEY;

// deno-lint-ignore no-explicit-any
declare global { interface Window { google?: any; gapi?: any } }

export interface DriveProgress { phase: "auth" | "picking" | "listing" | "downloading"; done?: number; total?: number }

/** Extract the folder id from any Drive folder URL (or a bare id). */
export function parseDriveFolderId(input: string): string | null {
  const s = (input || "").trim();
  const m = s.match(/\/folders\/([a-zA-Z0-9_-]{10,})/) || s.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{20,}$/.test(s)) return s; // looks like a bare folder id
  return null;
}

let scriptPromises: Record<string, Promise<void>> = {};
function loadScript(src: string): Promise<void> {
  if (!scriptPromises[src]) {
    scriptPromises[src] = new Promise((resolve, reject) => {
      const el = document.createElement("script");
      el.src = src; el.async = true; el.defer = true;
      el.onload = () => resolve();
      el.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(el);
    });
  }
  return scriptPromises[src];
}

async function getAccessToken(): Promise<string> {
  await loadScript(GIS_SRC);
  const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID as string;
  return new Promise<string>((resolve, reject) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (resp: { access_token?: string; error?: string }) =>
        resp?.access_token ? resolve(resp.access_token) : reject(new Error(resp?.error || "Google authorization was cancelled")),
    });
    client.requestAccessToken();
  });
}

async function loadPicker(): Promise<void> {
  await loadScript(GAPI_SRC);
  await new Promise<void>((resolve) => window.gapi.load("picker", { callback: () => resolve() }));
}

/** Open Google's folder Picker; resolve with the chosen folder id (or null). */
async function pickFolder(token: string): Promise<string | null> {
  await loadPicker();
  const apiKey = import.meta.env.VITE_GOOGLE_API_KEY as string;
  const P = window.google.picker;
  return new Promise((resolve, reject) => {
    // Show photos AND folders so the gallery isn't confusingly "empty" inside a
    // folder, but still let the user select a folder (highlight it, then Select).
    const view = new P.DocsView(P.ViewId.DOCS_IMAGES_AND_VIDEOS)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(true);
    const picker = new P.PickerBuilder()
      .addView(view)
      .setTitle("Pick the event folder (tap it once, then Select)")
      .setOAuthToken(token)
      .setDeveloperKey(apiKey)
      .setCallback((data: { action: string; docs?: { id: string; type?: string; mimeType?: string }[] }) => {
        if (data.action === P.Action.PICKED) {
          const doc = data.docs?.[0];
          const isFolder = !!doc && (doc.type === "folder" || doc.mimeType === "application/vnd.google-apps.folder");
          if (isFolder) resolve(doc!.id);
          else reject(new Error("Please pick a folder (tap it once to highlight it), not a single photo"));
        } else if (data.action === P.Action.CANCEL) resolve(null);
      })
      .build();
    picker.setVisible(true);
  });
}

type DriveListFile = { id: string; name: string; mimeType: string };

async function listFolder(folderId: string, accessToken?: string): Promise<DriveListFile[]> {
  const r = await authedFetch("gdrive", { method: "POST", body: JSON.stringify({ action: "list", folderId, accessToken }) });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || "Could not read that Drive folder");
  return (d.files || []) as DriveListFile[];
}

async function downloadAll(files: DriveListFile[], accessToken: string | undefined, onProgress?: (p: DriveProgress) => void): Promise<File[]> {
  const out: File[] = [];
  let done = 0;
  onProgress?.({ phase: "downloading", done, total: files.length });
  for (const f of files) {
    try {
      const r = await authedFetch("gdrive", { method: "POST", body: JSON.stringify({ action: "download", fileId: f.id, accessToken }) });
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

/** A: import from a shared folder link (server uses the API key). */
export async function importFromDriveLink(folderUrl: string, onProgress?: (p: DriveProgress) => void): Promise<File[]> {
  const folderId = parseDriveFolderId(folderUrl);
  if (!folderId) throw new Error("That doesn't look like a Google Drive folder link");
  onProgress?.({ phase: "listing" });
  const files = await listFolder(folderId);
  if (!files.length) return [];
  return downloadAll(files, undefined, onProgress);
}

/** B: sign in, pick a folder in Google's Picker, import it (handles private folders). */
export async function importFromDrivePicker(onProgress?: (p: DriveProgress) => void): Promise<File[]> {
  onProgress?.({ phase: "auth" });
  const token = await getAccessToken();
  onProgress?.({ phase: "picking" });
  const folderId = await pickFolder(token);
  if (!folderId) return [];
  onProgress?.({ phase: "listing" });
  const files = await listFolder(folderId, token);
  if (!files.length) return [];
  return downloadAll(files, token, onProgress);
}
