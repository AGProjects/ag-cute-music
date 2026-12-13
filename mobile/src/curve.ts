// The volume's curve: a slider (the play bar's, the Amp's knob) moves through what is heard evenly, not through
// the gain. The phone's player: the gain is the position cubed (as the desktop's, player.py). A Sonos room: its
// volume (0..100) the position squared (as the desktop's room_level): a room is loud early on its own scale, its
// whole useful range was in the slider's first tenth.

const clamp = (value: number) => Math.max(0, Math.min(1, value));

export const gain = (position: number) => clamp(position) ** 3;
export const roomLevel = (position: number) =>
  Math.round(100 * clamp(position) ** 2);
export const roomPosition = (level: number) =>
  Math.sqrt(Math.max(0, Math.min(100, level)) / 100);
