// A memo's speech written down (the Recorder's Transcribe): by Whisper on a nearby computer (AG CuteMusic there, with
// control from the LAN allowed: cutemusic/phonetranscribe.py), the memo sent to it over the local network and nowhere
// else. What it is asked is kept in the recording (transcribing): the app closed meanwhile, asked about again when the
// Recorder is next open. Done: synced lines in the recording (transcript), its lyrics in the player (local.ts).

import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

import { Player, players_ } from './follow';
import { ui } from './log';
import { Recording, audioUri, updateRecording } from './recorder';

const LOOK = 2000; // ms between two questions how far it is
const ANSWER = 5000; // ms for an answer

// what is going on with a recording, by its id: said under it
export type Going = { text: string; failed?: boolean };
const going = new Map<string, Going>();
const listeners = new Set<() => void>();
function tell(id: string, now: Going | null) {
  if (now) {
    going.set(id, now);
  } else {
    going.delete(id);
  }
  listeners.forEach(listener => listener());
}
export function useTranscribing(): Map<string, Going> {
  const [, draw] = useState(0);
  useEffect(() => {
    const listener = () => draw(n => n + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return going;
}

async function ask(player: Player, query = ''): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ANSWER);
  try {
    const response = await fetch(
      `${player.address}/player/transcribe${query}`,
      {
        signal: controller.signal,
      },
    );
    return { ...(await response.json()), status: response.status };
  } finally {
    clearTimeout(timer);
  }
}

// The nearby computers that can do it
export async function transcribers(): Promise<Player[]> {
  const able = await Promise.all(
    players_()
      .filter(player => !player.phone && !player.room)
      .map(async player => {
        try {
          return (await ask(player)).ok ? player : null;
        } catch {
          return null; // (not reached, or an older version: no such thing there)
        }
      }),
  );
  return able.filter((player): player is Player => !!player);
}

function send(
  r: Recording,
  player: Player,
  sent: (part: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const extension = r.file.slice(r.file.lastIndexOf('.'));
    request.open(
      'POST',
      `${player.address}/player/transcribe?name=memo${extension}`,
    );
    request.setRequestHeader(
      'Content-Type',
      extension === '.m4a' ? 'audio/mp4' : 'audio/x-wav',
    );
    request.upload.onprogress = (e: any) =>
      e.total > 0 && sent(e.loaded / e.total);
    request.onload = () => {
      let answer: any = {};
      try {
        answer = JSON.parse(request.responseText);
      } catch {}
      if (answer.ok) {
        resolve(answer.id);
      } else {
        reject(new Error(answer.error || `answered ${request.status}`));
      }
    };
    request.onerror = () => reject(new Error('not reached'));
    request.send({ uri: audioUri(r) } as any); // (read from its file as it goes, not into memory)
  });
}

const clock = (s: number) =>
  `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

const watched = new Set<string>();

// Asked how far it is, until it is done
async function watch(r: Recording) {
  const asked = r.transcribing;
  if (!asked || watched.has(r.id)) {
    return;
  }
  watched.add(r.id);
  const failed = async (why: string) => {
    ui('recording not transcribed', `${r.name}: ${why}`);
    await updateRecording(r, { transcribing: undefined }).catch(() => {});
    tell(r.id, { text: `Not transcribed: ${why}`, failed: true });
  };
  try {
    if (!going.has(r.id)) {
      tell(r.id, { text: `Transcribing on ${asked.name}…` });
    }
    while (true) {
      // (JavaScript's timers sleep with the app: on when it is back)
      await new Promise<void>(next => setTimeout(() => next(), LOOK));
      const player = players_().find(p => p.dev === asked.dev);
      if (!player) {
        tell(r.id, { text: `Waiting for ${asked.name}…` });
        continue;
      }
      let job: any;
      try {
        job = await ask(player, `?id=${encodeURIComponent(asked.job)}`);
      } catch {
        tell(r.id, { text: `Waiting for ${asked.name}…` });
        continue;
      }
      if (!job.ok) {
        await failed(
          job.status === 404 ? `${asked.name} started again` : job.error,
        );
        return;
      }
      if (job.state === 'error') {
        await failed(job.error || 'no reason given');
        return;
      }
      if (job.state === 'done') {
        const lines = String(job.lrc || '').trim();
        if (!lines) {
          await failed('no speech heard');
          return;
        }
        await updateRecording(r, {
          transcript: lines,
          transcribing: undefined,
        });
        ui('recording transcribed', `${r.name} on ${asked.name}`);
        tell(r.id, null);
        return;
      }
      tell(r.id, {
        text:
          job.state === 'queued'
            ? `Waiting for its turn on ${asked.name}`
            : job.seconds
            ? `Transcribing on ${asked.name}: ${clock(job.seconds)} of ${clock(
                r.duration,
              )}`
            : job.said || `Transcribing on ${asked.name}…`,
      });
    }
  } catch (e: any) {
    // (the recording deleted meanwhile)
    ui('recording not transcribed', `${r.name}: ${e?.message || e}`);
    tell(r.id, null);
  } finally {
    watched.delete(r.id);
  }
}

export async function transcribe(r: Recording, player: Player) {
  if (r.transcribing || (going.has(r.id) && !going.get(r.id)!.failed)) {
    return;
  }
  ui('recording transcribe', `${r.name} on ${player.name}`);
  try {
    tell(r.id, { text: `Sending to ${player.name}…` });
    const job = await send(r, player, part =>
      tell(r.id, {
        text: `Sending to ${player.name}: ${Math.round(part * 100)} %`,
      }),
    );
    const asked = await updateRecording(r, {
      transcribing: { dev: player.dev, name: player.name, job },
    });
    tell(r.id, { text: `Transcribing on ${player.name}…` });
    watch(asked);
  } catch (e: any) {
    ui('recording not transcribed', `${r.name}: ${e?.message || e}`);
    tell(r.id, { text: `Not transcribed: ${e?.message || e}`, failed: true });
  }
}

// Those asked and not done when the app was last open (the Recorder: as they are listed)
export function resumeTranscribing(recordings: Recording[]) {
  if (AppState.currentState === 'active') {
    recordings.filter(r => r.transcribing).forEach(watch);
  }
}

// The lines without their times: to read, to share
export const plainText = (lrc: string) =>
  lrc
    .split('\n')
    .map(line => line.replace(/^\s*(\[[^\]]*\])+/, '').trim())
    .filter(Boolean)
    .join('\n');
