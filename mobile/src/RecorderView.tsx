// The Recorder (the menu's Recorder…, a view of its own as Settings), in four profiles — what it is for:
//   Voice     a plain recorder: Android's voice processing on, the level bars and the time, no numbers; AAC
//   Loudest   finding the peak: MAX big (and when), the last 5 s and LEQ under it, the last 30 seconds as a train
//   Quietest  finding the lowest: timed 30 s takes, the background (L90) big, the spectrum (a fan's whine), the takes
//             ranked quietest first with their difference; a warning when the level is as low as this microphone
//             has ever read (its own noise)
//   Nature    field recording: stereo where the input has it, lossless, the spectrum, peak and clipping, markers
//             while recording, an optional low cut, the room left for recording
// Every recording starts PREROLL seconds before Record was pressed: what was heard just before (the native side
// keeps them), its levels too (where Record was pressed remembered: played from there); a Quietest take never has
// them (measured from the press: the 30 s before are walking to the spot).
// From the top: the microphone and the profile, the meters, the reading, Record / Stop (Mark). Stopped: saved at once
// into the phone's library (recorder.ts), under a name of its own in the album of the day, nothing asked; a photo
// offered (its cover there). While recording, what is measured is kept every KEEP seconds, its audio too: after a
// crash it is saved at the next start. Under it the profile's recordings, each with its buttons: Rename (its album too),
// Share (its audio file, to another app), Transcribe (transcribe.ts; Transcript once done), Delete; a
// tap compares with one (Loudest, Quietest) or plays it (Voice, Nature); a long press: play from its MAX or its
// marks, compare, add a photo. A long press on the reading: the microphone's calibration. Recording goes on with the
// screen off (Android's RecorderService); closed while recording: stopped and saved, not lost. Opened: what this
// phone plays (here, or on a Sonos room) paused first, before anything is measured.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  FlatList,
  Image,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { launchCamera, launchImageLibrary } from 'react-native-image-picker';
import Svg, {
  Defs,
  Line,
  LinearGradient,
  Rect,
  Stop,
  Text as SvgText,
} from 'react-native-svg';
import TrackPlayer, { State } from 'react-native-track-player';

import { Action, showActions } from './ActionSheet';
import { ViewHeader } from './CuteView';
import { forgetRows, shareRecording } from './local';
import { ui } from './log';
import { MeterState, useMeter } from './meter';
import {
  FRAME,
  Input,
  Output,
  PROFILES,
  Profile,
  Reading,
  Recording,
  Weighting,
  addPhoto,
  askPlace,
  Place,
  updateRecording,
  whereNow,
  deleteRecording,
  renameRecording,
  dayOf,
  KEEP,
  keepTake,
  formatOf,
  freeSpace,
  liveFrame,
  percentile,
  photoPath,
  playback,
  recorderAvailable,
  recorderSettings,
  saveTake,
  Take,
  startRecording,
  stopRecording,
  unitOf,
  useInputs,
  useOutputs,
  setMonitor,
  BOTH,
  useLive,
  useRecordings,
} from './recorder';
import { sonosPause, sonosPlaying, sonosRoom } from './sonos';
import { Player } from './follow';
import {
  plainText,
  resumeTranscribing,
  transcribe,
  transcribers,
  useTranscribing,
} from './transcribe';
import { usePalette } from './theme';
import { Segmented } from './ui';
import { VUMeter } from './VUMeter';

const WEIGHTINGS: [Weighting, string][] = [
  ['A', 'dB(A)'],
  ['Z', 'dB(Z)'],
];
const METER_FLOOR = -100; // dB: the bottom of the Recorder's level bars (a quiet room's background is far under -60)
const RECENT = 5; // s: the "now" number, their Leq
const TRAIN = 30; // s: the train's bars, one a second
const TAKE = 30; // s: a Quietest take
const FLOOR_MARGIN = 2; // dB over the lowest this mic has read: its own noise, maybe
const CLIP = -1; // dBFS: a peak over it, clipping
const PREROLL = 30; // s: what was heard before Record, in the recording (NoiseMeter.kt keeps the audio)
const RED = '#ff6b5e';

// what each profile is for, under the switch: in plain words
const ABOUT: Record<Profile, string> = {
  voice: 'A normal recorder for speech: the phone cleans up the sound.',
  loudest: 'Find the loudest moment: MAX shows the peak and when it happened.',
  quietest:
    'Find the quietest spot: 30-second takes, ranked by their steady background noise.',
  nature:
    'Raw sound for birds, rain, wind: stereo if possible, mark the moments you hear.',
};

// dB shown whole (a tenth is noise to the eye, and to a phone's microphone); −0 as 0
export const fmt = (v: number | null | undefined) =>
  v === null || v === undefined
    ? '–'
    : String(Math.round(v) || 0).replace('-', '−');
