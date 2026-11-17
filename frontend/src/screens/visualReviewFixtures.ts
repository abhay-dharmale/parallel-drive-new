/**
 * visualReviewFixtures.ts
 *
 * Deterministic preview fixtures for the 30-screen Visual Review suite.
 * Isolates preview rendering from live GPS permissions, Supabase Realtime networks,
 * audio streams, and external geocoding APIs.
 */

import { Song } from '../context/AppContext';
import { GeocodingResult } from '../services/geocodingService';
import { RouteResult } from '../services/routingService';

export const FIXTURE_USER_ABHAY = {
  id: 'user-abhay',
  displayName: 'Abhay',
};

export const FIXTURE_PARTNER_RIYA = {
  id: 'user-riya',
  displayName: 'Riya',
  isConnected: true,
};

export const FIXTURE_LONAVALA_RESULTS: GeocodingResult[] = [
  {
    name: 'Lonavala',
    displayName: 'Maharashtra',
    lat: 18.7557,
    lng: 73.4091,
  },
  {
    name: 'Lonavala Station',
    displayName: 'Railway station',
    lat: 18.7533,
    lng: 73.4082,
  },
  {
    name: 'Tiger Point',
    displayName: 'Viewpoint',
    lat: 18.7844,
    lng: 73.3761,
  },
];

export const FIXTURE_LONAVALA_SELECTED: GeocodingResult = FIXTURE_LONAVALA_RESULTS[0];

export const FIXTURE_AUDIUS_SONGS: Song[] = [
  {
    id: 'aud-1',
    title: 'Midnight Highway',
    artist: 'Parallel Sound',
    thumbnail: '',
    source: 'audius',
    duration: 218,
    audioUrl: 'https://example.com/audio1.mp3',
  },
  {
    id: 'aud-2',
    title: 'Neon Horizon',
    artist: 'Echo Collective',
    thumbnail: '',
    source: 'audius',
    duration: 194,
    audioUrl: 'https://example.com/audio2.mp3',
  },
  {
    id: 'aud-3',
    title: 'Night Drive Odyssey',
    artist: 'Aura',
    thumbnail: '',
    source: 'audius',
    duration: 242,
    audioUrl: 'https://example.com/audio3.mp3',
  },
];

export const FIXTURE_SPOTIFY_SONGS: Song[] = [
  {
    id: 'sp-1',
    title: 'Starboy',
    artist: 'The Weeknd, Daft Punk',
    thumbnail: '',
    source: 'spotify',
    duration: 230,
    uri: 'spotify:track:7MXVkk9YM5FZwfKLEOVRZ7',
  },
  {
    id: 'sp-2',
    title: 'Blinding Lights',
    artist: 'The Weeknd',
    thumbnail: '',
    source: 'spotify',
    duration: 200,
    uri: 'spotify:track:0VjIjW4GlUZAMYd2vXMi3b',
  },
  {
    id: 'sp-3',
    title: 'Midnight City',
    artist: 'M83',
    thumbnail: '',
    source: 'spotify',
    duration: 243,
    uri: 'spotify:track:6GyFP1nfCDB8Jyik5z8Fun',
  },
];

export const FIXTURE_YOUTUBE_SONGS: Song[] = [
  {
    id: 'yt-1',
    title: 'RAM SIYA RAM | Adipurush',
    artist: 'Camshaft',
    thumbnail: '',
    source: 'youtube',
    duration: 212,
    youtubeVideoId: 'video1',
  },
  {
    id: 'yt-2',
    title: 'Ram Siya Ram (Lyrical) Adipurush | Prabhas',
    artist: 'T-Series',
    thumbnail: '',
    source: 'youtube',
    duration: 238,
    youtubeVideoId: 'video2',
  },
  {
    id: 'yt-3',
    title: 'Ramayana: Jai Jai Ram (Song) | Namit M, Nit...',
    artist: 'T-Series',
    thumbnail: '',
    source: 'youtube',
    duration: 129,
    youtubeVideoId: 'video3',
  },
];

export const FIXTURE_ACTIVE_SONG_GOLDEN_HOUR: Song = {
  id: 'yt-golden-hour',
  title: 'Golden Hour',
  artist: 'Riya',
  thumbnail: '',
  source: 'youtube',
  duration: 209,
  youtubeVideoId: 'preview-golden-hour',
};

export const FIXTURE_NAV_ROUTE: RouteResult = {
  distanceMeters: 38400,
  durationSeconds: 2520, // 42 min
  fetchedAt: Date.now(),
  geometry: {
    type: 'LineString',
    coordinates: [
      [73.8567, 18.5204],
      [73.7, 18.6],
      [73.55, 18.7],
      [73.4091, 18.7557],
    ],
  },
  steps: [
    {
      maneuver: {
        type: 'turn-right',
        modifier: 'right',
        instruction: 'In 400 m, turn right onto Mumbai - Pune Expressway',
        icon: '↱',
        location: [73.8567, 18.5204],
      },
      distanceMeters: 400,
      durationSeconds: 45,
      name: 'Mumbai - Pune Expressway',
    },
    {
      maneuver: {
        type: 'go-straight',
        instruction: 'Continue straight for 34 km toward Lonavala',
        icon: '↑',
        location: [73.7, 18.6],
      },
      distanceMeters: 34000,
      durationSeconds: 2100,
      name: 'Expressway',
    },
  ],
};
