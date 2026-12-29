// Line icons, as the desktop's (cutemusic/icons.py): strokes in the text color.

import React from 'react';
import Svg, { Circle, Line, Path, Polygon, Rect } from 'react-native-svg';

export type IconName =
  | 'play'
  | 'pause'
  | 'next'
  | 'previous'
  | 'shuffle'
  | 'repeat'
  | 'back'
  | 'close'
  | 'search'
  | 'lan'
  | 'settings'
  | 'more'
  | 'kebab'
  | 'queue'
  | 'chevron'
  | 'disc'
  | 'lyrics'
  | 'browse'
  | 'meter'
  | 'views'
  | 'swap'
  | 'stacked'
  | 'beside'
  | 'speaker'
  | 'volume'
  | 'muted'
  | 'saved'
  | 'bars'
  | 'needles'
  | 'leds'
  | 'spectrum'
  | 'artist'
  | 'calendar'
  | 'note'
  | 'edit'
  | 'check'
  | 'bluetooth'
  | 'usb'
  | 'headset'
  | 'laptop'
  | 'wave'
  | 'default';

export function Icon({
  name,
  size = 22,
  color,
}: {
  name: IconName;
  size?: number;
  color: string;
}) {
  const stroke = {
    stroke: color,
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    fill: 'none',
  };
  const solid = {
    fill: color,
    stroke: color,
    strokeWidth: 1.2,
    strokeLinejoin: 'round' as const,
  };
  const shapes: Record<IconName, React.ReactNode> = {
    play: <Polygon points="7,4.5 19.5,12 7,19.5" {...solid} />,
    check: <Path d="M5 12.5l4.5 4.5L19 7.5" {...stroke} strokeWidth={2.4} />,
    // the outputs' kinds, as the desktop's amplifier draws them (cutemusic/icons.py): the device sheet
    bluetooth: <Path d="M7.5 8L16.5 16L12 20V4L16.5 8L7.5 16" {...stroke} />,
    usb: (
      <>
        <Path d="M12 20V6.5M9.5 7.5L12 3.5L14.5 7.5Z" {...stroke} />
        <Path d="M12 15.5L7.5 12.5V10.8M12 13L16.5 10.5V9.2" {...stroke} />
        <Circle cx="7.5" cy="9.6" r="1.4" {...stroke} />
        <Rect x="15.3" y="6.8" width="2.4" height="2.4" {...stroke} />
        <Circle cx="12" cy="20" r="1.5" {...stroke} />
      </>
    ),
    headset: (
      <>
        <Path d="M5 11.5a7 7 0 0 1 14 0" {...stroke} />
        <Rect x="4.5" y="11.5" width="3.5" height="6" rx="1.2" {...stroke} />
        <Rect x="16" y="11.5" width="3.5" height="6" rx="1.2" {...stroke} />
        <Path d="M17.5 17.5C17.5 20 15 20.5 12.5 20.5" {...stroke} />
      </>
    ),
    laptop: (
      <>
        <Rect x="6" y="6" width="12" height="9" rx="1" {...stroke} />
        <Path d="M3.5 18H20.5L19 15.5H5Z" {...stroke} />
      </>
    ),
    wave: (
      <Path
        d="M4 12L6.5 7L9 17L11.5 5L14 19L16.5 8L19 15L20.5 12"
        {...stroke}
      />
    ),
    default: (
      <>
        <Path d="M15.5 5.9A7 7 0 1 0 19 11" {...stroke} />
        <Path d="M19.6 7.4L18.9 11.6L15.2 9.6" {...stroke} />
        <Circle cx="12" cy="12" r="1.4" {...stroke} />
      </>
    ),
    edit: <Path d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4" {...stroke} />,
    pause: (
      <>
        <Rect x="6" y="4.5" width="4" height="15" rx="1" {...solid} />
        <Rect x="14" y="4.5" width="4" height="15" rx="1" {...solid} />
      </>
    ),
    next: (
      <>
        <Polygon points="4,5 14,12 4,19" {...solid} />
        <Line x1="18" y1="5" x2="18" y2="19" {...stroke} strokeWidth={2.4} />
      </>
    ),
    previous: (
      <>
        <Polygon points="20,5 10,12 20,19" {...solid} />
        <Line x1="6" y1="5" x2="6" y2="19" {...stroke} strokeWidth={2.4} />
      </>
    ),
    shuffle: (
      <Path
        d="M3 7h4c5 0 5 10 10 10h4M17 14l3 3-3 3M3 17h4c1.6 0 2.6-1 3.4-2.3M13.6 9.3C14.4 8 15.4 7 17 7h4M17 4l3 3-3 3"
        {...stroke}
      />
    ),
    repeat: (
      <Path
        d="M4 11V9a3 3 0 0 1 3-3h12M16 3l3 3-3 3M20 13v2a3 3 0 0 1-3 3H5M8 21l-3-3 3-3"
        {...stroke}
      />
    ),
    back: <Path d="M15 4l-8 8 8 8" {...stroke} strokeWidth={2.2} />,
    chevron: <Path d="M9 5l7 7-7 7" {...stroke} />,
    close: <Path d="M6 6l12 12M18 6L6 18" {...stroke} />,
    search: (
      <>
        <Circle cx="10.5" cy="10.5" r="6" {...stroke} />
        <Line x1="15" y1="15" x2="20" y2="20" {...stroke} />
      </>
    ),
    lan: (
      <>
        <Rect x="3" y="4" width="18" height="11" rx="1.5" {...stroke} />
        <Path d="M12 15v4M7 20h10" {...stroke} />
      </>
    ),
    settings: (
      <>
        <Circle cx="12" cy="12" r="3" {...stroke} />
        <Path
          d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"
          {...stroke}
        />
      </>
    ),
    more: (
      <>
        <Circle cx="5" cy="12" r="1.6" fill={color} />
        <Circle cx="12" cy="12" r="1.6" fill={color} />
        <Circle cx="19" cy="12" r="1.6" fill={color} />
      </>
    ),
    kebab: (
      <>
        <Circle cx="12" cy="5" r="1.8" fill={color} />
        <Circle cx="12" cy="12" r="1.8" fill={color} />
        <Circle cx="12" cy="19" r="1.8" fill={color} />
      </>
    ),
    queue: <Path d="M4 6h16M4 12h10M4 18h10M17 14v6l4-3z" {...stroke} />,
    disc: (
      <>
        <Circle cx="12" cy="12" r="9" {...stroke} />
        <Circle cx="12" cy="12" r="2.5" {...stroke} />
      </>
    ),
    lyrics: <Path d="M5 6h14M5 10h14M5 14h9M5 18h6" {...stroke} />,
    browse: (
      <Path
        d="M4 5h6M4 10h6M4 15h6M4 20h6M14 5v15M14 5l6 2.5v4L14 9"
        {...stroke}
      />
    ),
    saved: <Path d="M12 4v11M7 10l5 5 5-5M5 20h14" {...stroke} />,
    // the volume and its mute (the speaker's cone, as the desktop's: cutemusic/icons.py speaker, muted)
    volume: (
      <>
        <Path d="M4.5 9.5H8l4.5-4v13L8 14.5H4.5z" {...stroke} />
        <Path
          d="M15.5 9.5a3.5 3.5 0 0 1 0 5M17.8 7a7 7 0 0 1 0 10"
          {...stroke}
        />
      </>
    ),
    muted: (
      <>
        <Path d="M4.5 9.5H8l4.5-4v13L8 14.5H4.5z" {...stroke} />
        <Path d="M16 9.5l5 5M21 9.5l-5 5" {...stroke} />
      </>
    ),
    speaker: (
      <>
        <Rect x="5" y="3" width="14" height="18" rx="2" {...stroke} />
        <Circle cx="12" cy="14" r="3.2" {...stroke} />
        <Circle cx="12" cy="7.5" r="1.1" fill={color} />
      </>
    ),
    views: (
      <>
        <Rect x="4" y="3" width="16" height="18" rx="2" {...stroke} />
        <Path d="M4 12h16" {...stroke} />
      </>
    ),
    stacked: (
      <>
        <Rect x="4" y="3" width="16" height="8" rx="1.5" {...stroke} />
        <Rect x="4" y="13" width="16" height="8" rx="1.5" {...stroke} />
      </>
    ),
    beside: (
      <>
        <Rect x="1.5" y="7" width="9.5" height="10" rx="1.5" {...stroke} />
        <Rect x="13" y="7" width="9.5" height="10" rx="1.5" {...stroke} />
      </>
    ),
    swap: <Path d="M8 20V4M4 8l4-4 4 4M16 4v16M12 16l4 4 4-4" {...stroke} />,
    meter: (
      <>
        <Rect x="3" y="5" width="18" height="14" rx="2" {...stroke} />
        <Path d="M7 15a5 5 0 0 1 10 0M12 15l3-4" {...stroke} />
      </>
    ),
    bars: <Path d="M3 8h14M3 15h9" {...stroke} strokeWidth={3} />,
    needles: <Path d="M3 17a9 9 0 0 1 18 0M12 17l4-7" {...stroke} />,
    leds: (
      <Path
        d="M7 4v2M7 9v2M7 14v2M7 19v1M17 9v2M17 14v2M17 19v1"
        {...stroke}
        strokeWidth={2.6}
      />
    ),
    spectrum: (
      <Path
        d="M4 20v-6M8 20V8M12 20v-9M16 20V5M20 20v-7"
        {...stroke}
        strokeWidth={2.4}
      />
    ),
    artist: (
      <>
        <Circle cx="12" cy="8" r="4" {...stroke} />
        <Path d="M4 20.5c.8-4 4-6.5 8-6.5s7.2 2.5 8 6.5" {...stroke} />
      </>
    ),
    calendar: (
      <>
        <Rect x="3.5" y="5" width="17" height="15.5" rx="2" {...stroke} />
        <Path d="M3.5 10h17M8 3v4M16 3v4" {...stroke} />
      </>
    ),
    note: (
      <>
        <Path d="M9 18V5.5l11-2.5v12.5" {...stroke} />
        <Circle cx="6.5" cy="18" r="2.5" {...stroke} />
        <Circle cx="17.5" cy="15.5" r="2.5" {...stroke} />
      </>
    ),
  };
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      {shapes[name]}
    </Svg>
  );
}
