// The LAN not usable while on the Wi-Fi, told in the browser (App.tsx), under its play bar; not over what plays (the
// player). Without the LAN there are no players, Sonos rooms nor LAN libraries, and nothing else tells why. It stays
// until that is mended: this phone's own music and the podcasts play all the same. Allow asks for the permission, or
// opens the settings.

import React from 'react';
import {
  Linking,
  NativeModules,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { showActions } from './ActionSheet';
import { Icon } from './icons';
import { ui } from './log';
import { mendLan, useLanTrouble } from './network';
import { usePalette } from './theme';

// (the app comes back from the settings: looked at again, network.ts)
async function enable() {
  if (!(await mendLan())) {
    return;
  }
  showActions(
    Platform.OS === 'ios' ? 'Allow Local Network' : 'Allow Nearby devices',
    [
      {
        text: 'Open settings',
        onPress: () => {
          ui('lan notice', 'settings');
          if (NativeModules.SystemBars?.openPermissions) {
            NativeModules.SystemBars.openPermissions();
          } else {
            Linking.openSettings();
          }
        },
      },
    ],
    Platform.OS === 'ios'
      ? 'In the settings that open, turn on Local Network'
      : 'In the settings that open, tap:\n1. Permissions\n2. Nearby devices\n3. Allow',
  );
}

// A VPN: what to do about it, then its settings
function mendVpn() {
  showActions(
    'A VPN blocks the local network',
    [
      {
        text: 'Open VPN settings',
        onPress: () => {
          ui('lan notice', 'VPN settings');
          mendLan();
        },
      },
    ],
    'Turn the VPN off, or in its own app:\n• allow local network access, or\n• exclude AG CuteMusic',
  );
}

export function LanNotice() {
  const p = usePalette();
  const trouble = useLanTrouble();
  if (!trouble) {
    return null;
  }
  // (in the system's own words, as its settings name it)
  const denied = trouble === 'denied';
  const vpn = trouble === 'vpn';
  const text = vpn
    ? 'A VPN blocks the local network'
    : !denied
    ? 'Local network is disabled'
    : Platform.OS === 'ios'
    ? 'Local Network invisible'
    : 'Nearby devices invisible';
  const button = vpn ? 'Fix' : denied ? 'Allow' : 'Enable';
  return (
    <View style={[styles.notice, { backgroundColor: p.accent }]}>
      <Icon name="lan" size={20} color={INK} />
      <Text style={styles.title} numberOfLines={1}>
        {text}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${text}: ${button}`}
        hitSlop={10}
        onPress={() => {
          ui('lan notice', trouble);
          if (vpn) {
            mendVpn();
          } else {
            enable();
          }
        }}
        style={styles.button}
      >
        <Text style={[styles.enable, { color: p.accent }]}>{button}</Text>
      </Pressable>
    </View>
  );
}

const INK = '#1b1e25'; // on the amber, in both themes
const styles = StyleSheet.create({
  notice: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  title: { flex: 1, marginLeft: 10, color: INK, fontSize: 14 },
  button: {
    marginLeft: 10,
    paddingHorizontal: 14,
    paddingVertical: 5,
    borderRadius: 6,
    backgroundColor: INK,
  },
  enable: { fontSize: 14, fontWeight: '600' },
});
