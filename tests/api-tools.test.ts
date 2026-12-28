import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getYoutubeAnalyticsService, getYoutubeService } from '../src/auth.js';
import { analyticsBaseTools } from '../src/tools-analytics-base.js';
import { analyticsTools } from '../src/tools-analytics.js';
import { contentTools } from '../src/tools-content.js';
import { liveTools } from '../src/tools-live.js';
import { videosBaseTools } from '../src/tools-videos-base.js';

vi.mock('../src/auth.js', () => ({ getYoutubeService: vi.fn(), getYoutubeAnalyticsService: vi.fn() }));

const period = { startDate: '2025-01-01', endDate: '2025-01-31' };
const broadcasts = vi.fn().mockResolvedValue({ data: {} });
const chats = vi.fn().mockResolvedValue({ data: {} });
const reports = vi.fn().mockResolvedValue({ data: {} });
const videosList = vi.fn();
const videosUpdate = vi.fn(async ({ requestBody }) => ({ data: requestBody }));
const captionsUpdate = vi.fn(async ({ requestBody }) => ({ data: requestBody }));

beforeEach(() => {
  vi.clearAllMocks();
  reports.mockResolvedValue({ data: {} });
  vi.mocked(getYoutubeService).mockResolvedValue({
    liveBroadcasts: { list: broadcasts },
    liveChatMessages: { list: chats },
    videos: { list: videosList, update: videosUpdate },
    captions: { update: captionsUpdate },
  } as never);
  vi.mocked(getYoutubeAnalyticsService).mockResolvedValue({ reports: { query: reports } } as never);
});

describe('YouTube API requests', () => {
  it('sends exactly one live-broadcast filter for each status', async () => {
    const tool = liveTools.list_live_broadcasts;
    await tool.handler(tool.inputSchema.parse({}));
    expect(broadcasts).toHaveBeenLastCalledWith(expect.objectContaining({ mine: true }));
    expect(broadcasts.mock.lastCall?.[0]).not.toHaveProperty('broadcastStatus');
    for (const status of ['active', 'completed', 'upcoming']) {
      await tool.handler(tool.inputSchema.parse({ status }));
      expect(broadcasts).toHaveBeenLastCalledWith(expect.objectContaining({ broadcastStatus: status }));
      expect(broadcasts.mock.lastCall?.[0]).not.toHaveProperty('mine');
    }
  });

  it('uses the supported live-chat page-size range', async () => {
    const tool = liveTools.list_live_chat_messages;
    await tool.handler(tool.inputSchema.parse({ liveChatId: 'chat' }));
    expect(chats).toHaveBeenCalledWith(expect.objectContaining({ maxResults: 200 }));
    expect(tool.inputSchema.safeParse({ liveChatId: 'chat', maxResults: 2000 }).success).toBe(true);
    expect(tool.inputSchema.safeParse({ liveChatId: 'chat', maxResults: 199 }).success).toBe(false);
  });

  it('writes the declared audience field and preserves writable video status', async () => {
    videosList.mockResolvedValue({
      data: { items: [{
        id: 'video',
        snippet: { title: 'Existing title', categoryId: '22', channelId: 'read-only' },
        status: { privacyStatus: 'private', madeForKids: true, selfDeclaredMadeForKids: true, embeddable: true, uploadStatus: 'processed' },
      }] },
    });
    const tool = videosBaseTools.update_video;
    const result = await tool.handler(tool.inputSchema.parse({ videoId: 'video', madeForKids: false }));
    expect(videosUpdate).toHaveBeenCalledWith({
      part: ['status'],
      requestBody: { id: 'video', status: { privacyStatus: 'private', selfDeclaredMadeForKids: false, embeddable: true } },
    });
    expect(result.video).toMatchObject({ title: 'Existing title', selfDeclaredMadeForKids: false });
  });

  it('uses the documented traffic-source dimension', async () => {
    const tool = analyticsTools.get_traffic_source_report;
    await tool.handler(tool.inputSchema.parse(period));
    expect(reports).toHaveBeenCalledWith(expect.objectContaining({ dimensions: 'insightTrafficSourceType' }));
  });

  it('batches video metadata lookups and preserves Analytics ranking', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `video-${i}`);
    reports.mockResolvedValue({ data: { rows: ids.map((id) => [id]), columnHeaders: [{ name: 'video' }] } });
    videosList.mockImplementation(async ({ id }: { id: string[] }) => ({
      data: { items: id.map((videoId) => ({ id: videoId, snippet: { title: `Title ${videoId}` } })).reverse() },
    }));
    const tool = analyticsBaseTools.get_top_videos;
    const result = await tool.handler(tool.inputSchema.parse({ ...period, maxResults: 51 }));
    expect(videosList.mock.calls.map(([args]) => args.id.length)).toEqual([50, 1]);
    expect(result.videos.map(({ videoId }: { videoId: string }) => videoId)).toEqual(ids);
    expect(result.videos.at(-1)?.title).toBe('Title video-50');
    for (const metric of ['likes', 'comments']) {
      expect(tool.inputSchema.safeParse({ ...period, metric }).success).toBe(false);
    }
  });

  it('rejects caption renames before sending a request and accepts draft edits', async () => {
    const tool = contentTools.update_caption_track;
    expect(() => tool.inputSchema.parse({ captionTrackId: 'caption', name: 'New' })).toThrow(/does not support renaming/);
    expect(captionsUpdate).not.toHaveBeenCalled();
    await tool.handler(tool.inputSchema.parse({ captionTrackId: 'caption', isDraft: false }));
    expect(captionsUpdate).toHaveBeenCalledWith({ part: ['snippet'], requestBody: { id: 'caption', snippet: { isDraft: false } } });
  });
});
