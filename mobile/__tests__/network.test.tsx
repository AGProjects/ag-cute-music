/**
 * The LAN as the phone knows it (src/network.ts) and the Bonjour searches (src/bonjour.ts): Android 17's permission,
 * a VPN over the Wi-Fi, a search refused started again, and what the log tells.
 *
 * @format
 */

const mockNet: any = { listener: null, state: null, wifi: {} };
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    addEventListener: (listener: any) => {
      mockNet.listener = listener;
      return () => {};
    },
    fetch: async (type?: string) =>
      type === 'wifi' ? { details: mockNet.wifi } : mockNet.state,
  },
}));

const wifi = {
  type: 'wifi',
  isConnected: true,
  details: {
    ipAddress: '192.168.1.57',
    subnet: '255.255.255.0',
    frequency: 5180,
  },
};
const flush = async () => {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
  }
};
let lines: string[] = [];

function load(version: number, granted: { now: boolean; answer: string }) {
  jest.resetModules();
  lines = [];
  const RN = require('react-native');
  RN.Platform.OS = 'android';
  Object.defineProperty(RN.Platform, 'Version', {
    configurable: true,
    get: () => version,
  });
  const ask = jest.fn(async () => {
    jest.setSystemTime(Date.now() + 2000); // (the user's time to answer)
    granted.now = granted.answer === 'granted';
    return granted.answer;
  });
  jest
    .spyOn(RN.PermissionsAndroid, 'check')
    .mockImplementation(async () => granted.now);
  jest.spyOn(RN.PermissionsAndroid, 'request').mockImplementation(ask);
  let active: any;
  jest
    .spyOn(RN.AppState, 'addEventListener')
    .mockImplementation((_: any, listener: any) => {
      active = listener;
      return { remove: () => {} };
    });
  const settings = jest
    .spyOn(RN.Linking, 'openSettings')
    .mockImplementation(async () => {});
  const network = require('../src/network') as typeof import('../src/network');
  return { network, ask, settings, back: () => active('active') };
}

