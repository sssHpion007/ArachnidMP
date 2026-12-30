import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupRadioStreamArtwork, parseRadioStreamTitle } from '../src/services/radioStreamMetadata.ts';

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

test('finds matching internet album artwork by artist and title', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      results: [
        { trackName: 'Different Song', artistName: 'Example Artist', artworkUrl100: 'https://art.example/100x100bb.jpg' },
        { trackName: 'Example Song', artistName: 'Example Artist', artworkUrl100: 'https://art.example/song/100x100bb.jpg' },
      ],
    }),
  });
  try {
    assert.equal(
      await lookupRadioStreamArtwork('Example Artist', 'Example Song'),
      'https://art.example/song/600x600bb.jpg',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
