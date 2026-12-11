// The Recorder (the menu's Recorder…, a view of its own as Settings): the microphone live — its input chosen at the
// top, the reading big (the Fast level, A or Z weighted, MIN / LEQ / MAX since Reset), the VU meter —, Record and
// Stop. Stopped: named, given an album (the last one offered), saved into the phone's library (recorder.ts), a photo
// offered (its cover there). Under it the recordings made, newest first, with their MAX and LEQ: a tap compares the
// level now with one (its LEQ and MAX), a long press adds a photo. A long press on the reading: the microphone's
// calibration. Closed while recording: stopped and saved under a default name, not lost.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  FlatList,
  Image,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { launchCamera, launchImageLibrary } from 'react-native-image-picker';
import TrackPlayer from 'react-native-track-player';

import { showActions } from './ActionSheet';
import { ViewHeader } from './CuteView';
import { useVUStyle } from './Docked';
import { forgetRows } from './local';
import { ui } from './log';
import { useMeter } from './meter';
import {
  FRAME,
  Input,
  Reading,
  Recording,
  Weighting,
  addPhoto,
  discardRecording,
  encodeFrames,
  liveFrame,
  percentile,
  photoPath,
  recorderAvailable,
  recorderSettings,
  saveRecording,
  startRecording,
  stopRecording,
  unitOf,
  useInputs,
  useLive,
  useRecordings,
} from './recorder';
import { usePalette } from './theme';
import { Segmented } from './ui';
import { VUMeter, VU_STYLES } from './VUMeter';

const WEIGHTINGS: [Weighting, string][] = [
  ['A', 'dB(A)'],
  ['Z', 'dB(Z)'],
];

export const fmt = (v: number | null | undefined) =>
  v === null || v === undefined ? '–' : v.toFixed(1);
export const signed = (v: number) =>
  `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`;
