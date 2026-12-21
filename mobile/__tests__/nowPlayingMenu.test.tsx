/**
 * The sheet of what plays (src/NowPlayingMenu.tsx): a song's four tiles; a podcast's three.
 *
 * @format
 */

import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
jest.mock('../src/Cover', () => ({ Cover: () => null }));
jest.mock('../src/icons', () => ({ Icon: () => null }));
jest.mock('../src/player', () => ({ libraryOf: () => undefined }));
jest.mock('../src/protocol', () => ({
  albumArtist: (t: any) => t.albumartist || t.artist,
  displayTitle: (t: any) => t.title,
}));

import { NowPlayingMenu } from '../src/NowPlayingMenu';

const tiles = async (source: any, browsable: boolean) => {
  const chosen = jest.fn();
  let tree: any;
  await act(async () => {
    tree = ReactTestRenderer.create(
      <NowPlayingMenu
        track={{ rel: 'x', source } as any}
        visible
        browsable={browsable}
        onChoose={chosen}
        onClose={() => {}}
      />,
    );
  });
  const seen = new Map<string, any>();
  tree.root
    .findAll(
      (n: any) =>
        n.props.onPress && /^Show /.test(n.props.accessibilityLabel || ''),
    )
    .forEach((n: any) => seen.set(n.props.accessibilityLabel, n));
  return { seen, chosen, close: () => act(async () => tree.unmount()) };
};

test('a podcast: its show once, its date with the year, its episode; from any library', async () => {
  const source = {
    title: 'Crimea Bridge',
    artist: 'The Duran',
    album: 'The Duran',
    year: 0,
    podcast: 'https://feed',
    published: new Date(2026, 11, 21, 12).getTime(),
  };
  const { seen, chosen, close } = await tiles(source, false);
  const labels = [...seen.keys()];
  expect(labels).toHaveLength(3);
  expect(labels[0]).toBe('Show podcast The Duran');
  expect(labels[1]).toMatch(/^Show date .*2026/);
  expect(labels[2]).toBe('Show episode Crimea Bridge');
  const episode = seen.get(labels[2]);
  expect(episode.props.disabled).toBeFalsy();
  episode.props.onPress?.();
  expect(chosen).toHaveBeenCalledWith('song', source);
  await close();
});

test('a song: as it was', async () => {
  const { seen, close } = await tiles(
    { title: 'So What', artist: 'Miles', album: 'Kind of Blue', year: 1959 },
    true,
  );
  expect([...seen.keys()]).toEqual([
    'Show artist Miles',
    'Show album Kind of Blue',
    'Show year 1959',
    'Show song So What',
  ]);
  await close();
});
