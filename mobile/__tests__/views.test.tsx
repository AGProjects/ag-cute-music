/**
 * The song view's two places (src/views.ts): what is chosen, shown and carried over from the layouts before.
 *
 * @format
 */

const mockKept: Record<string, unknown> = {};
jest.mock('../src/settings', () => ({
  settings: {
    get: async (key: string, fallback: unknown) =>
      key in mockKept ? mockKept[key] : fallback,
    set: async () => {},
  },
}));
jest.mock('../src/log', () => ({ ui: () => {} }));
jest.mock('../src/icons', () => ({ Icon: () => null }));

import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';

import { ViewsPanel } from '../src/ViewsPanel';
import { choose, readLayout, shownOf } from '../src/views';

beforeEach(() => {
  Object.keys(mockKept).forEach(key => delete mockKept[key]);
});

test('chosen: the one in the other place swapped, never none at all', () => {
  expect(choose(['cover', 'vu'], 1, 'lyrics')).toEqual(['cover', 'lyrics']);
  expect(choose(['cover', 'vu'], 0, 'vu')).toEqual(['vu', 'cover']);
  expect(choose(['cover', 'vu'], 1, 'cover')).toEqual(['vu', 'cover']);
  expect(choose(['cover', 'vu'], 1, null)).toEqual(['cover', null]);
  expect(choose(['cover', null], 0, 'lyrics')).toEqual(['lyrics', null]);
  expect(choose(['cover', null], 1, 'cover')).toBe(null);
  expect(choose(['cover', null], 0, null)).toBe(null);
});

test('no lyrics: the cover in their place, or the VU meter', () => {
  expect(shownOf(['vu', 'lyrics'], true)).toEqual(['vu', 'lyrics']);
  expect(shownOf(['vu', 'lyrics'], false)).toEqual(['vu', 'cover']);
  expect(shownOf(['lyrics', 'cover'], false)).toEqual(['vu', 'cover']);
  expect(shownOf(['lyrics', null], false)).toEqual(['cover']);
  expect(shownOf(['lyrics', 'knob'], false)).toEqual(['cover', 'knob']);
});

test('carried over from the layouts before, once', async () => {
  expect(await readLayout()).toEqual(['cover', 'vu']);
  mockKept['dock/layout'] = 3;
  expect(await readLayout()).toEqual(['vu', null]);
  mockKept['visuals/amp_knob'] = true;
  expect(await readLayout()).toEqual(['vu', 'knob']);
  mockKept['dock/lyrics-layout'] = 2;
  expect(await readLayout()).toEqual(['vu', 'lyrics']);
  mockKept['dock/views'] = ['knob', null];
  expect(await readLayout()).toEqual(['knob', null]);
  mockKept['dock/views'] = ['cover', 'cover']; // (not a layout)
  expect(await readLayout()).toEqual(['vu', 'lyrics']);
});

test('the panel: a choice told at once, what stands in for the lyrics', async () => {
  const onChange = jest.fn();
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = ReactTestRenderer.create(
      <ViewsPanel
        layout={['cover', 'lyrics']}
        onChange={onChange}
        onClose={() => {}}
        hasLyrics={false}
      />,
    );
  });
  const press = (label: string) =>
    act(async () =>
      tree.root
        .findAll(
          n => n.props.accessibilityLabel === label && !!n.props.onPress,
        )[0]
        .props.onPress(),
    );
  await press('Bottom: None');
  expect(onChange).toHaveBeenLastCalledWith(['cover', null]);
  await press('Swap the views');
  expect(onChange).toHaveBeenLastCalledWith(['lyrics', 'cover']);
  expect(JSON.stringify(tree.toJSON())).toMatch(/the VU meter/);
  await act(async () => tree.unmount());
});

test('the dials: chosen on the line of the VU meter, none with a digital one', async () => {
  const onBeside = jest.fn();
  let tree!: ReactTestRenderer.ReactTestRenderer;
  const panel = (layout: any, beside?: boolean) => (
    <ViewsPanel
      layout={layout}
      onChange={() => {}}
      onClose={() => {}}
      hasLyrics={false}
      beside={beside}
      onBeside={onBeside}
    />
  );
  const found = () =>
    tree.root.findAll(
      n =>
        n.props.accessibilityLabel === 'Dials side by side' &&
        !!n.props.onPress,
    );
  await act(async () => {
    tree = ReactTestRenderer.create(panel(['cover', 'vu'], false));
  });
  await act(async () => found()[0].props.onPress());
  expect(onBeside).toHaveBeenCalledWith(true);
  // (no lyrics: the VU meter in their place has them too)
  await act(async () => tree.update(panel(['cover', 'lyrics'], false)));
  expect(found().length).toBeGreaterThan(0);
  await act(async () => tree.update(panel(['cover', 'knob'], false)));
  expect(found()).toHaveLength(0);
  await act(async () => tree.update(panel(['cover', 'vu'])));
  expect(found()).toHaveLength(0);
  await act(async () => tree.unmount());
});