export function duration(s: number) {
  const t = Math.round(s);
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
const today = () =>
  new Date().toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

// Fields asked for: a recording's name and album; the calibration (one, a number)
type Field = { label: string; initial: string; numeric?: boolean };
function Prompt({
  title,
  message,
  fields,
  ok,
  onDone,
}: {
  title: string;
  message?: string;
  fields: Field[];
  ok?: string;
  onDone: (values: string[] | null) => void;
}) {
  const p = usePalette();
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
          <View style={styles.dialogButtons}>
            <Pressable
              hitSlop={8}
              onPress={() => onDone(null)}
              style={styles.dialogButton}
            >
              <Text style={[styles.dialogText, { color: p.dim }]}>
                {fields.length > 1 ? 'Discard' : 'Cancel'}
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

type Stopped = { duration: number; reading: Reading; frames: number[] };

export function RecorderView({ onClose }: { onClose: () => void }) {
  const p = usePalette();
  const { width } = useWindowDimensions();
  const inputs = useInputs();
  const recordings = useRecordings();
  const [inputName, setInputName] = useState('');
  const [weighting, setWeighting] = useState<Weighting>('A');
  const [calibrations, setCalibrations] = useState<Record<string, number>>({});
  const [referenceId, setReferenceId] = useState<string | null>(null);
  const [album, setAlbum] = useState('');
  const [recording, setRecording] = useState(false);
  const [naming, setNaming] = useState<Stopped | null>(null);
  const [calibrating, setCalibrating] = useState(false);
  const [style, setStyle] = useVUStyle();
  const [, redraw] = useState(0);

  useEffect(() => {
    recorderSettings.input().then(setInputName);
    recorderSettings.weighting().then(setWeighting);
    recorderSettings.calibrations().then(setCalibrations);
    recorderSettings.reference().then(setReferenceId);
    recorderSettings.album().then(setAlbum);
  }, []);

  const input = inputs.find(i => i.name === inputName);
  const inputId = input ? input.id : -1;
  const calibration = calibrations[inputName || 'default'] || 0;
  const reference = recordings.find(r => r.id === referenceId) || null;
  const live = useLive(true, inputId, weighting);

  // the reading, and the recording's frames
  const reading = useRef(new Reading());
  const frames = useRef<number[] | null>(null);
  const last = useRef(0);
  useEffect(() => {
    const listener = (db: number) => {
      const now = Date.now();
      const dt = last.current
        ? Math.min(0.25, (now - last.current) / 1000)
        : FRAME;
      last.current = now;
      reading.current.add(db, dt);
      frames.current?.push(db);
    };
    const set = live.listeners.current;
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }, [live.listeners]);
  // the number: 4 times a second, readable
  useEffect(() => {
    const timer = setInterval(() => redraw(n => n + 1), 250);
    return () => clearInterval(timer);
  }, []);

  const reset = useCallback(() => {
    reading.current = new Reading();
    last.current = 0;
  }, []);
  useEffect(reset, [inputId, weighting, reset]);

  const read = useCallback(() => liveFrame(live, weighting), [live, weighting]);
  const meter = useMeter(read, style === 'spectrum' ? 32 : 0, true);

  const pickInput = (name: string) => {
    ui('recorder input', name || 'default');
    setInputName(name);
    recorderSettings.setInput(name);
  };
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

  // what was measured, into the library
  const save = useCallback(
    async (stopped: Stopped, name: string, inAlbum: string) => {
      const { reading: r, frames: levels, duration: length } = stopped;
      const cal = (v: number | null) => (v === null ? null : v + calibration);
      const seconds = r.seconds.map(v => v + calibration);
      const saved = await saveRecording({
        name: name.trim() || `Recording ${when(Date.now())}`,
        album: inAlbum.trim() || today(),
        started: Date.now() - length * 1000,
        duration: length,
        input: live.measuring || inputName || 'Default input',
        weighting,
        calibration,
        frames: encodeFrames(levels),
        seconds,
        leq: cal(r.leq),
        min: cal(r.low),
        max: cal(r.high),
        maxAt: r.highAt,
        l10: percentile(seconds, 10),
        l50: percentile(seconds, 50),
        l90: percentile(seconds, 90),
      });
      forgetRows();
      setAlbum(saved.album);
      return saved;
    },
    [calibration, inputName, live.measuring, weighting],
  );

  const record = async () => {
    if (recording) {
      const length = await stopRecording();
      setRecording(false);
      ui('recorder stop', `${length.toFixed(1)} s`);
      setNaming({
        duration: length,
        reading: reading.current,
        frames: frames.current || [],
      });
      frames.current = null;
      reset();
      return;
    }
    try {
      await TrackPlayer.pause(); // (the music would be measured too)
    } catch {}
    reset();
    frames.current = [];
    await startRecording();
    setRecording(true);
    ui('recorder record', inputName || 'default input');
  };

  // closed while recording: stopped and saved under a default name, not lost
  const closing = useRef<() => void>(() => {});
  closing.current = () => {
    if (!recording) {
      return;
    }
    const stopped = {
      reading: reading.current,
      frames: frames.current || [],
      duration: 0,
    };
    // (the measuring's cleanup may have closed the file first: its length then the reading's)
    stopRecording().then(closed => {
      ui('recorder closed while recording: saved');
      save({ ...stopped, duration: closed || stopped.reading.time }, '', album);
    });
  };
  useEffect(() => () => closing.current(), []);

  const setReference = (id: string | null) => {
    ui('recorder reference', id || 'none');
    setReferenceId(id);
    recorderSettings.setReference(id);
  };

  if (!recorderAvailable) {
    return (
      <View style={[styles.flex, { backgroundColor: p.window }]}>
        <ViewHeader p={p} title="Recorder" onClose={onClose} />
        <Text style={[styles.empty, { color: p.dim }]}>
          The Recorder is not available on this device yet.
        </Text>
      </View>
    );
  }

  const r = reading.current;
  const unit = unitOf(weighting, calibration);
  const now = live.level.current ? r.fast + calibration : null;
  const vuHeight = Math.min(200, width * 0.45);
  const stats: [string, number | null][] = [
    ['MIN', r.low],
    ['LEQ', r.leq],
    ['MAX', r.high],
  ];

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
        <Segmented
          items={WEIGHTINGS}
          value={weighting}
          dark
          compact
          onChange={value => {
            ui('recorder weighting', value);
            setWeighting(value);
            recorderSettings.setWeighting(value);
          }}
        />
      </View>
      <Pressable onLongPress={() => setCalibrating(true)} delayLongPress={600}>
        <View style={styles.reading}>
          <Text style={[styles.big, { color: p.visualText }]}>{fmt(now)}</Text>
          <Text style={[styles.unit, { color: p.accent }]}>{unit}</Text>
        </View>
        <View style={styles.stats}>
          {stats.map(([label, v]) => (
            <Text
              key={label}
              style={[
                styles.stat,
                { color: label === 'MAX' ? p.visualText : p.visualDim },
              ]}
            >
              {label} {fmt(v === null ? null : v + calibration)}
            </Text>
          ))}
        </View>
      </Pressable>
      {reference && now !== null && (
        <Pressable onPress={() => setReference(null)}>
          <Text
            style={[styles.compare, { color: p.visualDim }]}
            numberOfLines={2}
          >
            vs {reference.name}: now {signed(now - (reference.leq ?? 0))} on its
            LEQ
            {r.high !== null && reference.max !== null
              ? `, MAX ${signed(r.high + calibration - reference.max)}`
              : ''}
          </Text>
        </Pressable>
      )}
      {!!live.error && (
        <Text style={[styles.compare, styles.error]}>{live.error}</Text>
      )}
      <VUMeter
        style={style}
        width={width}
        height={vuHeight}
        meter={meter}
        onPress={() =>
          setStyle(
            VU_STYLES[
              (VU_STYLES.findIndex(([k]) => k === style) + 1) % VU_STYLES.length
            ][0],
          )
        }
      />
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
            {recording ? `Stop  ${duration(r.time)}` : 'Record'}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => {
            ui('recorder reset');
            reset();
          }}
          style={[styles.smallButton, { backgroundColor: p.visualSoft }]}
        >
          <Text style={{ color: p.visualText }}>Reset</Text>
        </Pressable>
      </View>
      {recordings.length > 0 && (
        <Text style={[styles.section, { color: p.visualDim }]}>
          RECORDINGS · a tap compares with one
        </Text>
      )}
    </View>
  );

  return (
    <View style={[styles.flex, { backgroundColor: p.window }]}>
      <ViewHeader p={p} title="Recorder" onClose={onClose} />
      <FlatList
        data={recordings}
        keyExtractor={item => item.id}
        ListHeaderComponent={head}
        renderItem={({ item }) => (
          <Pressable
            onPress={() =>
              setReference(item.id === referenceId ? null : item.id)
            }
            onLongPress={() => offerPhoto(item)}
            style={[
              styles.item,
              { borderBottomColor: p.line },
              item.id === referenceId && { backgroundColor: p.alternate },
            ]}
          >
            {item.photos.length ? (
              <Image
                source={{ uri: `file://${photoPath(item, item.photos[0])}` }}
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
              <Text numberOfLines={1} style={[styles.name, { color: p.text }]}>
                {item.id === referenceId ? '◆ ' : ''}
                {item.name}
              </Text>
              <Text numberOfLines={1} style={[styles.detail, { color: p.dim }]}>
                {item.album} · {when(item.started)} · {duration(item.duration)}
              </Text>
            </View>
            <View style={styles.right}>
              <Text style={[styles.name, styles.numbers, { color: p.text }]}>
                MAX {fmt(item.max)}
              </Text>
              <Text style={[styles.detail, styles.numbers, { color: p.dim }]}>
                LEQ {fmt(item.leq)} {unitOf(item.weighting, item.calibration)}
              </Text>
            </View>
          </Pressable>
        )}
      />
      {naming && (
        <Prompt
          title="Save the recording"
          message={`${duration(naming.duration)}, MAX ${fmt(
            naming.reading.high === null
              ? null
              : naming.reading.high + calibration,
          )} ${unit}: into the library's Recordings`}
          fields={[
            { label: 'Name', initial: `Recording ${when(Date.now())}` },
            { label: 'Album', initial: album || today() },
          ]}
          ok="Save"
          onDone={async values => {
            const stopped = naming;
            setNaming(null);
            if (!values) {
              ui('recording discarded');
              await discardRecording();
              return;
            }
            try {
              const saved = await save(stopped, values[0], values[1]);
              offerPhoto(saved, `Saved: ${saved.name}. A photo?`);
            } catch (e: any) {
              ui('recording not saved', e?.message || String(e));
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
              const next = { ...calibrations, [inputName || 'default']: v };
              ui('recorder calibration', `${inputName || 'default'} ${v}`);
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
  inputButton: {
    flex: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 16,
  },
  inputText: { fontSize: 14 },
  reading: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'center',
  },
  big: { fontSize: 72, fontWeight: '200', fontVariant: ['tabular-nums'] },
  unit: { fontSize: 20, marginLeft: 8 },
  stats: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    paddingBottom: 6,
  },
  stat: { fontSize: 15, fontVariant: ['tabular-nums'] },
  compare: {
    textAlign: 'center',
    fontSize: 13,
    paddingHorizontal: 12,
    paddingBottom: 4,
  },
  error: { color: '#ff6b5e' },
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
  recordText: { fontSize: 15, fontWeight: '600' },
  recordMark: {
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: '#ff3b30',
  },
  stopMark: { width: 12, height: 12, backgroundColor: '#ffffff' },
  smallButton: { paddingHorizontal: 14, paddingVertical: 10, borderRadius: 18 },
  section: { fontSize: 11, paddingHorizontal: 12, paddingBottom: 6 },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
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
