# A powered subwoofer on the Sonos Connect (no Sonos Sub)

Status: notes for later (Dec 2026). The setup: a Play:1 stereo pair (Bedroom), a Connect Gen 2 (Living Room) with
analog RCA line-out, an external powered subwoofer. A Sonos Sub would give a real crossover (the Play:1s high-passed,
levels in the app); not available, so improvised with the Connect.

## Why

The Play:1 is a two-way speaker: a 3.5" aluminium woofer and a 0.75" dome tweeter, each with its own class-D amp
(bi-amped, the crossover in DSP; the board's amp reportedly a TI TPA3116, as in IKEA's Symfonisk). Its DSP boosts
the bass to the woofer's excursion limit and eases it off at high volume, Loudness adds bass at low volume, Trueplay
corrects the room. Below roughly 60-80 Hz it implies the bass more than it makes it.

## Wiring

- Connect line-out (RCA L/R) -> the sub's line inputs (both channels; else a stereo-to-mono Y cable). The sub's
  amplified outputs, if any, unused.
- Sonos app -> Living Room (the Connect) -> Line-Out Level: Variable (the sub follows the group's volume; its own
  gain sets the balance once).
- The Connect grouped with Bedroom when playing there (AG CuteMusic: Output device -> Sonos -> Also play on, or All
  rooms). Sonos keeps the group in sync: the Connect's output is in time with the Play:1s.
- The Connect has to sit by the sub (the cable), the sub near the pair (within a few metres): Bedroom and the
  Connect in the same room.

## A pseudo 2.1 (Sonos does not high-pass the Play:1s)

1. Bedroom's EQ: Bass -3 to -6. The Play:1s stop pushing their woofers into the deep bass: cleaner mids, more
   headroom. The half of a real Sub setup that can be had here.
2. Bedroom: Loudness off (its bass boost at low volume is the sub's job now).
3. Living Room's EQ flat: the line-out a clean full-range feed for the sub's own low-pass.
4. The sub's low-pass: 80-90 Hz to start; ~100 Hz when Bedroom's bass is turned down a lot.
5. The sub's own DSP extras (room EQ, "enhancers") off: Sonos has no per-room delay to make up for their latency.

## Tuning by ear (a steady bass line, or pink noise)

- Gain: from too low up until the bass is full; stop before the sub can be located (locatable = too loud, or the
  low-pass too high).
- Phase: 0 vs 180 (or the knob): the fuller bass at the seat.
- Placement ("sub crawl"): the sub at the listening spot, bass playing, walk the room; where it sounds best is where
  the sub goes.

## Limits

- No real crossover on the Play:1s: they still play their low end; the sub adds under them.
- While the Connect plays its group, its line-in is not free for anything else.
- Its line-out is only as good as the Connect's DAC (fine for a sub).

## Possible in AG CuteMusic

A room's companion Connect as its "sub": choosing Bedroom always joins the Living Room Connect to it (Sonos group),
listed as "Bedroom + Sub" in the output menus, desktop and phone (sonos.py group(), sonos.ts groupRoom()); the
Connect then left out of the rooms listed on their own. Not done.