export const signed = (v: number) => {
  const whole = Math.round(v) || 0;
  return whole === 0 ? '0' : `${whole > 0 ? '+' : '−'}${Math.abs(whole)}`;
};
export function duration(s: number) {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  return h
    ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${m}:${String(sec).padStart(2, '0')}`;
}
export const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
const clockOf = (ms: number) => new Date(ms).toTimeString().slice(0, 8);

// The energy average of the last n seconds' Leq, null before the first second
function recentLeq(seconds: number[], n: number): number | null {
  const last = seconds.slice(-n);
  if (!last.length) {
    return null;
  }
  const power = last.reduce((sum, v) => sum + 10 ** (v / 10), 0) / last.length;
  return 10 * Math.log10(power);
}

// Hours and minutes of recording that fit in bytes, at rate x channels 16 bit (AAC: about 12 kB a second)
function roomFor(bytes: number, profile: Profile, channels: number) {
  const perSecond =
    profile === 'voice'
      ? 12000
      : 48000 * (profile === 'nature' ? 3 : 2) * channels;
  const minutes = Math.floor(bytes / perSecond / 60);
  return minutes >= 60
    ? `${Math.floor(minutes / 60)} h ${minutes % 60} min`
    : `${minutes} min`;
}

// Fields asked for: a recording's name and album; the calibration (one, a number); a song's tags (App.tsx: the
// library's Edit tags…, Rename…). placeholder: shown while empty (several songs that differ: "Multiple values")
export type Field = {
  label: string;
  initial: string;
  numeric?: boolean;
  placeholder?: string;
};
export function Prompt({
  title,
  message,
  fields,
  ok,
  cancel,
  onDone,
}: {
  title: string;
  message?: string;
  fields: Field[];
  ok?: string;
  cancel?: string;
  onDone: (values: string[] | null) => void;
}) {
  const p = usePalette();
  const { height } = useWindowDimensions();
  const [values, setValues] = useState(fields.map(f => f.initial));
  return (
    <Modal transparent animationType="fade" onRequestClose={() => onDone(null)}>
      <View style={styles.dim}>
        <View style={[styles.dialog, { backgroundColor: p.window }]}>
          <Text style={[styles.dialogTitle, { color: p.text }]}>{title}</Text>
          {!!message && (
            <Text style={[styles.dialogMessage, { color: p.dim }]}>
              {message}
            </Text>
          )}
          {/* (many fields, a song's tags: scrolled, the buttons kept in sight) */}
          <ScrollView
            style={{ maxHeight: height * 0.5 }}
            keyboardShouldPersistTaps="handled"
          >
            {fields.map((field, i) => (
              <View key={field.label}>
                {fields.length > 1 && (
                  <Text style={[styles.fieldLabel, { color: p.dim }]}>
                    {field.label}
                  </Text>
                )}
                <TextInput
                  autoFocus={i === 0}
                  selectTextOnFocus
                  value={values[i]}
                  onChangeText={text =>
                    setValues(values.map((v, j) => (j === i ? text : v)))
                  }
                  keyboardType={field.numeric ? 'numeric' : 'default'}
                  placeholder={field.placeholder}
                  placeholderTextColor={p.dim}
                  onSubmitEditing={() =>
                    i === fields.length - 1 && onDone(values)
                  }
                  style={[
                    styles.input,
                    {
                      color: p.text,
                      borderColor: p.line,
                      backgroundColor: p.base,
                    },
                  ]}
                />
              </View>
            ))}
          </ScrollView>
          <View style={styles.dialogButtons}>
            <Pressable
              hitSlop={8}
              onPress={() => onDone(null)}
              style={styles.dialogButton}
            >
              <Text style={[styles.dialogText, { color: p.dim }]}>
                {cancel || (fields.length > 1 ? 'Discard' : 'Cancel')}
              </Text>
            </Pressable>
            <Pressable
              hitSlop={8}
              onPress={() => onDone(values)}
              style={styles.dialogButton}
            >
              <Text
                style={[styles.dialogText, styles.bold, { color: p.highlight }]}
              >
                {ok || 'OK'}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

// A button under a recording
function ItemButton({
  text,
  onPress,
  color,
  disabled,
}: {
  text: string;
  onPress: () => void;
  color?: string;
  disabled?: boolean;
}) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => [
        styles.itemButton,
        {
          backgroundColor: p.button,
          opacity: disabled ? 0.4 : pressed ? 0.6 : 1,
        },
      ]}
    >
      <Text style={[styles.itemButtonText, { color: color || p.text }]}>
        {text}
      </Text>
    </Pressable>
  );
}

// What is said in a recording: read, copied (selected), shared; written down again
function Transcript({
  r,
  onClose,
  onAgain,
}: {
  r: Recording;
  onClose: () => void;
  onAgain: () => void;
}) {
  const p = usePalette();
  const { height } = useWindowDimensions();
  const text = plainText(r.transcript || '');
  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.dim}>
        <View style={[styles.dialog, { backgroundColor: p.window }]}>
          <Text style={[styles.dialogTitle, { color: p.text }]}>{r.name}</Text>
          <ScrollView style={{ maxHeight: height * 0.6 }}>
            <Text selectable style={[styles.said, { color: p.text }]}>
              {text}
            </Text>
          </ScrollView>
          <View style={styles.dialogButtons}>
            {(
              [
                ['Again', onAgain],
                [
                  'Share',
                  () => {
                    ui('recording transcript shared', r.name);
                    Share.share({ title: r.name, message: text }).catch(
                      () => {},
                    );
                  },
                ],
                ['Close', onClose],
              ] as [string, () => void][]
            ).map(([label, onPress]) => (
              <Pressable
                key={label}
                hitSlop={8}
                onPress={onPress}
                style={styles.dialogButton}
              >
                <Text style={[styles.dialogText, { color: p.highlight }]}>
                  {label}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      </View>
    </Modal>
  );
}

// A photo for a recording: taken now, or from the gallery
function offerPhoto(r: Recording, title = 'Add a photo') {
  const take = (camera: boolean) =>
    (camera ? launchCamera : launchImageLibrary)(
      { mediaType: 'photo', quality: 0.8, maxWidth: 2400, maxHeight: 2400 },
      result => {
        const uri = result.assets?.[0]?.uri;
        if (uri) {
          addPhoto(r, uri).then(() => forgetRows());
        }
      },
    );
  showActions(
    title,
    [
      { text: 'Take a photo', onPress: () => take(true) },
      { text: 'From the gallery', onPress: () => take(false) },
    ],
    'Its cover in the library: where it was made',
  );
}

// Each input's own vertical meter, side by side as the desktop mixer's strips: its name on top, its level (with
// its peak held) from floor to 0 dB, its reading under it (calibrated, whole dB)
function Strips({
  labels,
  m,
  width,
  height,
  floor,
  calibration,
  note,
}: {
  labels: string[];
  m: MeterState;
  width: number;
  height: number;
  floor: number;
  calibration: number;
  note?: string;
}) {
  const p = usePalette();
  const scale = 30; // the dB marks' column, left
  const gap = 14;
  const strip = Math.min(
    96,
    (width - scale - 24 - gap * (labels.length - 1)) / labels.length,
  );
  const left =
    scale +
    (width - scale - (strip * labels.length + gap * (labels.length - 1))) / 2;
  const head = 20;
  const foot = 30;
  const top = head + 6;
  const bottom = height - foot - 6;
  const ratio = (db: number) =>
    (Math.min(0, Math.max(floor, db)) - floor) / -floor;
  const y = (db: number) => bottom - ratio(db) * (bottom - top);
  const meterWidth = Math.max(10, strip * 0.32);
  return (
    <View>
      <Svg width={width} height={height}>
        <Defs>
          <LinearGradient
            id="strip"
            x1="0"
            y1={bottom}
            x2="0"
            y2={top}
            gradientUnits="userSpaceOnUse"
          >
            {[
              [floor, '#2e8f6c'],
              [-18, '#8fe3c0'],
              [-9, '#ffcf7a'],
              [-3, '#e2683c'],
              [0, '#ff3b30'],
            ].map(([db, color]) => (
              <Stop
                key={db}
                offset={String(ratio(db as number))}
                stopColor={color as string}
              />
            ))}
          </LinearGradient>
        </Defs>
        {[0, -10, -30, -60, -100]
          .filter(db => db >= floor)
          .map(db => (
            <React.Fragment key={db}>
              <Line
                x1={scale - 4}
                x2={width - 8}
                y1={y(db)}
                y2={y(db)}
                stroke={p.visualDim}
                strokeOpacity={0.18}
              />
              <SvgText
                x={scale - 6}
                y={y(db) + 3}
                fontSize={9}
                fill={p.visualDim}
                textAnchor="end"
              >
                {db}
              </SvgText>
            </React.Fragment>
          ))}
        {labels.map((label, c) => {
          const x = left + c * (strip + gap);
          const mx = x + (strip - meterWidth) / 2;
          const rms = m.rms[c] ?? floor;
          const peak = m.peaks[c] ?? floor;
          return (
            <React.Fragment key={label}>
              <Rect
                x={x}
                y={0}
                width={strip}
                height={height}
                rx={8}
                fill={p.visualSoft}
              />
              <SvgText
                x={x + strip / 2}
                y={14}
                fontSize={11}
                fontWeight="bold"
                fill={p.visualText}
                textAnchor="middle"
              >
                {label}
              </SvgText>
              <Rect
                x={mx}
                y={top}
                width={meterWidth}
                height={bottom - top}
                rx={3}
                fill={p.visualTrack}
              />
              <Rect
                x={mx}
                y={y(rms)}
                width={meterWidth}
                height={Math.max(0, bottom - y(rms))}
                rx={3}
                fill="url(#strip)"
              />
              {peak > floor && (
                <Rect
                  x={mx - 2}
                  y={y(peak) - 1}
                  width={meterWidth + 4}
                  height={2}
                  fill={p.visualText}
                />
              )}
              <SvgText
                x={x + strip / 2}
                y={height - 10}
                fontSize={16}
                fill={p.accent}
                textAnchor="middle"
              >
                {rms > floor ? fmt(rms + calibration) : '–'}
              </SvgText>
            </React.Fragment>
          );
        })}
      </Svg>
      {!!note && <Text style={[styles.peak, { color: p.accent }]}>{note}</Text>}
    </View>
  );
}

// The last TRAIN seconds, a bar each (its Leq), the newest at the right, the loudest red: its scale follows them.
// With a baseline: each second's difference from it, louder up (orange), quieter down (green), around its 0 dB line
function Train({
  seconds,
  width,
  height,
  baseline,
}: {
  seconds: number[];
  width: number;
  height: number;
  baseline?: number | null;
}) {
  const p = usePalette();
  const shown = seconds.slice(-TRAIN);
  const left = 30;
  const w = width - left - 12;
  const h = height - 14;
  const step = w / TRAIN;
  if (baseline !== undefined && baseline !== null) {
    const diffs = shown.map(v => v - baseline);
    // symmetric, in 3 dB steps, at least ±6 dB
    const most = Math.max(
      6,
      Math.ceil(Math.max(0, ...diffs.map(Math.abs)) / 3) * 3,
    );
    const yd = (d: number) =>
      h / 2 - (Math.max(-most, Math.min(most, d)) / most) * (h / 2);
    return (
      <Svg width={width} height={height}>
        {[most, 0, -most].map(v => (
          <React.Fragment key={v}>
            <Line
              x1={left}
              x2={left + w}
              y1={yd(v)}
              y2={yd(v)}
              stroke={v === 0 ? p.accent : p.visualDim}
              strokeOpacity={v === 0 ? 0.9 : 0.25}
              strokeDasharray={v === 0 ? '4 3' : undefined}
            />
            <SvgText
              x={left - 4}
              y={Math.min(h, Math.max(9, yd(v) + 4))}
              fontSize={9}
              fill={v === 0 ? p.accent : p.visualDim}
              textAnchor="end"
            >
              {v === 0 ? 'base' : signed(v)}
            </SvgText>
          </React.Fragment>
        ))}
        {diffs.map((d, i) => (
          <Rect
            key={i}
            x={left + (TRAIN - diffs.length + i) * step + step * 0.18}
            y={Math.min(yd(0), yd(d))}
            width={Math.max(1, step * 0.64)}
            height={Math.max(1, Math.abs(yd(d) - yd(0)))}
            rx={1}
            fill={d > 0 ? '#ff9f5a' : '#8fe3c0'}
            fillOpacity={0.35 + (0.65 * (i + 1)) / diffs.length}
          />
        ))}
        <SvgText x={left} y={height - 2} fontSize={9} fill={p.visualDim}>
          −{TRAIN} s
        </SvgText>
        <SvgText
          x={left + w}
          y={height - 2}
          fontSize={9}
          fill={p.visualDim}
          textAnchor="end"
        >
          now
        </SvgText>
      </Svg>
    );
  }
  const top = shown.length ? Math.ceil(Math.max(...shown) / 10) * 10 : 0;
  const bottom = shown.length
    ? Math.min(top - 20, Math.floor(Math.min(...shown) / 10) * 10)
    : -20;
  const y = (db: number) => ((top - db) / (top - bottom)) * h;
  const loudest = shown.length ? Math.max(...shown) : null;
  return (
    <Svg width={width} height={height}>
      {[top, (top + bottom) / 2, bottom].map(v => (
        <React.Fragment key={v}>
          <Line
            x1={left}
            x2={left + w}
            y1={y(v)}
            y2={y(v)}
            stroke={p.visualDim}
            strokeOpacity={0.25}
          />
          <SvgText
            x={left - 4}
            y={Math.min(h, Math.max(9, y(v) + 4))}
            fontSize={9}
            fill={p.visualDim}
            textAnchor="end"
          >
            {Math.round(v)}
          </SvgText>
        </React.Fragment>
      ))}
      {shown.map((v, i) => (
        <Rect
          key={i}
          x={left + (TRAIN - shown.length + i) * step + step * 0.18}
          y={y(v)}
          width={Math.max(1, step * 0.64)}
          height={Math.max(1, h - y(v))}
          rx={1}
          fill={v === loudest ? RED : '#8fe3c0'}
          fillOpacity={0.35 + (0.65 * (i + 1)) / shown.length}
        />
      ))}
      <SvgText x={left} y={height - 2} fontSize={9} fill={p.visualDim}>
        −{TRAIN} s
      </SvgText>
      <SvgText
        x={left + w}
        y={height - 2}
        fontSize={9}
        fill={p.visualDim}
        textAnchor="end"
      >
        now
      </SvgText>
    </Svg>
  );
}

// What plays on this phone, or on the Sonos room it is the remote of, paused: it would be measured and recorded
async function hush() {
  try {
    if (sonosRoom() && sonosPlaying()) {
      ui('recorder', `${sonosRoom()} paused`);
      await sonosPause();
    }
  } catch {}
  try {
    const { state } = await TrackPlayer.getPlaybackState();
    if (state === State.Playing || state === State.Buffering) {
      ui('recorder', 'the music paused');
    }
    await TrackPlayer.pause();
  } catch {
    // (the player not set up: nothing plays)
  }
}

export function RecorderView({
  onClose,
  onShowInLibrary,
}: {
  onClose: () => void;
  // the recordings in the library (the newest one shown there: its file), its source turned on if it was off
  onShowInLibrary?: (file: string | null) => void;
}) {
  const p = usePalette();
  const { width } = useWindowDimensions();
  const inputs = useInputs();
  const outputs = useOutputs();
  const [monitorName, setMonitorName] = useState('');
  const all = useRecordings();
  const [profile, setProfile] = useState<Profile>('loudest');
  const [inputName, setInputName] = useState('');
  const [weighting, setWeighting] = useState<Weighting>('A');
  const [calibrations, setCalibrations] = useState<Record<string, number>>({});
  const [floors, setFloors] = useState<Record<string, number>>({});
  const [lowCut, setLowCut] = useState(false);
  const [referenceId, setReferenceId] = useState<string | null>(null);
  // Baseline: the level now (its last RECENT s, dBFS) kept to compare against, until tapped away
  const [baseline, setBaseline] = useState<{ db: number; at: number } | null>(
    null,
  );
  const [artist, setArtist] = useState(''); // the user's name (Settings…)
  const [recording, setRecording] = useState(false);
  const [channels, setChannels] = useState(1);
  const [quiet, setQuiet] = useState(false); // what played paused: measured from then on
  const [calibrating, setCalibrating] = useState(false);
  const [renaming, setRenaming] = useState<Recording | null>(null);
  const [transcriptOf, setTranscriptOf] = useState<string | null>(null); // the recording whose transcript is read
  const going = useTranscribing();
  const [free, setFree] = useState(0);
  const [playing, setPlaying] = useState<string | null>(null);
  const [, redraw] = useState(0);

  useEffect(() => {
    recorderSettings.profile().then(setProfile);
    recorderSettings.input().then(setInputName);
    recorderSettings.monitor().then(setMonitorName);
    recorderSettings.weighting().then(setWeighting);
    recorderSettings.calibrations().then(setCalibrations);
    recorderSettings.floors().then(setFloors);
    recorderSettings.lowCut().then(setLowCut);
    recorderSettings.reference().then(setReferenceId);
    recorderSettings.artist().then(setArtist);
    hush().finally(() => setQuiet(true));
  }, []);
  useEffect(() => {
    freeSpace().then(setFree);
  }, [recording, profile]);

  // (those asked of a computer when the app was last open)
  useEffect(() => resumeTranscribing(all), [all]);

  const input = inputs.find(i => i.name === inputName);
  const inputId = input ? input.id : -1;
  // Monitor: the input heard on a headset as it is measured; off while it is unplugged, back when it is again
  const monitorOutput = outputs.find(o => o.name === monitorName);
  const monitorId = monitorOutput ? monitorOutput.id : -1;
  useEffect(() => {
    setMonitor(monitorId);
  }, [monitorId]);
  useEffect(() => () => setMonitor(-1), []);
  const inputKey = inputName || 'default';
  const calibration = calibrations[inputKey] || 0;
  const recordings = all.filter(r => (r.profile || 'loudest') === profile);
  const reference = all.find(r => r.id === referenceId) || null;
  const options = {
    profile,
    stereo: profile === 'nature' || inputId === BOTH,
    lowCut: profile === 'nature' && lowCut,
  };
  const live = useLive(quiet, inputId, weighting, options, recording);

  // the location's permission, once the microphone's is given (one question at a time)
  const measuringNow = live.measuring !== null;
  useEffect(() => {
    if (measuringNow) {
      askPlace().catch(() => {});
    }
  }, [measuringNow]);

  // the reading, the recording's frames and markers, the last clipping
  const reading = useRef(new Reading());
  const frames = useRef<number[] | null>(null);
  const markers = useRef<number[]>([]);
  const clipped = useRef(0);
  const before = useRef<number[]>([]); // the last PREROLL seconds' frames (dB), for a recording's start
  const last = useRef(0);
  const kept = useRef(0); // when what is recorded was kept last (keepTake)
  const keepNow = useRef<() => void>(() => {});
  useEffect(() => {
    const listener = (db: number, level: { peak: number }) => {
      const now = Date.now();
      const dt = last.current
        ? Math.min(0.25, (now - last.current) / 1000)
        : FRAME;
      last.current = now;
      reading.current.add(db, dt);
      frames.current?.push(db);
      before.current.push(db);
      if (before.current.length > PREROLL / FRAME) {
        before.current.shift();
      }
      if (level.peak > CLIP) {
        clipped.current = now;
      }
      // (from here, not a timer: those stop with the screen off, the levels do not)
      if (frames.current && now - kept.current >= KEEP * 1000) {
        kept.current = now;
        keepNow.current();
      }
    };
    const set = live.listeners.current;
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }, [live.listeners]);

  const reset = useCallback(() => {
    reading.current = new Reading();
    last.current = 0;
  }, []);
  useEffect(reset, [inputId, weighting, profile, lowCut, reset]);
  // (a baseline of another input, weighting or profile: not comparable)
  useEffect(() => setBaseline(null), [inputId, weighting, profile]);

  const read = useCallback(() => liveFrame(live, weighting), [live, weighting]);
  const spectral = profile === 'quietest' || profile === 'nature';
  const meter = useMeter(read, spectral ? 32 : 0, true, METER_FLOOR);

  // the recording as it is now; its name of its own until it is renamed
  const pressed = useRef(0); // ms: when Record was pressed
  const place = useRef<Place | null>(null); // where, once known
  const placing = useRef<Promise<Place | null>>(Promise.resolve(null));
  const takeNow = (length: number): Take => ({
    profile,
    name:
      profile === 'quietest'
        ? `Spot ${recordings.length + 1}`
        : profile === 'voice'
        ? `Memo ${new Date(pressed.current).toTimeString().slice(0, 5)}`
        : `Recording ${when(pressed.current)}`,
    album: dayOf(pressed.current),
    artist: artist || undefined,
    pressed: pressed.current,
    duration: length,
    preroll: preroll.current,
    frames: frames.current || [],
    markers: markers.current,
    channels,
    input: live.measuring || inputName || 'Default input',
    weighting,
    calibration,
    place: place.current || undefined,
  });
  keepNow.current = () => {
    keepTake(takeNow(reading.current.time)).catch(e =>
      ui('recording not kept', e?.message || String(e)),
    );
  };

  // what was measured, into the library at once
  const save = async (take: Take, measured: Reading) => {
    const known = placing.current; // (this recording's: another may start meanwhile)
    const saved = await saveTake(take, measured);
    forgetRows();
    if (!take.place) {
      known
        .then(at => at && updateRecording(saved, { place: at }))
        .catch(() => {}); // (stopped before the phone knew where it is; deleted since)
    }
    // a Quietest take: the lowest this microphone has read, its own noise maybe
    const background = percentile(measured.seconds, 90);
    if (take.profile === 'quietest' && background !== null) {
      const next = {
        ...floors,
        [inputKey]: Math.min(floors[inputKey] ?? Infinity, background),
      };
      setFloors(next);
      recorderSettings.setFloors(next);
    }
    return saved;
  };

  const preroll = useRef(0); // s heard before Record in this recording's audio
  const stopping = useRef(false); // (a timed take's end and a tap at once: stopped once)
  const record = async () => {
    if (stopping.current) {
      return;
    }
    if (recording) {
      stopping.current = true;
      const length = await stopRecording().finally(() => {
        stopping.current = false;
      });
      setRecording(false);
      ui('recorder stop', `${profile} ${length.toFixed(1)} s`);
      const take = takeNow(length);
      const measured = reading.current;
      frames.current = null;
      markers.current = [];
      reset();
      try {
        const saved = await save(take, measured);
        if (take.profile !== 'voice') {
          offerPhoto(saved, `Saved: ${saved.name}. A photo?`);
        }
      } catch (e: any) {
        // (its folder kept: saved at the next start)
        ui('recording not saved', e?.message || String(e));
        showActions(
          'Not saved yet',
          [{ text: 'OK', onPress: () => {} }],
          `${
            e?.message || e
          }. The recording is kept: saved when the app starts again.`,
        );
      }
      return;
    }
    await hush();
    playback.stop();
    setPlaying(null);
    const heard = before.current.slice();
    markers.current = [];
    try {
      // both mics: always a WAV of their channels (the voice profile's AAC otherwise)
      const started = await startRecording(
        inputId === BOTH && profile !== 'nature' ? 'wav' : formatOf(profile),
      );
      // what was heard just before, at the start of the recording as in its audio: in its reading and its frames
      const pre =
        started.preroll && profile !== 'quietest'
          ? heard.slice(-Math.round(started.preroll / FRAME))
          : [];
      preroll.current = started.preroll;
      pressed.current = Date.now();
      kept.current = 0; // (kept with its first levels)
      place.current = null;
      const mine = whereNow();
      placing.current = mine;
      mine.then(at => {
        if (placing.current === mine) {
          place.current = at;
        }
      });
      reset();
      pre.forEach(db => reading.current.add(db, FRAME));
      frames.current = pre;
      setChannels(started.channels);
      setRecording(true);
      ui(
        'recorder record',
        `${profile} ${inputName || 'default input'}, ${started.preroll.toFixed(
          1,
        )} s heard before`,
      );
    } catch (e: any) {
      frames.current = null;
      ui('recorder not recording', e?.message || String(e));
    }
  };
  const recordRef = useRef(record);
  recordRef.current = record;

  // the number: 4 times a second, readable; a Quietest take stopped at TAKE seconds
  useEffect(() => {
    const timer = setInterval(() => {
      redraw(n => n + 1);
      if (recording && profile === 'quietest' && reading.current.time >= TAKE) {
        recordRef.current();
      }
    }, 250);
    return () => clearInterval(timer);
  }, [recording, profile]);

  // closed while recording: stopped and saved under a default name, not lost
  const closing = useRef<() => void>(() => {});
  closing.current = () => {
    playback.stop();
    if (!recording) {
      return;
    }
    const take = takeNow(0);
    const measured = reading.current;
    // (the measuring's cleanup may have closed the file first: its length then the reading's)
    stopRecording()
      .then(closed => {
        ui('recorder closed while recording: saved');
        return save({ ...take, duration: closed || measured.time }, measured);
      })
      .catch(e => ui('recording not saved', e?.message || String(e)));
  };
  useEffect(() => () => closing.current(), []);

  const setReference = (id: string | null) => {
    ui('recorder reference', id || 'none');
    setReferenceId(id);
    recorderSettings.setReference(id);
  };
  const chooseProfile = (value: Profile) => {
    ui('recorder profile', value);
    setProfile(value);
    recorderSettings.setProfile(value);
  };
  const pickInput = (name: string) => {
    ui('recorder input', name || 'default');
    setInputName(name);
    recorderSettings.setInput(name);
  };
  const pickMonitor = (name: string) => {
    ui('recorder monitor', name || 'off');
    setMonitorName(name);
    recorderSettings.setMonitor(name);
  };
  const chooseMonitor = () =>
    showActions('Monitor on', [
      {
        text: `${monitorName === '' ? '✓ ' : ''}Off`,
        onPress: () => pickMonitor(''),
      },
      ...outputs.map((o: Output) => ({
        text: `${o.name === monitorName ? '✓ ' : ''}${o.name}${
          o.delayed ? ' (delayed)' : ''
        }`,
        onPress: () => pickMonitor(o.name),
      })),
      ...(outputs.length
        ? []
        : [{ text: 'No headphones connected', onPress: () => {} }]),
    ]);
  const chooseInput = () =>
    showActions('Microphone', [
      {
        text: `${inputName === '' ? '✓ ' : ''}Default input`,
        onPress: () => pickInput(''),
      },
      ...inputs.map((i: Input) => ({
        text: `${i.name === inputName ? '✓ ' : ''}${i.name}`,
        onPress: () => pickInput(i.name),
      })),
    ]);

  const play = async (r: Recording, from = 0) => {
    try {
      await TrackPlayer.pause();
    } catch {}
    try {
      ui('recording play', `${r.name} from ${from.toFixed(1)} s`);
      await playback.play(r, from);
      setPlaying(r.id);
    } catch (e: any) {
      ui('recording not played', e?.message || String(e));
    }
  };
  const stopPlaying = () => {
    playback.stop();
    setPlaying(null);
  };
  useEffect(() => playback.onEnded(() => setPlaying(null)), []);

  const share = (r: Recording) => {
    ui('recording shared', r.name);
    shareRecording(r).catch(e =>
      ui('recording not shared', e?.message || String(e)),
    );
  };

  const remove = (r: Recording) =>
    showActions(
      `Delete “${r.name}”?`,
      [
        {
          text: 'Delete recording',
          destructive: true,
          onPress: async () => {
            if (playing === r.id) {
              stopPlaying();
            }
            if (referenceId === r.id) {
              setReference(null);
            }
            try {
              await deleteRecording(r);
              forgetRows();
            } catch (e: any) {
              ui('recording not deleted', e?.message || String(e));
            }
          },
        },
      ],
      'Its audio, levels and photos are removed from the phone. This cannot be undone.',
    );

  // written down on a nearby computer: the one there is, else the one chosen
  const looking = useRef(false);
  const askTranscript = async (r: Recording) => {
    if (looking.current) {
      return;
    }
    looking.current = true;
    const able = await transcribers().finally(() => {
      looking.current = false;
    });
    if (able.length === 1) {
      transcribe(r, able[0]);
      return;
    }
    showActions(
      'Transcribe',
      able.length
        ? able.map((player: Player) => ({
            text: player.name,
            onPress: () => transcribe(r, player),
          }))
        : [{ text: 'OK', onPress: () => {} }],
      able.length
        ? 'On which computer?'
        : 'No nearby computer to do it. Open AG CuteMusic on a computer on this Wi-Fi, with Allow control from the LAN turned on there.',
    );
  };

  const actions = (r: Recording) => {
    const list: Action[] = [
      playing === r.id
        ? { text: 'Stop playing', onPress: stopPlaying }
        : { text: 'Play', onPress: () => play(r) },
    ];
    if (r.pressedAt) {
      list.push({
        text: `Play from where Record was pressed (${duration(r.pressedAt)})`,
        onPress: () => play(r, r.pressedAt!),
      });
    }
    if (r.maxAt !== null && profile !== 'voice') {
      list.push({
        text: `Play from its MAX (${duration(r.maxAt)})`,
        onPress: () => play(r, Math.max(0, r.maxAt! - 2)),
      });
    }
    (r.markers || []).forEach((at, i) =>
      list.push({
        text: `Play from mark ${i + 1} (${duration(at)})`,
        onPress: () => play(r, Math.max(0, at - 1)),
      }),
    );
    if (profile === 'loudest' || profile === 'quietest') {
      list.push({
        text: r.id === referenceId ? 'Stop comparing' : 'Compare with it',
        onPress: () => setReference(r.id === referenceId ? null : r.id),
      });
    }
    list.push({ text: 'Add a photo', onPress: () => offerPhoto(r) });
    if (r.place) {
      const { latitude, longitude } = r.place;
      const at = `${latitude.toFixed(6)},${longitude.toFixed(6)}`;
      list.push({
        text: 'Show on the map',
        onPress: () => {
          ui('recording map', r.name);
          Linking.openURL(
            Platform.OS === 'ios'
              ? `https://maps.apple.com/?ll=${at}&q=${encodeURIComponent(
                  r.name,
                )}`
              : `geo:${at}?q=${at}(${encodeURIComponent(r.name)})`,
          ).catch(e => ui('no map', e?.message || String(e)));
        },
      });
    }
    showActions(r.name, list);
  };

  if (!recorderAvailable) {
    return (
      <View style={[styles.flex, { backgroundColor: p.window }]}>
        <ViewHeader p={p} title="Cute Audio Recorder" onClose={onClose} />
        <Text style={[styles.empty, { color: p.dim }]}>
          The Recorder is not available on this device yet.
        </Text>
      </View>
    );
  }

  const r = reading.current;
  const cal = (v: number | null) => (v === null ? null : v + calibration);
  const unit = 'dB'; // (the weighting is chosen above: dB(A) / dB(Z))
  const measuring = !!live.level.current;
  const now = measuring ? cal(recentLeq(r.seconds, RECENT)) : null;
  const background = measuring ? percentile(r.seconds, 90) : null; // dBFS
  const atFloor =
    profile === 'quietest' &&
    background !== null &&
    floors[inputKey] !== undefined &&
    r.seconds.length >= 5 &&
    background <= floors[inputKey] + FLOOR_MARGIN;
  const clipping = Date.now() - clipped.current < 2000;
  const peak = live.level.current?.peak ?? null;
  const numbers = profile === 'loudest' || profile === 'quietest';
  const vuHeight = Math.min(spectral ? 170 : 150, width * 0.4);

  // the reading: per profile
  let big: string;
  let bigUnit = '';
  let under = '';
  let line: [string, number | null][] = [];
  if (profile === 'loudest') {
    big = fmt(cal(r.high));
    bigUnit = unit;
    under =
      r.highAt !== null
        ? `MAX ${
            recording ? 'of this recording' : 'since Reset'
          }, at ${duration(r.highAt)}`
        : 'MAX: the loudest moment';
    line = [
      [`NOW ${RECENT} s`, now],
      ['LEQ', cal(r.leq)],
      ['MIN', cal(r.low)],
    ];
  } else if (profile === 'quietest') {
    big = r.seconds.length >= 5 ? fmt(cal(background)) : '–';
    bigUnit = unit;
    under = recording
      ? `background · ${duration(TAKE - r.time)} left`
      : 'background (L90)';
    line = [
      [`NOW ${RECENT} s`, now],
      ['LEQ', cal(r.leq)],
      ['MAX', cal(r.high)],
    ];
  } else {
    big = recording ? duration(r.time) : 'Ready';
    under =
      profile === 'nature'
        ? `${channels === 2 && recording ? 'stereo · ' : ''}room for ${roomFor(
            free,
            profile,
            options.stereo ? 2 : 1,
          )}${
            recording && markers.current.length
              ? ` · ${markers.current.length} mark${
                  markers.current.length > 1 ? 's' : ''
                }`
              : ''
          }`
        : live.measuring || inputName || 'Default input';
  }

  // against the reference: Loudest its MAX, Quietest its background
  const compared =
    reference && measuring && (reference.profile || 'loudest') === profile
      ? profile === 'quietest'
        ? background !== null && reference.l90 !== null && r.seconds.length >= 5
          ? `vs ${reference.name}: background ${signed(
              cal(background)! - reference.l90,
            )} dB`
          : null
        : r.high !== null && reference.max !== null
        ? `vs ${reference.name}: MAX ${signed(cal(r.high)! - reference.max)} dB`
        : null
      : null;

  // the ranking: Quietest's takes by their background, the quietest first
  const listed =
    profile === 'quietest'
      ? [...recordings].sort((a, b) => (a.l90 ?? 999) - (b.l90 ?? 999))
      : recordings;
  const quietestL90 = profile === 'quietest' ? listed[0]?.l90 ?? null : null;

  const transcript = all.find(item => item.id === transcriptOf);
  const head = (
    <View style={{ backgroundColor: p.visual }}>
      <View style={styles.row}>
        <Pressable
          onPress={chooseInput}
          style={[styles.inputButton, { backgroundColor: p.visualSoft }]}
          hitSlop={6}
        >
          <Text
            numberOfLines={1}
            style={[styles.inputText, { color: p.visualText }]}
          >
            🎙 {live.measuring || inputName || 'Default input'} ▾
          </Text>
        </Pressable>
        <Pressable
          onPress={chooseMonitor}
          style={[
            styles.pill,
            { backgroundColor: monitorOutput ? p.visualSoftOn : p.visualSoft },
          ]}
          hitSlop={6}
        >
          <Text style={{ color: monitorOutput ? p.accent : p.visualDim }}>
            🎧{monitorOutput ? '' : ' Off'}
          </Text>
        </Pressable>
        {profile === 'nature' && (
          <Pressable
            disabled={recording}
            onPress={() => {
              ui('recorder low cut', lowCut ? 'off' : 'on');
              setLowCut(!lowCut);
              recorderSettings.setLowCut(!lowCut);
            }}
            style={[
              styles.pill,
              { backgroundColor: lowCut ? p.visualSoftOn : p.visualSoft },
            ]}
          >
            <Text style={{ color: lowCut ? p.accent : p.visualDim }}>
              Low cut
            </Text>
          </Pressable>
        )}
      </View>
      <View style={[styles.profiles, recording && styles.disabled]}>
        <Segmented
          items={PROFILES}
          value={profile}
          dark
          onChange={value => !recording && chooseProfile(value)}
        />
      </View>
      <Text style={[styles.about, { color: p.visualDim }]}>
        {ABOUT[profile]}
      </Text>
      {inputId === BOTH ? (
        <Strips
          labels={['MIC 1', 'MIC 2']}
          m={meter}
          width={width}
          height={Math.max(vuHeight, 190)}
          floor={METER_FLOOR}
          calibration={calibration}
          note={
            !measuring
              ? undefined
              : live.level.current?.same
              ? 'This phone gives one microphone on both sides'
              : live.level.current?.channels?.length !== 2
              ? 'One microphone only: no stereo on this phone'
              : undefined
          }
        />
      ) : (
        <VUMeter
          style={spectral ? 'spectrum' : 'bars'}
          width={width}
          height={vuHeight}
          meter={meter}
          floor={METER_FLOOR}
        />
      )}
      {profile === 'nature' && (
        // a line of a fixed height, its number a fixed width: nothing moves as it changes
        <View style={styles.peakRow}>
          {clipping ? (
            <Text numberOfLines={1} style={[styles.peak, { color: RED }]}>
              CLIPPING: too loud for the microphone
            </Text>
          ) : (
            <>
              <Text style={[styles.peak, { color: p.visualDim }]}>peak </Text>
              <Text
                style={[styles.peak, styles.peakValue, { color: p.visualDim }]}
              >
                {fmt(peak)}
              </Text>
              <Text style={[styles.peak, { color: p.visualDim }]}> dBFS</Text>
            </>
          )}
        </View>
      )}
      {(numbers || profile === 'nature') && (
        <View style={styles.train}>
          <Train
            seconds={r.seconds.map(v => v + calibration)}
            width={width}
            height={Math.min(100, width * 0.24)}
            baseline={baseline ? baseline.db + calibration : null}
          />
        </View>
      )}
      <Pressable
        onLongPress={() => numbers && setCalibrating(true)}
        delayLongPress={600}
      >
        <View style={styles.reading}>
          <Text
            style={[
              styles.big,
              // (Voice, Nature not recording: "Ready", a word, not a number to read from afar)
              big === 'Ready' && styles.ready,
              {
                color:
                  big === 'Ready'
                    ? p.visualDim
                    : profile === 'loudest' && r.high !== null
                    ? RED
                    : p.visualText,
              },
            ]}
          >
            {big}
          </Text>
          {!!bigUnit && (
            <Text style={[styles.unit, { color: p.accent }]}>{bigUnit}</Text>
          )}
        </View>
        <Text style={[styles.over, { color: p.visualDim }]}>{under}</Text>
        {line.length > 0 && (
          <View style={styles.stats}>
            {line.map(([label, v]) => (
              <View key={label} style={styles.statCell}>
                <Text style={[styles.statLabel, { color: p.visualDim }]}>
                  {label}{' '}
                </Text>
                <Text
                  style={[
                    styles.stat,
                    styles.statValue,
                    { color: p.visualDim },
                  ]}
                >
                  {fmt(v)}
                </Text>
              </View>
            ))}
          </View>
        )}
      </Pressable>
      {baseline && now !== null && (
        <Pressable
          onPress={() => {
            ui('recorder baseline', 'cleared');
            setBaseline(null);
          }}
        >
          <View style={styles.reading}>
            <Text
              style={[
                styles.baselineDiff,
                {
                  color:
                    Math.round(now - calibration - baseline.db) > 0
                      ? '#ff9f5a'
                      : Math.round(now - calibration - baseline.db) < 0
                      ? '#8fe3c0'
                      : p.visualText,
                },
              ]}
            >
              {signed(now - calibration - baseline.db)}
            </Text>
            <Text style={[styles.unit, { color: p.visualDim }]}>
              dB({weighting})
            </Text>
          </View>
          <Text style={[styles.baseline, { color: p.visualDim }]}>
            vs baseline {fmt(baseline.db + calibration)} {unit} at{' '}
            {clockOf(baseline.at)} · tap to clear
          </Text>
        </Pressable>
      )}
      {!!compared && (
        <Pressable onPress={() => setReference(null)}>
          <Text
            style={[styles.compare, { color: p.visualText }]}
            numberOfLines={2}
          >
            {compared}
          </Text>
        </Pressable>
      )}
      {atFloor && (
        <Text style={[styles.compare, { color: p.accent }]}>
          As low as this microphone has ever read: it may be its own noise.
          Measure closer, at the same distance each time.
        </Text>
      )}
      {!!live.error && (
        <Text style={[styles.compare, { color: RED }]}>{live.error}</Text>
      )}
      <View style={styles.buttons}>
        <Pressable
          onPress={record}
          style={[
            styles.recordButton,
            { backgroundColor: recording ? '#c62f26' : p.visualSoft },
          ]}
          accessibilityLabel={recording ? 'Stop' : 'Record'}
        >
          <View style={recording ? styles.stopMark : styles.recordMark} />
          <Text style={[styles.recordText, { color: p.visualText }]}>
            {recording
              ? profile === 'quietest'
                ? `Stop  ${duration(TAKE - r.time)}`
                : `Stop  ${duration(r.time)}`
              : profile === 'quietest'
              ? `Measure ${TAKE} s`
              : 'Record'}
          </Text>
        </Pressable>
        {recording && profile !== 'quietest' && (
          <Pressable
            onPress={() => {
              markers.current = [...markers.current, r.time];
              ui('recorder mark', duration(r.time));
              redraw(n => n + 1);
            }}
            style={[styles.smallButton, { backgroundColor: p.visualSoft }]}
          >
            <Text style={{ color: p.accent }}>
              Mark{markers.current.length ? ` ${markers.current.length}` : ''}
            </Text>
          </Pressable>
        )}
        {numbers && (
          <Pressable
            disabled={now === null}
            onPress={() => {
              const value = recentLeq(r.seconds, RECENT);
              if (value !== null) {
                ui('recorder baseline', value.toFixed(1));
                setBaseline({ db: value, at: Date.now() });
              }
            }}
            style={[styles.smallButton, { backgroundColor: p.visualSoft }]}
          >
            <Text style={{ color: baseline ? p.accent : p.visualText }}>
              Baseline
            </Text>
          </Pressable>
        )}
        {!recording && numbers && (
          <Pressable
            onPress={() => {
              ui('recorder reset');
              reset();
            }}
            style={[styles.smallButton, { backgroundColor: p.visualSoft }]}
          >
            <Text style={{ color: p.visualText }}>Reset</Text>
          </Pressable>
        )}
      </View>
      {listed.length > 0 && (
        <View style={styles.sectionRow}>
          <Text style={[styles.section, styles.flex, { color: p.visualDim }]}>
            {profile === 'quietest'
              ? 'TAKES · quietest first · a tap compares'
              : profile === 'loudest'
              ? 'RECORDINGS · a tap compares'
              : 'RECORDINGS · a tap plays'}
          </Text>
          {onShowInLibrary && (
            // where they are kept: the library opened on them (lost otherwise: a source of its own on iOS)
            <Pressable
              hitSlop={8}
              onPress={() => {
                const newest = [...listed].sort(
                  (a, b) => b.started - a.started,
                )[0];
                ui('recorder show in library', newest?.file || '-');
                onShowInLibrary(newest?.file || null);
              }}
              style={styles.inLibrary}
            >
              <Text style={[styles.inLibraryText, { color: p.accent }]}>
                In the library ›
              </Text>
            </Pressable>
          )}
        </View>
      )}
    </View>
  );

  return (
    <View style={[styles.flex, { backgroundColor: p.window }]}>
      <ViewHeader p={p} title="Cute Audio Recorder" onClose={onClose}>
        {numbers && (
          <View style={styles.headerWeighting}>
            <Segmented
              items={WEIGHTINGS}
              value={weighting}
              compact
              onChange={value => {
                ui('recorder weighting', value);
                setWeighting(value);
                recorderSettings.setWeighting(value);
              }}
            />
          </View>
        )}
      </ViewHeader>
      <FlatList
        data={listed}
        keyExtractor={item => item.id}
        ListHeaderComponent={head}
        renderItem={({ item }) => {
          const value =
            profile === 'quietest'
              ? `L90 ${fmt(item.l90)}`
              : profile === 'loudest'
              ? `MAX ${fmt(item.max)}`
              : duration(item.duration);
          const detail =
            profile === 'quietest'
              ? quietestL90 !== null && item.l90 !== null
                ? item.l90 === quietestL90
                  ? 'quietest'
                  : `${signed(item.l90 - quietestL90)} dB`
                : ''
              : profile === 'loudest'
              ? `LEQ ${fmt(item.leq)} ${unitOf(
                  item.weighting,
                  item.calibration,
                )}`
              : item.markers?.length
              ? `${item.markers.length} mark${
                  item.markers.length > 1 ? 's' : ''
                }`
              : '';
          const doing = going.get(item.id);
          return (
            <View
              style={[
                { borderBottomColor: p.line },
                styles.itemBox,
                item.id === referenceId && { backgroundColor: p.alternate },
              ]}
            >
              <Pressable
                onPress={() =>
                  profile === 'voice' || profile === 'nature'
                    ? playing === item.id
                      ? stopPlaying()
                      : play(item)
                    : setReference(item.id === referenceId ? null : item.id)
                }
                onLongPress={() => actions(item)}
                style={styles.item}
              >
                {item.photos.length ? (
                  <Image
                    source={{
                      uri: `file://${photoPath(item, item.photos[0])}`,
                    }}
                    style={styles.thumb}
                  />
                ) : (
                  <View
                    style={[
                      styles.thumb,
                      styles.noThumb,
                      { backgroundColor: p.button },
                    ]}
                  >
                    <Text style={[styles.thumbText, { color: p.dim }]}>🎙</Text>
                  </View>
                )}
                <View style={styles.flex}>
                  <Text
                    numberOfLines={1}
                    style={[styles.name, { color: p.text }]}
                  >
                    {playing === item.id ? '▶ ' : ''}
                    {item.id === referenceId ? '◆ ' : ''}
                    {item.name}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[styles.detail, { color: p.dim }]}
                  >
                    {item.album} · {when(item.started)}
                    {item.place ? ' · 📍' : ''}
                    {profile === 'voice' || profile === 'nature'
                      ? ''
                      : ` · ${duration(item.duration)}`}
                  </Text>
                </View>
                <View style={styles.right}>
                  <Text
                    style={[styles.name, styles.numbers, { color: p.text }]}
                  >
                    {value}
                  </Text>
                  {!!detail && (
                    <Text
                      style={[styles.detail, styles.numbers, { color: p.dim }]}
                    >
                      {detail}
                    </Text>
                  )}
                </View>
              </Pressable>
              {!!doing && (
                <Text
                  numberOfLines={2}
                  style={[
                    styles.doing,
                    { color: doing.failed ? RED : p.accent },
                  ]}
                >
                  {doing.text}
                </Text>
              )}
              <View style={styles.itemButtons}>
                <ItemButton text="Rename" onPress={() => setRenaming(item)} />
                <ItemButton text="Share" onPress={() => share(item)} />
                {item.transcript ? (
                  <ItemButton
                    text="Transcript"
                    onPress={() => {
                      ui('recording transcript', item.name);
                      setTranscriptOf(item.id);
                    }}
                  />
                ) : (
                  <ItemButton
                    text="Transcribe"
                    disabled={!!item.transcribing || (!!doing && !doing.failed)}
                    onPress={() => askTranscript(item)}
                  />
                )}
                <View style={styles.flex} />
                <ItemButton
                  text="Delete"
                  color={RED}
                  onPress={() => remove(item)}
                />
              </View>
            </View>
          );
        }}
      />
      {transcript?.transcript && (
        <Transcript
          r={transcript}
          onClose={() => setTranscriptOf(null)}
          onAgain={() => {
            setTranscriptOf(null);
            askTranscript(transcript);
          }}
        />
      )}
      {renaming && (
        <Prompt
          title="Rename recording"
          fields={[
            {
              label: renaming.profile === 'quietest' ? 'Spot' : 'Name',
              initial: renaming.name,
            },
            {
              label:
                renaming.profile === 'nature' ? 'Album (the place)' : 'Album',
              initial: renaming.album,
            },
          ]}
          ok="Rename"
          cancel="Cancel"
          onDone={async values => {
            const r = renaming;
            setRenaming(null);
            if (!values) {
              return;
            }
            try {
              await renameRecording(r, values[0], values[1]);
              forgetRows(); // (its title in the library, its file on iOS)
            } catch (e: any) {
              ui('recording not renamed', e?.message || String(e));
            }
          }}
        />
      )}
      {calibrating && (
        <Prompt
          title="Calibration"
          message={`${
            inputName || 'Default input'
          }: the sound level (dB SPL) of a full scale sine, 0 for dBFS. Set it against a calibrator or a sound level meter.`}
          fields={[
            { label: 'dB SPL', initial: String(calibration), numeric: true },
          ]}
          onDone={values => {
            setCalibrating(false);
            const v = values ? parseFloat(values[0].replace(',', '.')) : NaN;
            if (!isNaN(v)) {
              const next = { ...calibrations, [inputKey]: v };
              ui('recorder calibration', `${inputKey} ${v}`);
              setCalibrations(next);
              recorderSettings.setCalibrations(next);
            }
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', padding: 10, gap: 10 },
  profiles: { paddingHorizontal: 10, paddingBottom: 6 },
  about: {
    textAlign: 'center',
    fontSize: 13,
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 8,
  },
  disabled: { opacity: 0.5 },
  inputButton: {
    flex: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 16,
  },
  inputText: { fontSize: 14 },
  pill: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 16 },
  headerWeighting: { marginRight: 10 },
  train: { marginTop: 18, marginBottom: 6 }, // apart from the meter above and the reading below
  peak: { textAlign: 'center', fontSize: 12, fontVariant: ['tabular-nums'] },
  peakRow: {
    height: 18,
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
  },
  peakValue: { width: 44, textAlign: 'right' }, // (−120.0 fits)
  reading: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'center',
  },
  // the numbers that change as they are measured: their digits as wide as each other, in a box as wide as the
  // longest ("−100"), right aligned against their unit: nothing around them moves as they change
  // ("Ready": a word, centred: not in the numbers' right-aligned box)
  ready: {
    fontSize: 20,
    fontWeight: '400',
    paddingVertical: 8,
    minWidth: 0,
    textAlign: 'center',
  },
  big: {
    fontSize: 64,
    fontWeight: '200',
    fontVariant: ['tabular-nums'],
    minWidth: 150,
    textAlign: 'right',
  },
  unit: { fontSize: 20, marginLeft: 8 },
  over: {
    textAlign: 'center',
    fontSize: 12,
    marginTop: -4,
    marginBottom: 6,
    fontVariant: ['tabular-nums'],
  },
  stats: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    paddingBottom: 6,
  },
  stat: { fontSize: 16, fontVariant: ['tabular-nums'] },
  statCell: {
    flex: 1,
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'baseline',
  },
  statLabel: { fontSize: 9, letterSpacing: 0.5 }, // much smaller than its value
  statValue: { minWidth: 36, textAlign: 'right' },
  baselineDiff: {
    minWidth: 86,
    textAlign: 'right',
    fontSize: 36,
    fontWeight: '300',
    fontVariant: ['tabular-nums'],
  },
  baseline: {
    textAlign: 'center',
    fontSize: 13,
    fontVariant: ['tabular-nums'],
    paddingBottom: 4,
  },
  compare: {
    textAlign: 'center',
    fontSize: 13,
    paddingHorizontal: 12,
    paddingBottom: 4,
    fontVariant: ['tabular-nums'],
  },
  buttons: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    padding: 12,
  },
  recordButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 22,
  },
  recordText: {
    fontSize: 15,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  recordMark: {
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: '#ff3b30',
  },
  stopMark: { width: 12, height: 12, backgroundColor: '#ffffff' },
  smallButton: { paddingHorizontal: 14, paddingVertical: 10, borderRadius: 18 },
  section: { fontSize: 11, paddingHorizontal: 12, paddingBottom: 6 },
  sectionRow: { flexDirection: 'row', alignItems: 'center' },
  inLibrary: { paddingHorizontal: 12, paddingBottom: 6 },
  inLibraryText: { fontSize: 13, fontWeight: '600' },
  itemBox: { borderBottomWidth: StyleSheet.hairlineWidth, paddingBottom: 8 },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  itemButtons: {
    flexDirection: 'row',
    flexWrap: 'wrap', // (a narrow phone, large text)
    gap: 8,
    paddingHorizontal: 12,
  },
  itemButton: { borderRadius: 6, paddingHorizontal: 12, paddingVertical: 6 },
  itemButtonText: { fontSize: 13 },
  doing: { fontSize: 12, paddingHorizontal: 12, paddingBottom: 6 },
  said: { fontSize: 16, lineHeight: 23 },
  thumb: { width: 48, height: 48, borderRadius: 4 },
  noThumb: { alignItems: 'center', justifyContent: 'center' },
  thumbText: { fontSize: 20 },
  name: { fontSize: 15 },
  detail: { fontSize: 12, marginTop: 2 },
  numbers: { fontVariant: ['tabular-nums'] },
  right: { alignItems: 'flex-end' },
  empty: { textAlign: 'center', padding: 24 },
  dim: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    padding: 24,
  },
  dialog: { borderRadius: 12, padding: 18 },
  dialogTitle: { fontSize: 17, fontWeight: '600', marginBottom: 8 },
  dialogMessage: { marginBottom: 10 },
  fieldLabel: { fontSize: 12, marginTop: 8, marginBottom: 4 },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 16,
  },
  dialogButtons: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 24,
    marginTop: 16,
  },
  dialogButton: { paddingVertical: 4 },
  dialogText: { fontSize: 16 },
  bold: { fontWeight: '600' },
});
