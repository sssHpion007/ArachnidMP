import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchAzuraCastNowPlaying,
  getAzuraCastNowPlayingUrl,
  parseRadioStreamTitle,
} from '../src/services/radioStreamMetadata.ts';

test('parses artist and title from common ICY StreamTitle values', () => {
  assert.deepEqual(parseRadioStreamTitle('Artist Name - Song Name'), {
    artist: 'Artist Name',
    title: 'Song Name',
  });
  assert.deepEqual(parseRadioStreamTitle('Artist Name — Song Name'), {
    artist: 'Artist Name',
    title: 'Song Name',
  });
  assert.deepEqual(parseRadioStreamTitle('Song Name'), {
    artist: '',
    title: 'Song Name',
  });
  assert.deepEqual(parseRadioStreamTitle('  '), { artist: '', title: '' });
});

test('derives the public AzuraCast now-playing endpoint from a station listen URL', () => {
  assert.equal(
    getAzuraCastNowPlayingUrl('https://ac.anonops.com/listen/anonmetal/radio.mp3'),
    'https://ac.anonops.com/api/nowplaying/anonmetal',
  );
  assert.equal(getAzuraCastNowPlayingUrl('https://stream.example.com/live.mp3'), null);
});

test('reads current title and the station-provided artwork from AzuraCast', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      now_playing: {
        song: {
          title: 'Sinner',
          artist: 'Judas Priest',
          album: 'The Top 500 Heavy Metal Songs of All Time',
          art: 'https://ac.anonops.com/api/station/anonmetal/art/36eba0ab2b1f2eb89b6dcc77-1757069106.jpg',
          text: 'Judas Priest - The Top 500 Heavy Metal Songs of All Time - Sinner',
        },
      },
    }),
  });
  try {
    assert.deepEqual(
      await fetchAzuraCastNowPlaying('https://ac.anonops.com/listen/anonmetal/radio.mp3'),
      {
        title: 'Sinner',
        artist: 'Judas Priest',
        album: 'The Top 500 Heavy Metal Songs of All Time',
        artworkUrl: 'https://ac.anonops.com/api/station/anonmetal/art/36eba0ab2b1f2eb89b6dcc77-1757069106.jpg',
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
