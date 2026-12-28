import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mediaTools } from '../src/tools-media.js';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const encoders = spawnSync(ffmpeg, ['-encoders'], { encoding: 'utf8' }).stdout ?? '';
const hasFfmpeg = encoders.includes('libx264') && spawnSync(ffprobe, ['-version']).status === 0;
const hasWebm = encoders.includes('libvpx-vp9') && encoders.includes('libopus');
const hasSubtitles = /\bsubtitles\s/.test(spawnSync(ffmpeg, ['-filters'], { encoding: 'utf8' }).stdout ?? '');

describe.skipIf(!hasFfmpeg)('local media tools', () => {
  let dir: string;
  let source: string;
  const trim = mediaTools.trim_clip;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'youtube-media-'));
    source = path.join(dir, 'source.mp4');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=10',
      '-f', 'lavfi', '-i', 'anullsrc', '-t', '2', '-c:v', 'libx264', '-c:a', 'aac', source]);
  });

  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('preserves the input when the output resolves to the same file', async () => {
    const original = fs.readFileSync(source);
    const differentCase = path.join(dir, 'SOURCE.mp4');
    const outputPath = fs.existsSync(differentCase) ? differentCase : path.join(dir, 'linked.mp4');
    if (!fs.existsSync(outputPath)) fs.linkSync(source, outputPath);
    await expect(trim.handler(trim.inputSchema.parse({
      inputPath: source, outputPath, startSeconds: 0, durationSeconds: 0.5, overwrite: true,
    }))).rejects.toThrow(/must not overwrite an input file/);
    expect(fs.readFileSync(source)).toEqual(original);
  });

  it('rejects a trim past the last video frame without leaving an output', async () => {
    const outputPath = path.join(dir, 'past-end.mp4');
    await expect(trim.handler(trim.inputSchema.parse({
      inputPath: source, outputPath, startSeconds: 5, durationSeconds: 1,
    }))).rejects.toThrow(/end of the input video/);
    expect(fs.existsSync(outputPath)).toBe(false);
  });

  it.skipIf(!hasWebm)('uses compatible video and audio codecs for WebM', async () => {
    const probe = mediaTools.probe_media;
    const outputPath = path.join(dir, 'trim.webm');
    await trim.handler(trim.inputSchema.parse({ inputPath: source, outputPath, startSeconds: 0.5, durationSeconds: 1 }));
    const result = await probe.handler(probe.inputSchema.parse({ inputPath: outputPath }));
    expect(result.streams.map(({ codec }) => codec)).toEqual(['vp9', 'opus']);
  });

  it.skipIf(!hasWebm)('normalizes audio and mixes a second audio track into WebM outputs', async () => {
    const probe = mediaTools.probe_media;
    const normalize = mediaTools.normalize_loudness;
    const mux = mediaTools.mux_audio;
    const normalized = path.join(dir, 'normalized.webm');
    const mixed = path.join(dir, 'mixed.webm');
    await normalize.handler(normalize.inputSchema.parse({ inputPath: source, outputPath: normalized }));
    await mux.handler(mux.inputSchema.parse({ videoPath: source, audioPath: source, outputPath: mixed }));
    for (const inputPath of [normalized, mixed]) {
      const result = await probe.handler(probe.inputSchema.parse({ inputPath }));
      expect(result.streams.map(({ codec }) => codec)).toEqual(['vp9', 'opus']);
    }
  });

  it.skipIf(!hasSubtitles)('burns subtitles from a path with apostrophes and filter punctuation', async () => {
    const tool = mediaTools.burn_subtitles;
    const subtitlesPath = path.join(dir, "video's [sub], track;1.srt");
    const outputPath = path.join(dir, 'subtitled.mp4');
    fs.writeFileSync(subtitlesPath, '1\n00:00:00,000 --> 00:00:01,000\nExample subtitle\n');
    await expect(tool.handler(tool.inputSchema.parse({ inputPath: source, subtitlesPath, outputPath }))).resolves.toMatchObject({ success: true });
    expect(fs.statSync(outputPath).size).toBeGreaterThan(0);
  });

  it.skipIf(!hasWebm || !hasSubtitles)('burns subtitles into WebM with compatible codecs', async () => {
    const tool = mediaTools.burn_subtitles;
    const probe = mediaTools.probe_media;
    const subtitlesPath = path.join(dir, 'webm.srt');
    const outputPath = path.join(dir, 'subtitled.webm');
    fs.writeFileSync(subtitlesPath, '1\n00:00:00,000 --> 00:00:01,000\nExample subtitle\n');
    await tool.handler(tool.inputSchema.parse({ inputPath: source, subtitlesPath, outputPath }));
    const result = await probe.handler(probe.inputSchema.parse({ inputPath: outputPath }));
    expect(result.streams.map(({ codec }) => codec)).toEqual(['vp9', 'opus']);
  });
});
