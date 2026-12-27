import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CLIENT_ANDROID_VR,
  CLIENT_IOS,
  CompositeSourceEngine,
  DirectSource,
  HlsPlaylist,
  HlsSource,
  PoTokenProvider,
  SoundCloudSource,
  SpotifySource,
  TrackSource,
  YouTubeSource,
  appendPotQueryParam,
  extractClientIdFromJs,
  extractPlayerIdFromIframe,
  extractScriptUrls,
  extractSpotifyEntityJson,
  extractStsFromPlayerJs,
  makeTrackInfo,
  parsePlayerResponse,
  parsePlaylistResponse,
  parseSearchResponse,
  parseSearchTracksJson,
  parseSpotifyCollection,
  parseSpotifySingleTrack,
  parseSpotifyUrl,
  parseYoutubeInput,
  parseYoutubeUrl,
  rankTranscodings,
  resolveHlsStream,
  resolveHlsStreamUnrestricted,
  selectBestTranscoding,
  type HlsMediaPlaylist,
  type HlsMasterPlaylist,
  type LoadResult,
  type ScTranscoding,
} from '../src/index.js';
import { buildHttpClient } from '../src/http/client.js';

// ---------------------------------------------------------------------------
// Mock HTTP/1.1 server (port of spawn_mock_http_server from source_tests.rs)
// ---------------------------------------------------------------------------

interface MockRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface MockResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

type MockHandler = (req: MockRequest) => MockResponse | Promise<MockResponse>;

interface MockServer {
  url: string;
  close: () => Promise<void>;
}

async function spawnMockHttpServer(handler: MockHandler): Promise<MockServer> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let out: MockResponse;
        try {
          out = await handler({
            method: req.method ?? 'GET',
            path: req.url ?? '/',
            headers: req.headers,
            body,
          });
        } catch (err) {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end(String(err));
          return;
        }
        const respBody = out.body ?? '';
        // Normalize header names case-insensitively so callers can override defaults
        // (e.g. HEAD /song.webm advertising Content-Length: 54321 with an empty body).
        const headers: Record<string, string | number> = {
          connection: 'close',
          ...(out.headers ?? {}),
        };
        const lowerKeys = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
        if (!lowerKeys.has('content-length')) headers['content-length'] = Buffer.byteLength(respBody);
        res.writeHead(out.status, headers);
        if (req.method === 'HEAD') res.end();
        else res.end(respBody);
      })();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function jsonResp(value: unknown, status = 200): MockResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  };
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

