// Resumable upload. The file goes up in chunks; before each one the server
// says how many bytes it already has, so a dropped connection, a reload or a
// server restart only costs the chunk that was in flight.
import type { UploadStatus, UploadTarget } from "@shared/schema";
import { API_BASE } from "./queryClient";

const CHUNK_BYTES = 8 * 1024 * 1024;
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];

/** `resumable` is true when trying again with the same file continues the upload. */
export class UploadFailure extends Error {
  constructor(message: string, public resumable: boolean) {
    super(message);
  }
}
type Reply = { status: number; body: any };

function send(method: string, url: string, body: Blob | string | null, signal: AbortSignal, onSent?: (bytes: number) => void) {
  return new Promise<Reply>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open(method, API_BASE + url);
    request.setRequestHeader("Content-Type", typeof body === "string" ? "application/json" : "application/octet-stream");
    if (onSent) request.upload.onprogress = (event) => onSent(event.loaded);
    request.onerror = request.ontimeout = () => reject(new Error("network"));
    request.onabort = () => reject(new DOMException("Upload cancelled", "AbortError"));
    request.onload = () => {
      let parsed: any = null;
      try {
        parsed = JSON.parse(request.responseText);
      } catch {}
      resolve({ status: request.status, body: parsed });
    };
    signal.addEventListener("abort", () => request.abort(), { once: true });
    request.send(body);
  });
}

/**
 * Upload `file` and return the id of the project created for it, or, with a
 * `target`, the id of the entry added to that project's library. Calling it
 * again with the same file continues where the last attempt stopped.
 */
export async function uploadFile(
  file: File,
  signal: AbortSignal,
  onProgress: (sentBytes: number, retrying: boolean) => void,
  target?: UploadTarget,
) {
  const aborted = () => new DOMException("Upload cancelled", "AbortError");
  let failures = 0;
  /** Wait a little longer after each failure in a row; give up after five. */
  const backOff = async (sentBytes: number) => {
    if (failures >= RETRY_DELAYS_MS.length)
      throw new UploadFailure("The connection to the server was lost. The part already sent is kept.", true);
    onProgress(sentBytes, true);
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[failures++]));
    if (signal.aborted) throw aborted();
  };
  /** Send a request; null means the server could not be reached or failed. */
  const attempt = async (request: Promise<Reply>) => {
    const reply = await request.catch(() => null);
    if (signal.aborted) throw aborted();
    return reply && reply.status < 500 ? reply : null;
  };

  let upload: UploadStatus | undefined;
  while (!upload) {
    const reply = await attempt(
      send("POST", "/api/uploads", JSON.stringify({
        name: file.name,
        sizeBytes: file.size,
        fingerprint: `${file.name}:${file.lastModified}`,
        ...(target && { target }),
      }), signal),
    );
    if (reply?.status === 200) upload = reply.body;
    else if (reply) throw new UploadFailure(reply.body?.message ?? "The upload could not be started.", false);
    else await backOff(0);
  }

  let offset = upload.received;
  for (;;) {
    onProgress(offset, false);
    const from = offset;
    const reply = await attempt(
      send("PATCH", `/api/uploads/${upload.id}?offset=${from}`, file.slice(from, from + CHUNK_BYTES), signal,
        (sent) => onProgress(from + sent, false)),
    );
    if (reply?.status === 200) {
      const status = reply.body as UploadStatus;
      const made = status.projectId ?? status.assetId;
      if (made) return made;
      offset = status.received;
      failures = 0;
      continue;
    }
    // 400: the chunk was cut short. 409: it started at the wrong byte.
    if (reply && reply.status !== 400 && reply.status !== 409)
      throw new UploadFailure(reply.body?.message ?? "The upload did not finish.", false);
    // Wait, then ask the server how much it has and continue from there.
    await backOff(from);
    const status = await attempt(send("GET", `/api/uploads/${upload.id}`, null, signal));
    if (status?.status === 200) offset = (status.body as UploadStatus).received;
    else if (status) throw new UploadFailure("The upload was lost on the server. Choose the file again.", false);
  }
}
