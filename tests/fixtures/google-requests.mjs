import { OAuth2Client } from 'google-auth-library';

OAuth2Client.prototype.request = async function (options) {
  const endpoint = new URL(options.url).pathname;
  if (endpoint !== '/youtube/v3/search') throw new Error(`Unexpected Google request: ${endpoint}`);
  return {
    data: {
      nextPageToken: 'next-search-page',
      items: Array.from({ length: options.params.maxResults }, (_, i) => ({
        id: { videoId: `video-${i}`, kind: 'youtube#video' },
        snippet: { title: `Video ${i}`, description: 'a'.repeat(500) },
      })),
    },
  };
};