describe('source-engine routing (source_tests.rs)', () => {
  it('routing_urls_prefixes_and_plain_text', () => {
    const engine = CompositeSourceEngine.default();

    expect(engine.routeSourceName('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('youtube');
    expect(engine.routeSourceName('https://youtu.be/dQw4w9WgXcQ')).toBe('youtube');
    expect(engine.routeSourceName('https://music.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('youtube');
    expect(engine.routeSourceName('https://www.youtube.com/shorts/abc123XYZ')).toBe('youtube');
    expect(engine.routeSourceName('https://www.youtube.com/playlist?list=PL123456')).toBe('youtube');
    expect(engine.routeSourceName('ytsearch:lofi hip hop')).toBe('youtube');
    expect(engine.routeSourceName('never gonna give you up')).toBe('youtube');

    expect(engine.routeSourceName('https://soundcloud.com/artist/my-track')).toBe('soundcloud');
    expect(engine.routeSourceName('https://soundcloud.com/artist/sets/my-set')).toBe('soundcloud');
    expect(engine.routeSourceName('scsearch:synthwave mix')).toBe('soundcloud');

    expect(engine.routeSourceName('https://cdn.example.com/live/audio.m3u8?token=xyz')).toBe('hls');

    expect(engine.routeSourceName('https://cdn.example.com/audio/track.opus')).toBe('direct');
    expect(engine.routeSourceName('file:///C:/Users/demo/song.ogg')).toBe('direct');
    expect(engine.routeSourceName('C:\\Music\\song.mp3')).toBe('direct');

    expect(() => engine.routeSourceName('ftp://example.com/file.mp3')).toThrow(
      'source resolution error: unsupported URL scheme in query: ftp://example.com/file.mp3',
    );
    expect(() => engine.routeSourceName('   ')).toThrow('source resolution error: empty query');
  });
});

// ---------------------------------------------------------------------------
// YouTube
// ---------------------------------------------------------------------------

describe('source-engine YouTube', () => {
  it('youtube_url_and_input_parsing', () => {
    expect(parseYoutubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s')).toEqual({
      kind: 'Video',
      videoId: 'dQw4w9WgXcQ',
    });
    expect(parseYoutubeUrl('https://youtu.be/9bZkp7q19f0?si=test')).toEqual({
      kind: 'Video',
      videoId: '9bZkp7q19f0',
    });
    expect(parseYoutubeUrl('https://music.youtube.com/watch?v=kJQP7kiw5Fk')).toEqual({
      kind: 'Video',
      videoId: 'kJQP7kiw5Fk',
    });
    expect(parseYoutubeUrl('https://www.youtube.com/shorts/shortId123')).toEqual({
      kind: 'Video',
      videoId: 'shortId123',
    });
    expect(
      parseYoutubeUrl(
        'https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI',
      ),
    ).toEqual({
      kind: 'Playlist',
      playlistId: 'PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI',
    });
    expect(parseYoutubeInput('ytsearch:daft punk around the world')).toEqual({
      kind: 'Search',
      query: 'daft punk around the world',
    });
    expect(parseYoutubeInput('daft punk')).toEqual({
      kind: 'Search',
      query: 'daft punk',
    });
    expect(parseYoutubeInput('https://soundcloud.com/foo/bar')).toBeNull();
  });

  it('youtube_player_format_selection_opus_aac_and_live_hls', () => {
    const user = '42';

    // 1. Prefers WebM Opus itag 251 over 250 and MP4 AAC 140.
    const opusFixture = {
      playabilityStatus: { status: 'OK' },
      videoDetails: {
        videoId: 'vid12345678',
        title: 'Test Opus Track',
        author: 'Test Artist',
        lengthSeconds: '215',
        isLive: false,
        thumbnail: {
          thumbnails: [
            { url: 'https://i.ytimg.com/vi/vid12345678/default.jpg', width: 120 },
            { url: 'https://i.ytimg.com/vi/vid12345678/maxresdefault.jpg', width: 1280 },
          ],
        },
      },
      streamingData: {
        adaptiveFormats: [
          {
            itag: 140,
            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
            bitrate: 129000,
            url: 'https://rr1.googlevideo.com/aac140',
          },
          {
            itag: 250,
            mimeType: 'audio/webm; codecs="opus"',
            bitrate: 70000,
            url: 'https://rr1.googlevideo.com/opus250',
          },
          {
            itag: 251,
            mimeType: 'audio/webm; codecs="opus"',
            bitrate: 160000,
            url: 'https://rr1.googlevideo.com/opus251',
          },
        ],
      },
    };

    const resolved = parsePlayerResponse(opusFixture, 'TestUA/1.0', user);
    expect(resolved.streamUrl).toBe('https://rr1.googlevideo.com/opus251');
    expect(resolved.isOpusPassthrough).toBe(true);
    expect(resolved.containerHint).toBe('webm');
    expect(resolved.info.durationMs).toBe(215_000);
    expect(resolved.info.isStream).toBe(false);
    expect(resolved.info.isSeekable).toBe(true);
    expect(resolved.info.artworkUrl).toBe(
      'https://i.ytimg.com/vi/vid12345678/maxresdefault.jpg',
    );
    expect(resolved.headers['User-Agent']).toBe('TestUA/1.0');
    expect(resolved.info.requester).toBe(user);

    // 2. Skips signatureCipher-only opus and falls back to MP4 AAC itag 140.
    const aacFallbackFixture = {
      playabilityStatus: { status: 'OK' },
      videoDetails: {
        videoId: 'vidAac12345',
        title: 'AAC Fallback',
        author: 'Artist',
        lengthSeconds: '100',
      },
      streamingData: {
        adaptiveFormats: [
          {
            itag: 251,
            mimeType: 'audio/webm; codecs="opus"',
            bitrate: 160000,
            signatureCipher: 's=abc&sp=sig&url=https://example.com',
          },
          {
            itag: 140,
            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
            bitrate: 128000,
            url: 'https://rr2.googlevideo.com/aac140',
          },
        ],
      },
    };

    const resolvedAac = parsePlayerResponse(aacFallbackFixture, 'UA', null);
    expect(resolvedAac.streamUrl).toBe('https://rr2.googlevideo.com/aac140');
    expect(resolvedAac.isOpusPassthrough).toBe(false);
    expect(resolvedAac.containerHint).toBe('mp4');

    // 3. Livestream uses hlsManifestUrl.
    const liveFixture = {
      playabilityStatus: { status: 'OK' },
      videoDetails: {
        videoId: 'live1234567',
        title: '24/7 Lofi Radio',
        author: 'Lofi Girl',
        lengthSeconds: '0',
        isLive: true,
      },
      streamingData: {
        hlsManifestUrl:
          'https://manifest.googlevideo.com/api/manifest/hls_playlist/index.m3u8',
      },
    };

    const resolvedLive = parsePlayerResponse(liveFixture, 'UA', null);
    expect(resolvedLive.streamUrl).toBe(
      'https://manifest.googlevideo.com/api/manifest/hls_playlist/index.m3u8',
    );
    expect(resolvedLive.isOpusPassthrough).toBe(false);
    expect(resolvedLive.containerHint).toBe('hls');
    expect(resolvedLive.info.isStream).toBe(true);
    expect(resolvedLive.info.isSeekable).toBe(false);
    expect(resolvedLive.info.durationMs).toBeNull();
  });

  it('youtube_search_and_playlist_fixture_parsing', () => {
    const searchFixture = {
      contents: {
        twoColumnSearchResultsRenderer: {
          primaryContents: {
            sectionListRenderer: {
              contents: [
                {
                  itemSectionRenderer: {
                    contents: [
                      {
                        videoRenderer: {
                          videoId: 'abc12345678',
                          title: { runs: [{ text: 'Synthwave Chill Mix' }] },
                          ownerText: { runs: [{ text: 'Retro Channel' }] },
                          lengthText: { simpleText: '1:02:05' },
                          thumbnail: {
                            thumbnails: [
                              { url: 'https://i.ytimg.com/1.jpg', width: 320 },
                            ],
                          },
                        },
                      },
                      {
                        videoRenderer: {
                          videoId: 'live9999999',
                          title: { simpleText: 'Live Beats' },
                          shortBylineText: { runs: [{ text: 'Beats Radio' }] },
                          badges: [
                            {
                              metadataBadgeRenderer: {
                                style: 'BADGE_STYLE_TYPE_LIVE_NOW',
                                label: 'LIVE',
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    };

    const results = parseSearchResponse(searchFixture, null);
    expect(results).toHaveLength(2);
    expect(results[0]!.identifier).toBe('abc12345678');
    expect(results[0]!.title).toBe('Synthwave Chill Mix');
    expect(results[0]!.author).toBe('Retro Channel');
    expect(results[0]!.durationMs).toBe(3_725_000);
    expect(results[0]!.isStream).toBe(false);
    expect(results[0]!.source).toEqual(TrackSource.YouTube);

    expect(results[1]!.identifier).toBe('live9999999');
    expect(results[1]!.isStream).toBe(true);
    expect(results[1]!.durationMs).toBeNull();

    const playlistFixture = {
      header: {
        playlistHeaderRenderer: {
          title: { simpleText: 'Coding Focus' },
        },
      },
      contents: {
        twoColumnBrowseResultsRenderer: {
          tabs: [
            {
              tabRenderer: {
                content: {
                  sectionListRenderer: {
                    contents: [
                      {
                        itemSectionRenderer: {
                          contents: [
                            {
                              playlistVideoListRenderer: {
                                contents: [
                                  {
                                    playlistVideoRenderer: {
                                      videoId: 'p1',
                                      title: { runs: [{ text: 'Track One' }] },
                                      shortBylineText: { runs: [{ text: 'Artist 1' }] },
                                      lengthSeconds: '180',
                                    },
                                  },
                                  {
                                    playlistVideoRenderer: {
                                      videoId: 'p2',
                                      title: { runs: [{ text: 'Track Two' }] },
                                      shortBylineText: { runs: [{ text: 'Artist 2' }] },
                                      lengthText: { simpleText: '4:10' },
                                    },
                                  },
                                ],
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    };

    const playlist = parsePlaylistResponse(playlistFixture, null);
    expect(playlist.name).toBe('Coding Focus');
    expect(playlist.tracks).toHaveLength(2);
    expect(playlist.tracks[0]!.durationMs).toBe(180_000);
    expect(playlist.tracks[1]!.durationMs).toBe(250_000);
  });

  it('youtube_multi_client_fallback_via_mock_server', async () => {
    const calls: string[] = [];
    const mock = await spawnMockHttpServer((req) => {
      if (req.path.startsWith('/youtubei/v1/visitor_id')) {
        return jsonResp({ responseContext: { visitorData: 'mock_visitor_123' } });
      }
      if (req.path.startsWith('/youtubei/v1/player')) {
        const v = JSON.parse(req.body) as {
          context?: { client?: { clientName?: string } };
        };
        const clientName = v.context?.client?.clientName ?? '';
        calls.push(clientName);

        if (clientName === 'VISIONOS' || clientName === 'IOS') {
          return jsonResp({
            playabilityStatus: {
              status: 'LOGIN_REQUIRED',
              reason: "Sign in to confirm you're not a bot",
            },
          });
        }

        return jsonResp({
          playabilityStatus: { status: 'OK' },
          videoDetails: {
            videoId: 'fallbackVid',
            title: 'Fallback Success',
            author: 'Tester',
            lengthSeconds: '90',
          },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 251,
                mimeType: 'audio/webm; codecs="opus"',
                bitrate: 160000,
                url: 'https://cdn.example.com/audio.webm',
              },
            ],
          },
        });
      }
      return { status: 404 };
    });

    try {
      const pot = PoTokenProvider.withClient(buildHttpClient()).withWorkerDisabled();
      pot.setStaticToken(null);
      pot.setHttpUrl(null);
      const yt = YouTubeSource.new().withBaseUrl(mock.url).withPotProvider(pot);
      const result = await yt.load('https://www.youtube.com/watch?v=fallbackVid', null);
      expect(result.kind).toBe('Track');
      const resolved = (result as Extract<LoadResult, { kind: 'Track' }>).track;
      expect(resolved.info.title).toBe('Fallback Success');
      expect(resolved.isOpusPassthrough).toBe(true);
      expect(resolved.containerHint).toBe('webm');
      expect(calls).toEqual(['VISIONOS', 'IOS', 'ANDROID_VR']);
    } finally {
      await mock.close();
    }
  });

  it('youtube_bot_check_client_is_cooled_down_between_requests', async () => {
    const calls: string[] = [];
    const mock = await spawnMockHttpServer((req) => {
      if (req.path.startsWith('/youtubei/v1/visitor_id')) {
        return jsonResp({ responseContext: { visitorData: 'mock_visitor_123' } });
      }
      if (req.path.startsWith('/youtubei/v1/player')) {
        const v = JSON.parse(req.body) as {
          context?: { client?: { clientName?: string } };
        };
        const clientName = v.context?.client?.clientName ?? '';
        calls.push(clientName);
        if (clientName === 'IOS') {
          return jsonResp({
            playabilityStatus: {
              status: 'LOGIN_REQUIRED',
              reason: "Sign in to confirm you're not a bot",
            },
          });
        }
        return jsonResp({
          playabilityStatus: { status: 'OK' },
          videoDetails: {
            videoId: 'cooldownVid',
            title: 'Cooldown Success',
            author: 'Tester',
            lengthSeconds: '90',
          },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 251,
                mimeType: 'audio/webm; codecs="opus"',
                bitrate: 160000,
                url: 'https://cdn.example.com/audio.webm',
              },
            ],
          },
        });
      }
      return { status: 404 };
    });

    try {
      const pot = PoTokenProvider.withClient(buildHttpClient()).withWorkerDisabled();
      pot.setStaticToken(null);
      pot.setHttpUrl(null);
      const yt = YouTubeSource.new()
        .withBaseUrl(mock.url)
        .withPlayerClients([CLIENT_IOS, CLIENT_ANDROID_VR])
        .withPotProvider(pot);
      for (let i = 0; i < 2; i++) {
        const result = await yt.load('https://www.youtube.com/watch?v=cooldownVid', null);
        expect(result.kind).toBe('Track');
        const resolved = (result as Extract<LoadResult, { kind: 'Track' }>).track;
        expect(resolved.info.title).toBe('Cooldown Success');
      }
      expect(calls).toEqual(['IOS', 'ANDROID_VR', 'ANDROID_VR']);
    } finally {
      await mock.close();
    }
  });

  it('youtube_huge_duration_saturates_without_overflow', () => {
    const fixture = {
      playabilityStatus: { status: 'OK' },
      videoDetails: {
        videoId: 'hugeDurVid1',
        title: 'Huge Duration',
        author: 'Tester',
        lengthSeconds: '18446744073709551615',
      },
      streamingData: {
        adaptiveFormats: [
          {
            itag: 251,
            mimeType: 'audio/webm; codecs="opus"',
            bitrate: 160000,
            url: 'https://cdn.example.com/audio.webm',
          },
        ],
      },
    };
    const resolved = parsePlayerResponse(fixture, 'UA', null);
    // Rust saturates milliseconds at u64::MAX (`duration_ms == Some(u64::MAX)`); JS converts
    // that saturated u64 to the nearest representable double (18446744073709552000).
    expect(resolved.info.durationMs).not.toBeNull();
    expect(Number.isFinite(resolved.info.durationMs!)).toBe(true);
    expect(resolved.info.durationMs).toBe(Number(0xffffffffffffffffn));
    expect(resolved.info.durationMs).toBe(18_446_744_073_709_552_000);
  });
});

// ---------------------------------------------------------------------------
// SoundCloud
// ---------------------------------------------------------------------------

describe('source-engine SoundCloud', () => {
  it('soundcloud_js_scraping_transcoding_selection_and_search_fixture', () => {
    const html = `
        <html><head></head><body>
        <script src="https://a-v2.sndcdn.com/assets/0-1234.js"></script>
        <script src="https://a-v2.sndcdn.com/assets/49-abcd.js"></script>
        </body></html>
    `;
    const scripts = extractScriptUrls(html);
    expect(scripts).toEqual([
      'https://a-v2.sndcdn.com/assets/0-1234.js',
      'https://a-v2.sndcdn.com/assets/49-abcd.js',
    ]);

    const js = 'var a={client_id:"ScClientId1234567890AbCdEfGhIjKl",other:1};';
    expect(extractClientIdFromJs(js)).toBe('ScClientId1234567890AbCdEfGhIjKl');

    const transcodings: ScTranscoding[] = [
      {
        url: 'https://api-v2.soundcloud.com/media/mp3_hls',
        preset: 'mp3_0_0',
        format: { protocol: 'hls', mimeType: 'audio/mpeg' },
      },
      {
        url: 'https://api-v2.soundcloud.com/media/mp3_prog',
        preset: 'mp3_0_0',
        format: { protocol: 'progressive', mimeType: 'audio/mpeg' },
      },
      {
        url: 'https://api-v2.soundcloud.com/media/opus_hls',
        preset: 'opus_0_0',
        format: { protocol: 'hls', mimeType: 'audio/ogg; codecs="opus"' },
      },
      {
        url: 'https://api-v2.soundcloud.com/media/opus_prog',
        preset: 'opus_0_0',
        format: { protocol: 'progressive', mimeType: 'audio/ogg; codecs="opus"' },
      },
    ];
    const best = selectBestTranscoding(transcodings);
    expect(best).not.toBeNull();
    expect(best!.url).toBe('https://api-v2.soundcloud.com/media/opus_prog');

    const searchJson = {
      collection: [
        {
          id: 998877,
          title: 'Midnight Drive',
          permalink_url: 'https://soundcloud.com/synth/midnight-drive',
          duration: 245000,
          artwork_url: 'https://i1.sndcdn.com/artworks-1-large.jpg',
          user: { username: 'SynthArtist' },
        },
      ],
    };
    const tracks = parseSearchTracksJson(searchJson, null);
    expect(tracks).toHaveLength(1);
    expect(tracks[0]!.identifier).toBe('998877');
    expect(tracks[0]!.author).toBe('SynthArtist');
    expect(tracks[0]!.artworkUrl).toBe('https://i1.sndcdn.com/artworks-1-t500x500.jpg');
    expect(tracks[0]!.source).toEqual(TrackSource.SoundCloud);
  });

  it('soundcloud_client_id_discovery_and_resolve_via_mock_server', async () => {
    const mock = await spawnMockHttpServer((req) => {
      const base = `http://${req.headers.host}`;
      if (req.path === '/') {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><script src="/assets/app.js"></script></html>',
        };
      }
      if (req.path === '/assets/app.js') {
        return {
          status: 200,
          headers: { 'content-type': 'application/javascript' },
          body: 'const cfg={client_id:"MockScClientId9876543210ABCDEF"};',
        };
      }
      if (req.path.startsWith('/resolve')) {
        return jsonResp({
          kind: 'track',
          id: 12345,
          title: 'Cloud Opus',
          permalink_url: 'https://soundcloud.com/demo/cloud-opus',
          duration: 180000,
          track_authorization: 'auth_tok',
          user: { username: 'DemoArtist' },
          media: {
            transcodings: [
              {
                url: `${base}/transcoding/opus`,
                preset: 'opus_0_0',
                format: {
                  protocol: 'progressive',
                  mime_type: 'audio/ogg; codecs="opus"',
                },
              },
            ],
          },
        });
      }
      if (req.path.startsWith('/transcoding/opus')) {
        return jsonResp({ url: 'https://cf-media.sndcdn.com/stream.ogg' });
      }
      return { status: 404 };
    });

    try {
      // Ensure an ambient SOUNDCLOUD_CLIENT_ID cannot bypass mock discovery.
      const prev = process.env['SOUNDCLOUD_CLIENT_ID'];
      delete process.env['SOUNDCLOUD_CLIENT_ID'];
      try {
        const sc = SoundCloudSource.new().withBaseUrls(mock.url, mock.url);
        const result = await sc.load('https://soundcloud.com/demo/cloud-opus', null);
        expect(result.kind).toBe('Track');
        const resolved = (result as Extract<LoadResult, { kind: 'Track' }>).track;
        expect(resolved.info.title).toBe('Cloud Opus');
        expect(resolved.streamUrl).toBe('https://cf-media.sndcdn.com/stream.ogg');
        expect(resolved.isOpusPassthrough).toBe(true);
        expect(resolved.containerHint).toBe('ogg');
      } finally {
        if (prev !== undefined) process.env['SOUNDCLOUD_CLIENT_ID'] = prev;
      }
    } finally {
      await mock.close();
    }
  });

  it('soundcloud_resolve_falls_back_when_preferred_transcoding_returns_404', async () => {
    const transcodings: ScTranscoding[] = [
      {
        url: 'PLACEHOLDER/aac160',
        preset: 'aac_160k',
        format: { protocol: 'hls', mimeType: 'audio/mp4; codecs="mp4a.40.2"' },
      },
      {
        url: 'PLACEHOLDER/aac96',
        preset: 'aac_96k',
        format: { protocol: 'hls', mimeType: 'audio/mp4; codecs="mp4a.40.2"' },
      },
      {
        url: 'PLACEHOLDER/abr',
        preset: 'abr_sq',
        format: { protocol: 'hls', mimeType: 'audio/mpegurl' },
      },
    ];
    // Priority order mirrors Rust scoring (MP3/mpegurl > AAC), stable on ties.
    expect(rankTranscodings(transcodings).map((t) => t.preset)).toEqual([
      'abr_sq',
      'aac_160k',
      'aac_96k',
    ]);

    const hits: string[] = [];
    const mock = await spawnMockHttpServer((req) => {
      const base = `http://${req.headers.host}`;
      if (req.path === '/') {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><script src="/assets/app.js"></script></html>',
        };
      }
      if (req.path === '/assets/app.js') {
        return {
          status: 200,
          headers: { 'content-type': 'application/javascript' },
          body: 'const cfg={client_id:"MockScClientId9876543210ABCDEF"};',
        };
      }
      if (req.path.startsWith('/resolve')) {
        return jsonResp({
          kind: 'track',
          id: 293,
          title: 'Flicker Mock',
          permalink_url: 'https://soundcloud.com/forss/flickermood',
          duration: 213886,
          track_authorization: 'auth_tok',
          user: { username: 'Forss' },
          media: {
            transcodings: transcodings.map((t) => ({
              ...t,
              url: t.url.replace('PLACEHOLDER', `${base}/transcoding`),
            })),
          },
        });
      }
      if (req.path.startsWith('/transcoding/')) hits.push(req.path);
      if (req.path.startsWith('/transcoding/abr')) {
        // Real SoundCloud returns 404 {} for audio/mpegurl abr_sq on some tracks.
        return { status: 404, headers: { 'content-type': 'application/json' }, body: '{}' };
      }
      if (req.path.startsWith('/transcoding/aac160')) {
        return jsonResp({ url: 'https://cf-media.sndcdn.com/aac160.m3u8' });
      }
      if (req.path.startsWith('/transcoding/aac96')) {
        return jsonResp({ url: 'https://cf-media.sndcdn.com/aac96.m3u8' });
      }
      return { status: 404 };
    });

    try {
      const prev = process.env['SOUNDCLOUD_CLIENT_ID'];
      delete process.env['SOUNDCLOUD_CLIENT_ID'];
      try {
        const sc = SoundCloudSource.new().withBaseUrls(mock.url, mock.url);
        const result = await sc.load('https://soundcloud.com/forss/flickermood', null);
        expect(result.kind).toBe('Track');
        const resolved = (result as Extract<LoadResult, { kind: 'Track' }>).track;
        expect(resolved.streamUrl).toBe('https://cf-media.sndcdn.com/aac160.m3u8');
        expect(resolved.containerHint).toBe('hls');
        expect(resolved.isOpusPassthrough).toBe(false);
        // Preferred `abr` was attempted first (404), then `aac160` succeeded; `aac96` untouched.
        const transcodingHits = hits.filter((p) => p.startsWith('/transcoding/'));
        expect(transcodingHits.some((p) => p.startsWith('/transcoding/abr'))).toBe(true);
        expect(transcodingHits.some((p) => p.startsWith('/transcoding/aac160'))).toBe(true);
        expect(transcodingHits.some((p) => p.startsWith('/transcoding/aac96'))).toBe(false);
        expect(transcodingHits.length).toBe(2);
      } finally {
        if (prev !== undefined) process.env['SOUNDCLOUD_CLIENT_ID'] = prev;
      }
    } finally {
      await mock.close();
    }
  });

  it('soundcloud_resolve_reports_last_error_when_all_transcodings_fail', async () => {
    const mock = await spawnMockHttpServer((req) => {
      if (req.path === '/') {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><script src="/assets/app.js"></script></html>',
        };
      }
      if (req.path === '/assets/app.js') {
        return {
          status: 200,
          headers: { 'content-type': 'application/javascript' },
          body: 'const cfg={client_id:"MockScClientId9876543210ABCDEF"};',
        };
      }
      if (req.path.startsWith('/resolve')) {
        return jsonResp({
          kind: 'track',
          id: 294,
          title: 'Broken Mock',
          permalink_url: 'https://soundcloud.com/demo/broken',
          duration: 1000,
          user: { username: 'Demo' },
          media: {
            transcodings: [
              {
                url: `http://${req.headers.host}/transcoding/mp3`,
                preset: 'mp3_0_0',
                format: { protocol: 'progressive', mimeType: 'audio/mpeg' },
              },
            ],
          },
        });
      }
      return { status: 404, headers: { 'content-type': 'application/json' }, body: '{}' };
    });
    try {
      const prev = process.env['SOUNDCLOUD_CLIENT_ID'];
      delete process.env['SOUNDCLOUD_CLIENT_ID'];
      try {
        const sc = SoundCloudSource.new().withBaseUrls(mock.url, mock.url);
        await expect(sc.load('https://soundcloud.com/demo/broken', null)).rejects.toMatchObject({
          kind: 'Http',
          message: 'http transport error: SoundCloud transcoding endpoint returned status 404',
        });
      } finally {
        if (prev !== undefined) process.env['SOUNDCLOUD_CLIENT_ID'] = prev;
      }
    } finally {
      await mock.close();
    }
  });
});

// ---------------------------------------------------------------------------
// HLS
// ---------------------------------------------------------------------------

describe('source-engine HLS', () => {
  it('hls_master_and_media_playlist_parsing', () => {
    const masterManifest = `#EXTM3U
#EXT-X-VERSION:4
#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=256000,AVERAGE-BANDWIDTH=240000,CODECS="mp4a.40.2, avc1.4d401f",RESOLUTION=1280x720
../high/stream.m3u8?quality=high
#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"
/root/mid/index.m3u8
`;
    const parsed = HlsPlaylist.parse(masterManifest, 'https://cdn.example.com/hls/v1/master.m3u8');
    expect(parsed.kind).toBe('Master');
    const master = (parsed as { kind: 'Master'; master: HlsMasterPlaylist }).master;
    expect(master.variants).toHaveLength(3);
    expect(master.variants[0]!.uri).toBe('https://cdn.example.com/hls/v1/low/index.m3u8');
    expect(master.variants[2]!.uri).toBe('https://cdn.example.com/root/mid/index.m3u8');
    const best = master.bestVariant();
    expect(best).not.toBeNull();
    expect(best!.bandwidth).toBe(256_000);
    expect(best!.uri).toBe('https://cdn.example.com/hls/high/stream.m3u8?quality=high');

    const mediaManifest = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"
#EXTINF:5.5,First Segment
seg10.m4s
#EXTINF:4.5,
seg11.m4s
#EXT-X-ENDLIST
`;
    const parsedMedia = HlsPlaylist.parse(
      mediaManifest,
      'https://cdn.example.com/hls/high/stream.m3u8',
    );
    expect(parsedMedia.kind).toBe('Media');
    const media = (parsedMedia as { kind: 'Media'; media: HlsMediaPlaylist }).media;
    expect(media.isEndlist).toBe(true);
    expect(media.mediaSequence).toBe(10);
    expect(media.targetDurationSecs).toBe(6.0);
    expect(media.initSegment).not.toBeNull();
    expect(media.initSegment!.uri).toBe('https://cdn.example.com/hls/high/init.mp4');
    expect(media.initSegment!.byteRange).toBe('720@0');
    expect(media.segments).toHaveLength(2);
    expect(media.segments[0]!.sequence).toBe(10);
    expect(media.segments[1]!.sequence).toBe(11);
    expect(media.segments[0]!.uri).toBe('https://cdn.example.com/hls/high/seg10.m4s');
    expect(media.totalDurationMs()).toBe(10_000);
  });

  it('hls_resolve_stream_follows_master_to_media_mock', async () => {
    const mock = await spawnMockHttpServer((req) => {
      if (req.path === '/master.m3u8') {
        return {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=96000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=320000\naudio/high.m3u8\n',
        };
      }
      if (req.path === '/audio/high.m3u8') {
        return {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          body: '#EXTM3U\n#EXTINF:4.0,\nchunk1.aac\n#EXTINF:4.0,\nchunk2.aac\n',
        };
      }
      return { status: 404 };
    });

    try {
      const client = buildHttpClient();
      const resolved = await resolveHlsStreamUnrestricted(client, `${mock.url}/master.m3u8`);
      expect(resolved.playlistUrl).toBe(`${mock.url}/audio/high.m3u8`);
      expect(resolved.playlist.isEndlist).toBe(false);
      expect(resolved.playlist.segments).toHaveLength(2);

      const hls = HlsSource.withClientUnrestricted(client);
      const result = await hls.load(`${mock.url}/master.m3u8`, null);
      expect(result.kind).toBe('Track');
      const track = (result as Extract<LoadResult, { kind: 'Track' }>).track;
      expect(track.info.source).toEqual(TrackSource.Hls);
      expect(track.info.isStream).toBe(true);
      expect(track.info.isSeekable).toBe(false);
      expect(track.containerHint).toBe('hls');
      expect(track.streamUrl).toBe(`${mock.url}/audio/high.m3u8`);
    } finally {
      await mock.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Direct HTTP / local files / restricted policy
// ---------------------------------------------------------------------------

describe('source-engine Direct', () => {
  it('direct_local_file_and_http_head_probe', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'source-engine-test-'));
    let mock: MockServer | null = null;
    try {
      const opusFile = join(tempDir, 'sample track.opus');
      writeFileSync(opusFile, 'OggS_dummy_opus');

      const engine = CompositeSourceEngine.newUnrestricted();
      const localResult = await engine.load(opusFile, null);
      expect(localResult.kind).toBe('Track');
      const localTrack = (localResult as Extract<LoadResult, { kind: 'Track' }>).track;
      expect(localTrack.info.source).toEqual(TrackSource.Local);
      expect(localTrack.info.title).toBe('sample track');
      expect(localTrack.isOpusPassthrough).toBe(true);
      expect(localTrack.containerHint).toBe('ogg');
      expect(localTrack.info.uri.startsWith('file://')).toBe(true);

      // Resolve via file:// URI and via resolveTrack.
      const fromUriResult = await engine.load(localTrack.info.uri, null);
      expect(fromUriResult.kind).toBe('Track');
      const fromUri = (fromUriResult as Extract<LoadResult, { kind: 'Track' }>).track;
      expect(fromUri.info.source).toEqual(TrackSource.Local);
      const reResolved = await engine.resolveTrack(localTrack.info);
      expect(reResolved.containerHint).toBe('ogg');

      // HTTP HEAD & 405 Range fallback tests.
      mock = await spawnMockHttpServer((req) => {
        if (req.path === '/song.webm' && req.method === 'HEAD') {
          return {
            status: 200,
            headers: {
              'Content-Type': 'audio/webm; codecs="opus"',
              'Content-Length': '54321',
              'Accept-Ranges': 'bytes',
            },
          };
        }
        if (req.path === '/radio' && req.method === 'HEAD') {
          return { status: 405 };
        }
        if (req.path === '/radio' && req.method === 'GET') {
          return {
            status: 206,
            headers: {
              'Content-Type': 'audio/mpeg',
              'icy-name': 'Nightwave Plaza',
            },
            body: 'x',
          };
        }
        return { status: 404 };
      });

      const direct = DirectSource.newUnrestricted();
      const webmResult = await direct.load(`${mock.url}/song.webm`, null);
      expect(webmResult.kind).toBe('Track');
      const webmTrack = (webmResult as Extract<LoadResult, { kind: 'Track' }>).track;
      expect(webmTrack.info.source).toEqual(TrackSource.Http);
      expect(webmTrack.isOpusPassthrough).toBe(true);
      expect(webmTrack.containerHint).toBe('webm');
      expect(webmTrack.info.isStream).toBe(false);
      expect(webmTrack.info.isSeekable).toBe(true);

      const radioResult = await direct.load(`${mock.url}/radio`, null);
      expect(radioResult.kind).toBe('Track');
      const radioTrack = (radioResult as Extract<LoadResult, { kind: 'Track' }>).track;
      expect(radioTrack.info.title).toBe('Nightwave Plaza');
      expect(radioTrack.containerHint).toBe('mp3');
      expect(radioTrack.isOpusPassthrough).toBe(false);
      expect(radioTrack.info.isStream).toBe(true);
      expect(radioTrack.info.isSeekable).toBe(false);

      // Also verify resolveTrack works for TrackInfo.
      const info = makeTrackInfo({
        identifier: `${mock.url}/song.webm`,
        title: 'Custom Title',
        author: 'Artist',
        durationMs: 12000,
        isStream: false,
        isSeekable: true,
        uri: `${mock.url}/song.webm`,
        artworkUrl: null,
        source: TrackSource.Http,
        requester: null,
      });
      const resolvedHttp = await engine.resolveTrack(info);
      expect(resolvedHttp.info.title).toBe('Custom Title');
      expect(resolvedHttp.containerHint).toBe('webm');
    } finally {
      if (mock) await mock.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('restricted_sources_reject_local_files_and_private_network_targets', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'source-engine-restricted-test-'));
    try {
      const opusFile = join(tempDir, 'secret.opus');
      writeFileSync(opusFile, 'OggS_dummy_opus');
      const pathStr = opusFile;

      const engine = CompositeSourceEngine.new();
      const forwardSlash = pathStr.replaceAll('\\', '/');
      const fileUri = `file:///${forwardSlash.replace(/^\/+/, '')}`;
      for (const query of [pathStr, fileUri, forwardSlash]) {
        let caught: unknown;
        try {
          await engine.load(query, null);
        } catch (err) {
          caught = err;
        }
        expect(caught, `expected rejection for ${query}`).toBeDefined();
        expect(String((caught as Error).message)).toContain('local file playback is disabled');
      }

      const direct = DirectSource.new();
      for (const url of [
        'http://127.0.0.1:9/audio.mp3',
        'http://localhost:9/audio.mp3',
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.5/audio.mp3',
        'http://192.168.1.20/audio.mp3',
        'http://[::1]:9/audio.mp3',
      ]) {
        let caught: unknown;
        try {
          await direct.load(url, null);
        } catch (err) {
          caught = err;
        }
        expect(caught, `expected rejection for ${url}`).toBeDefined();
        const msg = String((caught as Error).message);
        expect(
          msg.includes('private or reserved') || msg.includes('local hostname'),
          `unexpected error for ${url}: ${msg}`,
        ).toBe(true);
      }

      const client = buildHttpClient();
      await expect(
        resolveHlsStream(client, 'http://127.0.0.1:9/stream.m3u8'),
      ).rejects.toThrow('private or reserved');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Spotify
// ---------------------------------------------------------------------------

describe('source-engine Spotify', () => {
  it('spotify_url_parsing_and_embed_collection_extraction', () => {
    const track = parseSpotifyUrl(
      'https://open.spotify.com/intl-vi/track/4cOdK2wGLETKBW3PvgPWqT?si=abc',
    );
    expect(track).not.toBeNull();
    expect(track!.kind).toBe('track');
    expect(track!.id).toBe('4cOdK2wGLETKBW3PvgPWqT');

    const playlist = parseSpotifyUrl(
      'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
    );
    expect(playlist).not.toBeNull();
    expect(playlist!.kind).toBe('playlist');

    const html =
      '<html><body><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"state":{"data":{"entity":{"title":"Night Dancer","artists":[{"name":"imase"}],"duration":210000,"coverArt":{"sources":[{"url":"https://i.scdn.co/image/abc"}]}}}}}}}</script></body></html>';
    const entity = extractSpotifyEntityJson(html);
    expect(entity).not.toBeNull();
    const info = parseSpotifySingleTrack(entity, track!.canonicalUrl, '99');
    expect(info.title).toBe('Night Dancer');
    expect(info.author).toBe('imase');
    expect(info.durationMs).toBe(210_000);
    expect(info.source).toEqual(TrackSource.Unknown('Spotify'));

    const playlistJson = {
      title: 'Mahiru Vibes',
      trackList: [
        {
          title: 'Song A',
          subtitle: 'Artist A',
          duration: 180000,
          uri: 'spotify:track:111',
        },
        {
          title: 'Song B',
          subtitle: 'Artist B',
          duration: 200000,
          uri: 'spotify:track:222',
        },
      ],
    };
    const pl = parseSpotifyCollection(playlistJson, playlist!.canonicalUrl, null);
    expect(pl.name).toBe('Mahiru Vibes');
    expect(pl.tracks).toHaveLength(2);
    expect(pl.tracks[0]!.uri).toBe('https://open.spotify.com/track/111');

    const engine = CompositeSourceEngine.default();
    expect(
      engine.routeSourceName('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT'),
    ).toBe('spotify');

    // SpotifySource loads canonical metadata via embed pages (smoke check on class wiring).
    expect(SpotifySource.withClient(buildHttpClient(), YouTubeSource.new())).toBeInstanceOf(
      SpotifySource,
    );
  });
});

// ---------------------------------------------------------------------------
// Cipher / POT helpers
// ---------------------------------------------------------------------------

describe('source-engine cipher & POT', () => {
  it('youtube_iframe_player_id_extraction_works', () => {
    const js =
      "var scriptUrl = 'https:\\/\\/www.youtube.com\\/s\\/player\\/ab12cd34\\/www-widgetapi.vflset\\/www-widgetapi.js';";
    expect(extractPlayerIdFromIframe(js)).toBe('ab12cd34');
  });

  it('youtube_sts_js_extraction_and_pot_http_provider_work', async () => {
    expect(extractStsFromPlayerJs('var a={signatureTimestamp:20786,b:1};')).toBe(20786);
    expect(
      appendPotQueryParam(
        'https://rr1.googlevideo.com/videoplayback?itag=251',
        'abc+1/2',
      ),
    ).toBe('https://rr1.googlevideo.com/videoplayback?itag=251&pot=abc%2B1%2F2');

    let hits = 0;
    const mock = await spawnMockHttpServer((req) => {
      if (req.path === '/get_pot') {
        hits += 1;
        const parsed = JSON.parse(req.body) as { content_binding?: string };
        const binding = parsed.content_binding ?? '';
        return jsonResp({ poToken: `pot_for_${binding}` });
      }
      return { status: 404 };
    });

    try {
      const provider = PoTokenProvider.withClient(buildHttpClient()).withWorkerDisabled();
      provider.setStaticToken(null);
      provider.setHttpUrl(`${mock.url}/get_pot`);

      const t1 = await provider.getPoToken('vidXYZ');
      const t2 = await provider.getPoToken('vidXYZ');
      expect(t1).toBe('pot_for_vidXYZ');
      expect(t2).toBe('pot_for_vidXYZ');
      // Second call must hit the in-memory cache.
      expect(hits).toBe(1);
      expect(provider.cacheSnapshot.size).toBe(1);
    } finally {
      await mock.close();
    }
  });
});

// ---------------------------------------------------------------------------
// CompositeSourceEngine LRU caches (search/resolve + singleflight + clear)
// ---------------------------------------------------------------------------

describe('source-engine CompositeSourceEngine caches', () => {
  it('coalesces concurrent loads, keys by requester, and clears explicitly', async () => {
    let headHits = 0;
    const mock = await spawnMockHttpServer(async (req) => {
      if (req.path === '/song.webm' && req.method === 'HEAD') {
        headHits += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          status: 200,
          headers: {
            'content-type': 'audio/webm; codecs="opus"',
            'content-length': '4096',
            'accept-ranges': 'bytes',
          },
        };
      }
      return { status: 404 };
    });
    try {
      const engine = CompositeSourceEngine.newUnrestricted();
      const url = `${mock.url}/song.webm`;
      const [a, b] = await Promise.all([
        engine.load(url, '42'),
        engine.load(url, '42'),
      ]);
      expect(a.kind).toBe('Track');
      expect(b).toBe(a);
      expect(headHits).toBe(1);

      const again = await engine.load(url, '42');
      expect(again).toBe(a);
      expect(headHits).toBe(1);

      // Same URL for a different requester is a distinct cache entry and stamps requester.
      const other = await engine.load(url, '77');
      expect(other).not.toBe(a);
      expect(headHits).toBe(2);
      if (other.kind === 'Track') expect(other.track.info.requester).toBe('77');
      if (a.kind === 'Track') expect(a.track.info.requester).toBe('42');

      // TrackInfo resolution uses the 10m resolve cache (one uncached HEAD probe, then cached).
      const info = (a as Extract<LoadResult, { kind: 'Track' }>).track.info;
      const r1 = await engine.resolveTrack(info);
      expect(headHits).toBe(3);
      const r2 = await engine.resolveTrack(info);
      expect(r2).toBe(r1);
      expect(headHits).toBe(3);

      engine.clearCaches();
      const afterClear = await engine.load(url, '42');
      expect(afterClear).not.toBe(a);
      expect(headHits).toBe(4);
    } finally {
      await mock.close();
    }
  });
});