beforeEach(() => {
  jest.useFakeTimers();
  mockNet.wifi = {};
  mockNet.state = wifi;
  const keep = (line: any) => {
    lines.push(String(line));
  };
  jest.spyOn(console, 'log').mockImplementation(keep);
  jest.spyOn(console, 'warn').mockImplementation(keep);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('Android 16: on the Wi-Fi, nothing asked', async () => {
  const { network, ask } = load(36, { now: false, answer: 'denied' });
  mockNet.listener(wifi);
  await flush();
  expect(network.lanNow()).toBe(true);
  expect(ask).not.toHaveBeenCalled();
  expect(lines).toEqual(['[lan] wifi 192.168.1.57/24 5180 MHz: on the LAN']);
});

test('Android 17: asked, granted', async () => {
  const { network, ask } = load(37, { now: false, answer: 'granted' });
  mockNet.listener(wifi);
  mockNet.listener(wifi);
  await flush();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(network.lanNow()).toBe(true);
});

test('Android 17: refused, told why; allowed later in the settings', async () => {
  const granted = { now: false, answer: 'denied' };
  const { network, ask, back } = load(37, granted);
  mockNet.listener(wifi);
  await flush();
  expect(network.lanNow()).toBe(false);
  expect(network.offLan()).toMatch(/Nearby devices/);
  back();
  await flush();
  expect(ask).toHaveBeenCalledTimes(1);
  granted.now = true;
  back();
  await flush();
  expect(network.lanNow()).toBe(true);
  expect(network.offLan()).toBe(null);
});

test('a VPN over the Wi-Fi is on the LAN, mobile data preferred to it is not', async () => {
  const { network } = load(36, { now: false, answer: 'denied' });
  mockNet.wifi = { ipAddress: '192.168.1.57' };
  mockNet.listener({ type: 'vpn', isConnected: true, details: {} });
  await flush();
  expect(network.lanNow()).toBe(true);
  expect(network.lanAddress()).toBe('192.168.1.57');
  mockNet.listener({ type: 'cellular', isConnected: true, details: {} });
  await flush();
  expect(network.lanNow()).toBe(false);
  expect(network.offLan()).toMatch(/not the Wi-Fi \(192\.168\.1\.57\)/);
});

test('a search: nothing found told, a refused one started again', async () => {
  load(36, { now: false, answer: 'denied' });
  mockNet.listener(wifi);
  await flush();
  const { search } =
    require('../src/bonjour') as typeof import('../src/bonjour');
  const { EventEmitter } = require('events');
  const zeroconf: any = new EventEmitter();
  zeroconf.scan = jest.fn();
  zeroconf.stop = jest.fn();
  zeroconf.removeDeviceListeners = jest.fn();
  const stop = search(
    zeroconf,
    'follow',
    'agcuteplayer',
    'players',
    () => 'abc',
  );
  zeroconf.emit('error', new Error('Starting service discovery failed'));
  jest.advanceTimersByTime(10000);
  expect(zeroconf.scan).toHaveBeenCalledTimes(2);
  zeroconf.emit('start');
  zeroconf.emit('found', 'razr (abc)');
  jest.advanceTimersByTime(10000);
  expect(lines[lines.length - 1]).toBe(
    '[follow] no players found on the LAN: _agcuteplayer._tcp searched for 10 s on wifi 192.168.1.57/24 5180 MHz (this phone sees its own announcement)',
  );
  stop();
  jest.advanceTimersByTime(60000);
  expect(zeroconf.scan).toHaveBeenCalledTimes(2);
  expect(zeroconf.stop).toHaveBeenCalled();
});

test('the notice: shown while refused, Allow tells where, then opens the settings, gone once allowed', async () => {
  const granted = { now: false, answer: 'never_ask_again' };
  const { settings, back } = load(37, granted);
  jest.doMock('../src/icons', () => ({ Icon: () => null }));
  const mockSheet = jest.fn();
  jest.doMock('../src/ActionSheet', () => ({ showActions: mockSheet }));
  const React = require('react');
  const Renderer = require('react-test-renderer');
  const { LanNotice } =
    require('../src/LanNotice') as typeof import('../src/LanNotice');
  let tree: any;
  await Renderer.act(async () => {
    tree = Renderer.create(React.createElement(LanNotice));
  });
  expect(tree.toJSON()).toBe(null);
  await Renderer.act(async () => {
    mockNet.listener(wifi);
    await flush();
  });
  expect(JSON.stringify(tree.toJSON())).toMatch(/Nearby devices invisible/);
  await Renderer.act(async () => {
    tree.root.findAll((n: any) => n.props.onPress)[0].props.onPress();
    await flush();
  });
  expect(settings).not.toHaveBeenCalled();
  const [, actions, message] = mockSheet.mock.calls[0];
  expect(message).toMatch(/Permissions[^]*Nearby devices[^]*Allow/);
  actions[0].onPress();
  expect(settings).toHaveBeenCalledTimes(1);
  granted.now = true;
  await Renderer.act(async () => {
    back();
    await flush();
  });
  expect(tree.toJSON()).toBe(null);
  await Renderer.act(async () => {
    mockNet.listener({ type: 'cellular', isConnected: true, details: {} });
    await flush();
  });
  expect(tree.toJSON()).toBe(null); // (away from any Wi-Fi: nothing wrong)
  await Renderer.act(async () => tree.unmount());
});

test('the Wi-Fi down: no notice; there but not used: one, once it lasts', async () => {
  const { network } = load(36, { now: false, answer: 'denied' });
  jest.doMock('../src/icons', () => ({ Icon: () => null }));
  jest.doMock('../src/ActionSheet', () => ({ showActions: () => {} }));
  const React = require('react');
  const Renderer = require('react-test-renderer');
  const { LanNotice } =
    require('../src/LanNotice') as typeof import('../src/LanNotice');
  let tree: any;
  await Renderer.act(async () => {
    tree = Renderer.create(React.createElement(LanNotice));
  });
  const goes = (state: any, wifiNow: any, later = 0) =>
    Renderer.act(async () => {
      mockNet.state = state;
      mockNet.wifi = wifiNow;
      mockNet.listener(state);
      await flush();
      jest.advanceTimersByTime(later);
      await flush();
    });
  const mobile = { type: 'cellular', isConnected: true, details: {} };
  const address = { ipAddress: '192.168.1.57' };
  await goes(wifi, address);
  // (refused, as iOS tells it: shown on the Wi-Fi, not off it)
  await Renderer.act(async () => network.lanRefused(true));
  expect(tree.toJSON()).not.toBe(null);
  await goes(mobile, {});
  expect(tree.toJSON()).toBe(null);
  await goes({ type: 'none', isConnected: false, details: null }, {}, 20000);
  expect(tree.toJSON()).toBe(null);
  await goes(wifi, address);
  await Renderer.act(async () => network.lanRefused(false));
  // gone, its address still there for a moment
  await goes(mobile, address);
  expect(tree.toJSON()).toBe(null);
  await Renderer.act(async () => {
    mockNet.wifi = {};
    jest.advanceTimersByTime(5000);
    await flush();
  });
  expect(tree.toJSON()).toBe(null);
  // there, and mobile data used all along
  await goes(mobile, address, 5000);
  expect(tree.toJSON()).not.toBe(null);
  await goes({ type: 'none', isConnected: false, details: null }, {});
  expect(tree.toJSON()).toBe(null);
  await Renderer.act(async () => tree.unmount());
});

test('a VPN taking the LAN too: off it, told once it lasts, back when it is down', async () => {
  const { network } = load(36, { now: false, answer: 'denied' });
  const { DeviceEventEmitter, Linking, NativeModules } =
    require('react-native') as typeof import('react-native');
  const route = { vpn: true, from: '192.168.1.57' };
  NativeModules.LanRoute = { to: jest.fn(async () => ({ ...route })) };
  const intent = jest
    .spyOn(Linking, 'sendIntent')
    .mockImplementation(async () => {});
  jest.doMock('../src/icons', () => ({ Icon: () => null }));
  const mockSheet = jest.fn();
  jest.doMock('../src/ActionSheet', () => ({ showActions: mockSheet }));
  const React = require('react');
  const Renderer = require('react-test-renderer');
  const { LanNotice } =
    require('../src/LanNotice') as typeof import('../src/LanNotice');
  let tree: any;
  const changed = (later = 0) =>
    Renderer.act(async () => {
      DeviceEventEmitter.emit('LanRouteChanged');
      await flush();
      jest.advanceTimersByTime(later);
      await flush();
    });
  await Renderer.act(async () => {
    tree = Renderer.create(React.createElement(LanNotice));
  });
  // one that lets the LAN by
  await changed(6000);
  expect(network.lanNow()).toBe(true);
  expect(tree.toJSON()).toBe(null);
  expect(NativeModules.LanRoute.to).toHaveBeenCalledWith('192.168.1.58');
  // one that does not
  route.from = '10.228.19.3';
  await changed();
  expect(network.lanNow()).toBe(false);
  expect(lines[lines.length - 1]).toMatch(/off the LAN: A VPN/);
  expect(tree.toJSON()).toBe(null);
  await changed(5000);
  expect(JSON.stringify(tree.toJSON())).toMatch(/A VPN blocks/);
  await Renderer.act(async () => {
    tree.root.findAll((n: any) => n.props.onPress)[0].props.onPress();
  });
  mockSheet.mock.calls[0][1][0].onPress();
  expect(intent).toHaveBeenCalledWith('android.settings.VPN_SETTINGS');
  // down
  route.vpn = false;
  route.from = '192.168.1.57';
  await changed();
  expect(network.lanNow()).toBe(true);
  expect(tree.toJSON()).toBe(null);
  await Renderer.act(async () => tree.unmount());
  delete NativeModules.LanRoute;
});
