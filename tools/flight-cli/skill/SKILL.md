---
name: splat-flight
description: Plan, check and record a seamless camera loop through a Gaussian splat (.ply) with the `flight` CLI. Use when asked for a fly-through, orbit or loop video of a splat.
---

# Flying a splat

You define a camera path as a line on a top-down map, plus height, look direction and speed, in a `.flight.json`. You check it from numbers, look at cheap point-cloud frames, and only then render. Do not steer by guessing 3D coordinates and looking at screenshots; that is slow and unreliable.

Run commands from `tools/flight-cli` in the `splat-tools` repo as `node bin/flight.mjs <command>` (shown below as `flight`). Add `--json` to any command. The full formats are in `docs/contracts.md`.

## Coordinates

Everything is in flight world: Y up, X right and Z down on the top map. Units are scene units, not metres. Field of view is horizontal degrees. `scene.scale` is the scene's size; thresholds scale with it.

## The loop, cheapest step first

1. **Pack the scene** (once, seconds): `flight pack "/path/scene.ply" --name my-scene`. It writes `out/scenes/my-scene/`.
2. **Read the scene.** `out/scenes/my-scene/scene.md` has bounds, a ground-height grid, overhead cover and a free-space grid. Then open `maps/top.png`, `maps/side-xy.png` and `maps/side-zy.png`. Decide what the subject is and where a camera can fly.
   - `flight look <sceneDir> --at x,z` renders a rough look-around from one point (8 headings). Use it from an open spot to find the subject.
   - `flight probe <sceneDir> --at x,z` gives ground, ceiling and clearance at a point.
   - `flight map <sceneDir> --y lo:hi --tag band` draws a horizontal slab at camera height: free space shows as black.
3. **Write the flight file** (format below). Start simple: an orbit of the subject, or a closed circuit of 6 to 12 points through free space.
4. **Check it**: `flight check <sceneDir> path.flight.json`. Exit 0 means it passed. Each failure gives the stretch (`u`, seconds), how bad, and a suggested change. Edit and re-check until it passes. This costs milliseconds; iterate here, not in the renderer.
5. **Look at it on the map**: `flight map <sceneDir> --path path.flight.json --tag plan`.
6. **Preview** (under a second): `flight preview <sceneDir> path.flight.json --n 12 --tag v1`. Rough point-cloud frames. Black is empty space. Judge framing and whether the subject is in view. Its "no points %" is not the check's void %; the check is the one that decides.
7. **True frames, once**: start a session in the background, `flight session start <sceneDir>` (a Chrome window opens; wait for `ready`), then `flight shots path.flight.json --n 6 --out sheet1.jpg`. The sheet has 6 frames plus the three seam frames. Read it. If something is wrong, go back to step 3; do not nudge and re-render in a loop.
8. **Record and encode**: `flight record path.flight.json` then `flight encode out/renders/<name>/<name>.master.mp4`. Then `flight session stop`.
9. **Verify**: read the `record` result, check the encoded sizes, and look at a few frames of the result. The seam SSIM is judged against its neighbours, not as an absolute number: the loop closes when the last-to-first pair scores about the same as the pairs either side.

Aim to use the true renderer for at most two sheets before recording.

## Flight file

```json
{
  "version": 1,
  "name": "my-loop",
  "duration": 12,
  "fov": 60,
  "track": { "points": [[x, z], [x, z], [x, z]], "closed": true },
  "height": { "mode": "aboveGround", "value": 1.2 },
  "look": { "mode": "ahead", "lead": 0.12, "pitch": -8 },
  "speed": { "mode": "constant" }
}
```

- **track**: points on the top map, joined by a smooth closed curve. Or `{ "circle": { "center": [x, z], "radius": r, "startDeg": 0, "clockwise": false } }`. Space points evenly and avoid sharp corners; speed does not depend on spacing.
- **height**: `aboveGround` (follows the ground under the path) or `absolute` (world Y). Add `"profile": [[s, h], ...]` to vary it along the path; `s` runs 0 to 1 along the track.
- **look**: `ahead` follows the path (`lead` is how far ahead to aim, as a fraction of the track; `pitch` in degrees, negative looks down, and may be a profile `[[s, deg], ...]`). `subject` looks at a fixed `"target": [x, y, z]`. `keys` takes `[{ "s": 0, "target": [x, y, z] }, ...]`.
- **speed**: constant, with optional `"slow": [{ "from": 0.3, "to": 0.45, "factor": 0.5 }]`.
- **emptyBackground**: set `true` only for an isolated object on black (an orbit of one subject), where empty frame around the subject is expected.
- **limits**: overrides for check thresholds. Change one only with a reason you can state.

## What the check tells you

| Check | Meaning | Usual fix |
| --- | --- | --- |
| `collision` | camera inside or too close to something | move the track or change height |
| `void` | too much of the frame is empty, reported for top, middle and bottom thirds | pitch down, lower the camera, or look at a subject |
| `blocked` near | something fills the frame at close range | move away from it |
| `blocked` overhead | the underside of something low fills the top of the frame | pitch down, or do not fly under it |
| `turn`, `accel` | camera swings or speeds up too fast | smooth the track, lengthen the duration |
| `lookFlip` | look target passes too close to the camera | increase `lead` or move the target |
| `seam` | the loop does not join up | closed tracks join by construction; check your keys |

Warnings do not fail the check. Read them anyway.

The check's idea of "empty" comes from the solid splats only. Faint splats (falling water, haze, soft distant background) render but are not solid, so the check can report void where the picture is full. Previews and maps do show them. Confirm with `shots` before fighting a void result there.

`aboveGround` height over rough ground makes the camera bob and fails `accel`; use `absolute` height or raise `height.smooth`.

A person can do all of this in the browser with `flight edit <sceneDir> [path.flight.json]`; it writes the same file.

## What makes a good loop

- One clear subject, kept in frame the whole way.
- Slow. 10 to 14 seconds for a circuit; pans under about 30 degrees per second.
- The camera stays where the capture was dense. Far from the captured area, splats turn to smears; high above a scene shot from the ground looks bad.
- Vary height or distance a little so it is not a flat circle, but keep it gentle.
