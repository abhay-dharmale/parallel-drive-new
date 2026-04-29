import { exec } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';
import redisService from './redisService';

const execAsync = promisify(exec);

/**
 * yt-dlp binary resolution:
 * - On Linux (Render): uses the `yt-dlp` binary (no extension) in the backend root
 * - On Windows (local dev): uses `yt-dlp.exe` in the backend root
 * Both must be placed in the `backend/` directory.
 */
function getYtDlpPath(): string {
  const base = process.cwd();
  // Try platform-specific binary first, then generic name
  const candidates = [
    path.join(base, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'),
    path.join(base, 'yt-dlp.exe'),
    path.join(base, 'yt-dlp'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    'yt-dlp binary not found. Place yt-dlp.exe (Windows) or yt-dlp (Linux) in the backend/ directory.'
  );
}

let YT_DLP: string;
try {
  YT_DLP = getYtDlpPath();
  console.log(`[yt-dlp] Using binary: ${YT_DLP}`);
} catch (e) {
  console.warn('[yt-dlp] Binary not found — music features will fail until binary is placed.');
  YT_DLP = 'yt-dlp'; // fallback — will fail at runtime with a clear error
}

const EXEC_OPTIONS = { maxBuffer: 10 * 1024 * 1024, timeout: 45_000 };

export interface SongResult {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: number;
}

export async function searchSongs(query: string): Promise<SongResult[]> {
  // Truncate and sanitize: strip all shell-special characters to prevent injection
  const safe = query.trim().slice(0, 200).replace(/["\\$`!;&|<>(){}]/g, '');
  if (!safe) return [];

  const cacheKey = `search:${safe.toLowerCase()}`;
  const cached = await redisService.get(cacheKey);
  if (cached) return JSON.parse(cached) as SongResult[];

  const cmd = `"${YT_DLP}" "ytsearch10:${safe}" --dump-json --skip-download --no-playlist --quiet`;
  const { stdout } = await execAsync(cmd, EXEC_OPTIONS);

  if (!stdout.trim()) return [];

  const results: SongResult[] = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const v = JSON.parse(line) as {
          id: string;
          title?: string;
          uploader?: string;
          channel?: string;
          thumbnail?: string;
          duration?: number;
        };
        return [{
          id: v.id,
          title: v.title ?? 'Unknown Title',
          artist: v.uploader ?? v.channel ?? 'Unknown Artist',
          thumbnail: v.thumbnail ?? '',
          duration: v.duration ?? 0,
        }];
      } catch {
        return []; // skip malformed lines
      }
    });

  await redisService.set(cacheKey, JSON.stringify(results), 3600); // 1 hour

  // Prefetch top 3 audio URLs in background (improves tap-to-play latency)
  results.slice(0, 3).forEach((song) => {
    getAudioUrl(song.id).catch(() => {});
  });

  return results;
}

export async function getAudioUrl(videoId: string): Promise<string> {
  const cacheKey = `audio:${videoId}`;
  const cached = await redisService.get(cacheKey);
  if (cached) return cached;

  const cmd = `"${YT_DLP}" "https://www.youtube.com/watch?v=${videoId}" -f "bestaudio[ext=webm]/bestaudio" --get-url --quiet`;
  const { stdout } = await execAsync(cmd, EXEC_OPTIONS);
  const url = stdout.trim();

  if (!url) throw new Error('yt-dlp returned empty URL');

  // YouTube audio URLs expire ~6 hours — cache 5 hours to be safe
  await redisService.set(cacheKey, url, 18_000);
  return url;
}

export async function getVideoInfo(videoId: string): Promise<SongResult> {
  const cacheKey = `info:${videoId}`;
  const cached = await redisService.get(cacheKey);
  if (cached) return JSON.parse(cached) as SongResult;

  const cmd = `"${YT_DLP}" "https://www.youtube.com/watch?v=${videoId}" --dump-json --skip-download --quiet`;
  const { stdout } = await execAsync(cmd, EXEC_OPTIONS);
  const v = JSON.parse(stdout) as {
    id: string;
    title?: string;
    uploader?: string;
    channel?: string;
    thumbnail?: string;
    duration?: number;
  };

  const info: SongResult = {
    id: v.id,
    title: v.title ?? 'Unknown Title',
    artist: v.uploader ?? v.channel ?? 'Unknown Artist',
    thumbnail: v.thumbnail ?? '',
    duration: v.duration ?? 0,
  };

  await redisService.set(cacheKey, JSON.stringify(info), 21_600); // 6 hours
  return info;
}
