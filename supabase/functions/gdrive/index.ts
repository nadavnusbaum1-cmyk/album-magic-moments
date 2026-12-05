// Google Drive import proxy. Two modes:
//   A) Public shared folder — no user OAuth; the server uses GOOGLE_API_KEY to
//      list/download files from a folder shared "anyone with the link".
//   B) Picked folder — the browser gets a drive.file OAuth token via the Google
//      Picker and passes it here; we list/download with that token.
// We only proxy Drive's own API (never arbitrary URLs), and require a logged-in
// HeyMori user so our API key can't be abused anonymously. Returns file lists and
// raw bytes that the browser turns into File[] for the normal upload pipeline.
import { corsHeaders, getUser } from "../_shared/auth.ts";

const DRIVE = "https://www.googleapis.com/drive/v3";

function j(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

type DriveFile = { id: string; name: string; mimeType: string; size?: string };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    const { action, folderId, fileId, accessToken } = await req.json() as {
      action?: string; folderId?: string; fileId?: string; accessToken?: string;
    };

    // Require a logged-in HeyMori user (any) so the shared API key isn't abused.
    const user = await getUser(req);
    if (!user) return j({ error: "Unauthorized" }, 401);

    const apiKey = Deno.env.get("GOOGLE_API_KEY");
    if (!accessToken && !apiKey) return j({ error: "Drive import isn't configured (missing GOOGLE_API_KEY)", code: "not_configured" }, 400);

    // Apply Google auth: the user's OAuth token (B) or our API key (A).
    const withAuth = (raw: string): { url: string; headers: Record<string, string> } => {
      const u = new URL(raw);
      const headers: Record<string, string> = {};
      if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;
      else if (apiKey) u.searchParams.set("key", apiKey);
      return { url: u.toString(), headers };
    };

    if (action === "list") {
      if (!folderId) return j({ error: "folderId required" }, 400);
      // Walk the folder tree (BFS) collecting images + videos, bounded for safety.
      const files: DriveFile[] = [];
      const queue = [folderId];
      let calls = 0;
      while (queue.length && files.length < 5000 && calls < 400) {
        const fid = queue.shift()!;
        let pageToken = "";
        do {
          calls++;
          const u = new URL(`${DRIVE}/files`);
          u.searchParams.set("q", `'${fid.replace(/'/g, "\\'")}' in parents and trashed=false`);
          u.searchParams.set("fields", "nextPageToken,files(id,name,mimeType,size)");
          u.searchParams.set("pageSize", "1000");
          u.searchParams.set("supportsAllDrives", "true");
          u.searchParams.set("includeItemsFromAllDrives", "true");
          u.searchParams.set("orderBy", "name_natural");
          if (pageToken) u.searchParams.set("pageToken", pageToken);
          const { url, headers } = withAuth(u.toString());
          const r = await fetch(url, { headers });
          const d = await r.json();
          if (!r.ok) return j({ error: d?.error?.message || "Drive list failed", code: "list_failed" }, r.status === 404 ? 404 : 400);
          for (const f of (d.files || []) as DriveFile[]) {
            if (f.mimeType === "application/vnd.google-apps.folder") queue.push(f.id);
            else if (/^(image|video)\//.test(f.mimeType)) files.push({ id: f.id, name: f.name, mimeType: f.mimeType, size: f.size });
          }
          pageToken = d.nextPageToken || "";
        } while (pageToken && files.length < 5000 && calls < 400);
      }
      return j({ files, count: files.length });
    }

    if (action === "download") {
      if (!fileId) return j({ error: "fileId required" }, 400);
      const u = new URL(`${DRIVE}/files/${encodeURIComponent(fileId)}`);
      u.searchParams.set("alt", "media");
      u.searchParams.set("supportsAllDrives", "true");
      const { url, headers } = withAuth(u.toString());
      const r = await fetch(url, { headers });
      if (!r.ok || !r.body) return j({ error: `Drive download failed (${r.status})` }, r.status || 502);
      return new Response(r.body, { status: 200, headers: { ...corsHeaders, "Content-Type": r.headers.get("content-type") || "application/octet-stream" } });
    }

    return j({ error: "unknown action" }, 400);
  } catch (e) {
    return j({ error: e instanceof Error ? e.message : "Unknown" }, 500);
  }
});
