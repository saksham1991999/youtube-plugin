import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OAuth2Client } from 'google-auth-library';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getAuthClient } from '../src/auth.js';
import { videosBaseTools } from '../src/tools-videos-base.js';

vi.mock('../src/auth.js', () => ({ getAuthClient: vi.fn(), getYoutubeService: vi.fn() }));

let directory: string;
let filePath: string;
let auth: OAuth2Client;
const session = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test-session';

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'youtube-upload-'));
  filePath = path.join(directory, 'video.mp4');
  auth = new OAuth2Client();
  auth.setCredentials({ access_token: 'mock-credential' });
  vi.mocked(getAuthClient).mockResolvedValue(auth);
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

it('resumes an interrupted upload from YouTube’s confirmed byte offset', async () => {
  fs.writeFileSync(filePath, '0123456789');
  const fetchRequest = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 200, headers: { Location: session } }))
    .mockRejectedValueOnce(new TypeError('connection interrupted'))
    .mockResolvedValueOnce(new Response(null, { status: 308, headers: { Range: 'bytes=0-3', 'Content-Type': 'application/json' } }))
    .mockResolvedValueOnce(Response.json({ id: 'uploaded', status: { privacyStatus: 'private' } }, { status: 201 }));
  auth.transporter.defaults.fetchImplementation = fetchRequest;

  const tool = videosBaseTools.upload_video;
  const result = await tool.handler(tool.inputSchema.parse({ filePath, title: 'Test upload', madeForKids: true, notifySubscribers: false }));

  const requests = fetchRequest.mock.calls.map(([url, request]) => ({
    url: new URL(String(url)),
    method: request?.method,
    headers: new Headers(request?.headers),
    data: request?.body,
  }));
  expect(requests.map(({ method }) => method)).toEqual(['POST', 'PUT', 'PUT', 'PUT']);
  expect(requests[0]?.url.searchParams.get('uploadType')).toBe('resumable');
  expect(requests[0]?.url.searchParams.get('notifySubscribers')).toBe('false');
  expect(JSON.parse(String(requests[0]?.data)).status).toEqual({ privacyStatus: 'private', selfDeclaredMadeForKids: true });
  expect(requests.slice(1).map(({ url }) => url.href)).toEqual([session, session, session]);
  expect(requests.slice(1).map(({ headers }) => headers.get('Content-Range'))).toEqual(['bytes 0-9/10', 'bytes */10', 'bytes 4-9/10']);
  expect(requests[2]?.headers.get('Content-Length')).toBe('0');
  expect(requests[3]?.data).toEqual(Buffer.from('456789'));
  expect(result.video.id).toBe('uploaded');
});

it('uploads a file in bounded chunks without restarting the session', async () => {
  const fd = fs.openSync(filePath, 'w');
  const chunkBytes = 8 * 1024 * 1024;
  fs.ftruncateSync(fd, chunkBytes + 3);
  fs.closeSync(fd);
  const fetchRequest = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 200, headers: { Location: session } }))
    .mockResolvedValueOnce(new Response(null, { status: 308, headers: { Range: `bytes=0-${chunkBytes - 1}` } }))
    .mockResolvedValueOnce(Response.json({ id: 'uploaded' }, { status: 201 }));
  auth.transporter.defaults.fetchImplementation = fetchRequest;

  const tool = videosBaseTools.upload_video;
  await tool.handler(tool.inputSchema.parse({ filePath, title: 'Chunked upload' }));
  const ranges = fetchRequest.mock.calls.slice(1).map(([, request]) => new Headers(request?.headers).get('Content-Range'));
  expect(ranges).toEqual([`bytes 0-${chunkBytes - 1}/${chunkBytes + 3}`, `bytes ${chunkBytes}-${chunkBytes + 2}/${chunkBytes + 3}`]);
});
