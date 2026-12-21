/**
 * The label over the playback bar while following a player (src/FollowingLabel.tsx).
 *
 * @format
 */

import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';

let mockFollowed: any = null;
const mockChoose = jest.fn();
jest.mock('../src/follow', () => ({
  useFollowed: () => mockFollowed,
  choosePlayer: () => mockChoose(),
}));

import { FollowingLabel } from '../src/FollowingLabel';

test('the player followed named, a tap to choose another; nothing when not following', async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  let tree: any;
  await act(async () => {
    tree = ReactTestRenderer.create(<FollowingLabel />);
  });
  expect(tree.toJSON()).toBe(null);
  mockFollowed = { player: { name: 'ag-xps' } };
  await act(async () => tree.update(<FollowingLabel style={{}} />));
  expect(tree.toJSON().children[0].children.join('')).toBe('Following ag-xps');
  await act(async () =>
    tree.root.findAll((n: any) => n.props.onPress)[0].props.onPress(),
  );
  expect(mockChoose).toHaveBeenCalledTimes(1);
  await act(async () => tree.unmount());
});
