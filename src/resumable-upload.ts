import { open, type FileHandle } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { OAuth2Client } from 'google-auth-library';
import type { youtube_v3 } from 'googleapis';

const CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_RETRIES = 5;
const REQUEST_TIMEOUT_MS = 300_000;

async function readChunk(file: FileHandle, start: number, length: number): Promise<Buffer> {
  const data = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(data, offset, length - offset, start + offset);
    if (!bytesRead) throw new Error('The video file ended before the upload completed.');
    offset += bytesRead;
  }
  return data;
}

function sessionUrl(location: string | null): URL {
  if (!location) throw new Error('YouTube did not return a resumable upload URL.');
  const url = new URL(location);
  if (url.protocol !== 'https:' || url.username || url.password ||
    !url.hostname.endsWith('.googleapis.com')) {
    throw new Error('YouTube returned an invalid resumable upload URL.');
  }
  return url;
}

function retryDelay(retries: number, retryAfter?: string | null): number {
  const serverDelay = retryAfter && (/^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now());
  return typeof serverDelay === 'number' && serverDelay > 0 ? serverDelay : 250 * 2 ** (retries - 1);
}

export async function uploadVideoResumable(
  auth: OAuth2Client,
  filePath: string,
  mimeType: string,
  notifySubscribers: boolean,
  metadata: youtube_v3.Schema$Video,
): Promise<{ video: youtube_v3.Schema$Video; fileSize: number }> {
  const file = await open(filePath, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size === 0) throw new Error('filePath must point to a non-empty video file.');
    const fileSize = stat.size;
    const start = await auth.request({
      url: 'https://www.googleapis.com/upload/youtube/v3/videos',
      method: 'POST',
      params: { uploadType: 'resumable', part: 'snippet,status', notifySubscribers: String(notifySubscribers) },
      headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': mimeType, 'X-Upload-Content-Length': String(fileSize) },
      data: metadata,
      redirect: 'manual',
      retry: false,
      responseType: 'json',
      timeout: REQUEST_TIMEOUT_MS,
    });
    const url = sessionUrl(start.headers.get('location'));
    let offset: number = 0;
    let retries = 0;
    let checkingStatus = false;
    let retryAfter: string | null | undefined;

    for (;;) {
      if (retries > MAX_RETRIES) throw new Error('The resumable upload stalled after repeated attempts to reconnect.');
      if (retryAfter || retries > 0) await delay(retryDelay(Math.max(1, retries), retryAfter));
      const length: number = checkingStatus ? 0 : Math.min(CHUNK_BYTES, fileSize - offset);
      const contentRange = length === 0 ? `bytes */${fileSize}` : `bytes ${offset}-${offset + length - 1}/${fileSize}`;
      const data = length === 0 ? undefined : await readChunk(file, offset, length);

      let response;
      try {
        response = await auth.request<youtube_v3.Schema$Video>({
          url: url.href,
          method: 'PUT',
          headers: { 'Content-Type': mimeType, 'Content-Length': String(length), 'Content-Range': contentRange },
          data,
          redirect: 'manual',
          retry: false,
          responseType: 'json',
          timeout: REQUEST_TIMEOUT_MS,
          validateStatus: (status) => status === 308 || status === 200 || status === 201,
        });
      } catch (error) {
        const failed = (error as { response?: { status: number; headers: Headers } })?.response;
        if (failed && failed.status !== 408 && failed.status !== 429 && failed.status < 500) {
          throw new Error(`YouTube rejected the resumable upload (HTTP ${failed.status}).`);
        }
        checkingStatus = true;
        retryAfter = failed?.headers?.get('retry-after');
        retries++;
        continue;
      }

      if (response.status !== 308) {
        if (!response.data?.id) throw new Error('YouTube did not return an ID for the uploaded video.');
        return { video: response.data, fileSize };
      }

      const range: string | null = response.headers.get('range');
      const match = range?.match(/^bytes=0-(\d+)$/i);
      const nextOffset = range === null ? 0 : match ? Number(match[1]) + 1 : NaN;
      if (!Number.isSafeInteger(nextOffset) || nextOffset < offset || nextOffset > fileSize) {
        throw new Error('YouTube returned an invalid byte range for the resumable upload.');
      }
      retryAfter = response.headers.get('retry-after');
      retries = nextOffset > offset ? 0 : retries + 1;
      checkingStatus = nextOffset === fileSize;
      offset = nextOffset;
    }
  } finally {
    await file.close();
  }
}
