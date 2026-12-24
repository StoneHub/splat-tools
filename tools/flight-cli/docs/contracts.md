# Contracts

The formats and function signatures that the parts of the Flight CLI agree on. Change one here first, then in code.

## Flight world

Every coordinate in this tool is in **flight world**: Y up, the frame the viewer renders in.

A standard 3D Gaussian splat `.ply` is Y down. Flight world is that file rotated 180 degrees about Z:
`x = -ply.x, y = -ply.y, z = ply.z`. This is stored as `transform.flip` in `scene.json` (`[-1, -1, 1]` by default; `flight pack --flip 1,1,1` for a file that is already Y up). `flight info` compares the viewer's bounding box with the pack's bounds and warns if they disagree.

Units are scene units. Nothing assumes metres. `scene.scale` (the larger of the X and Z extents of the robust bounds) is the reference length; distance thresholds are fractions of it unless `unitsPerMeter` is set.

Field of view is **horizontal**, in degrees.

## Scene pack

`flight pack <splat>` writes a directory, by default `out/scenes/<name>/`:

| File | Contents |
| --- | --- |
| `scene.json` | metadata, below |
| `points.bin` | 16 bytes per point: float32 x, y, z (flight world, little endian), then uint8 r, g, b, opacity. The first `kept` points are the solid splats (opacity byte 64 and up). After them come fainter splats for display only (opacity byte 1 to 63), thinned to a budget: water, haze and soft foliage that render but are not solid. `display.points` is the total |
| `occ.bin` | float32 per voxel: summed opacity of the splats whose 1-sigma box overlaps it (a smooth wall made of a few large splats is solid, not only where their centres fall). Index `(iz * ny + iy) * nx + ix` |
| `ground.bin` | float32 height map, `iz * nx + ix`, NaN where there is no ground |
| `scene.md` | the text summary an agent reads first |
| `maps/top.png`, `maps/side-xy.png`, `maps/side-zy.png` | labelled maps |

```jsonc
// scene.json
{
  "version": 1,
  "name": "belle-view-falls",
  "source": "/abs/path/to/scene.ply",
  "splats": 4831054,                 // in the file
  "kept": 1043319,                   // after the opacity and size filter
  "transform": { "flip": [-1, -1, 1] },
  "bounds": [[-8.2, 4.9], [-3.5, 0.6], [-7.2, 5.2]],   // robust (0.5 to 99.5 percentile) per axis
  "scale": 13.1,                     // max(x extent, z extent) of bounds
  "unitsPerMeter": null,             // set when the real scale is known
  "grid": { "lo": [-12, -7, -11], "vox": 0.125, "dims": [160, 88, 160] },
  "occThreshold": 1.5,               // a voxel is solid at occ >= this
  "ground": { "lo": [-12, -11], "cell": 0.125, "dims": [160, 160] },   // lo is [x, z]
  "filter": { "opacityMin": 0.25, "scaleMax": 1.3 },   // which splats count as solid (occupancy, ground)
  "display": { "opacityMin": 0.02, "stride": 8, "points": 1250968 },   // what points.bin holds for maps and previews
  "landmarks": [{ "name": "arch", "p": [0.2, -0.6, 3.4], "note": "concrete arch under the deck" }],
  "files": { "points": "points.bin", "occ": "occ.bin", "ground": "ground.bin" }
}
```

### Scene API

`src/scene/scene.mjs` (pure, runs in Node and the browser) turns the buffers into queries. `src/pack/load.mjs` exports `loadScene(sceneDir)`, which reads the files and returns the same object.

```js
scene.meta, scene.scale, scene.vox, scene.lo, scene.hi, scene.dims, scene.points
scene.solidAt(x, y, z)            // boolean
scene.occAt(x, y, z)              // occupancy value, -1 outside the grid
scene.groundAt(x, z)              // ground height; never NaN
scene.clearance([x, y, z])        // distance to the nearest solid voxel, 0 inside one
scene.raycast(p, dir, maxDist)    // distance to the first solid voxel, Infinity for void
scene.ceilingAbove(x, y, z)       // Y of the first solid above, or Infinity
scene.floorBelow(x, y, z)         // Y of the first solid below, or -Infinity
```

`test/fixtures/synthetic.mjs` builds a small scene in memory (ground, a box, an overhead deck) for tests.

## Flight file

`*.flight.json` describes a flight. It is data, never code.

```jsonc
{
  "version": 1,
  "name": "falls-circuit",          // optional
  "duration": 12,                    // seconds
  "fps": 30,                         // default 30
  "size": [1600, 1000],              // default
  "fov": 60,                         // horizontal degrees; a number, or a profile [[s, fov], ...]

  // The line drawn on the top-down map. Either points (x, z) or a circle.
  "track": { "points": [[-3.8, -2.8], [-3.1, -1.7], [-2.3, -0.9]], "closed": true },
  // "track": { "circle": { "center": [0, 0], "radius": 7.2, "startDeg": 0, "clockwise": false } },

  // Camera height. aboveGround adds to the ground under the path (smoothed along it); absolute is world Y.
  "height": { "mode": "aboveGround", "value": 1.2, "profile": [[0.0, 1.2], [0.5, 2.0]] },

  // Where the camera looks.
  "look": { "mode": "ahead", "lead": 0.12, "pitch": -8, "pan": 0 },
  // "look": { "mode": "subject", "target": [0, 0.25, 0] },
  // "look": { "mode": "keys", "keys": [{ "s": 0, "target": [x, y, z] }, { "s": 0.4, "target": [x, y, z] }] },

  "speed": { "mode": "constant", "slow": [{ "from": 0.3, "to": 0.45, "factor": 0.5 }] },

  "emptyBackground": false,          // true for an isolated object on black (an orbit of one subject):
                                     // empty frame around the subject is expected, so only "almost nothing in frame" fails
  "limits": { }                      // optional overrides of the check thresholds
}
```

- `s` is a position along the path as a fraction of its length, in [0, 1). Length is measured along the map line (X and Z), not the 3D path. `u` is a fraction of the duration, in [0, 1). With constant speed and no slow zones, `s == u`.
- A closed track through points is a periodic smooth spline, re-parametrised by arc length, so point spacing does not affect speed.
- `height.profile` and `fov` profiles are periodic and smooth. `profile` overrides `value` when present.
- `look.ahead`: aim at the path position `lead` further along (a fraction of path length), turn by `pan` degrees about the vertical, then tilt by `pitch` degrees (negative looks down). `pitch` and `pan` may each be a profile `[[s, degrees], ...]`.
- `look.pan` (default 0): positive turns the view to the right of the direction of travel (clockwise seen on the top map), negative to the left. Range -360..360, so a profile can pass through 180 without wrapping; a profile is periodic, so it must come back to its starting value (a camera that spins a whole turn relative to its travel needs `keys`). Pan is added to the lead heading, so on a clockwise circle the camera faces the centre at `pan` = 90 - 180 x `lead` (negated on a counter-clockwise one).
- `track.circle`: angle 0 is +X and 90 is +Z; `clockwise` is as seen on the top map (X right, Z down).
- `height.smooth` (default 0.03, a fraction of track length) sets how much the ground under the path is smoothed.
- Unknown fields are errors, except top-level keys starting with `_` (notes).
- `speed.slow`: over `from..to` (in `s`) the camera moves at `factor` times the base speed, eased in and out; the rest speeds up so the total stays `duration`.
- Only closed tracks are supported in version 1. They loop by construction.

### Compiler

`src/path/compile.mjs` is pure (no Node imports, so the editor can run it). `src/path/load.mjs` exports `loadFlight(file)`, which reads, validates and throws a readable message.

```js
validateFlight(obj)                 // -> { ok, errors: [string] }
compileFlight(flight, scene)        // -> compiled
// compiled = { name, duration, fps, frames, size: [w, h], aspect, length,
//              pose(u),            // u in [0, 1) (wraps) -> { p: [x,y,z], t: [x,y,z], fov }
//              sAt(u),             // path fraction at time fraction u
//              poses(),            // one pose per frame, frames = round(duration * fps)
//              poseAtS(s), flight, limits,    // pose at a path fraction; the normalised flight; its limits
//              variant(patch) }    // the same flight compiled again with top-level fields replaced
```

`pose(0)` equals `pose(1)` exactly. `p` is the camera position, `t` a point it looks at.

## Check report

`flight check <sceneDir> <file> --json` prints this and exits 0 when `ok`, 1 when not:

```jsonc
{
  "ok": false,
  "scene": "belle-view-falls", "flight": "falls-circuit",
  "duration": 12, "frames": 360, "length": 31.4,
  "limits": { "clearanceMin": 0.26, "voidMax": 30, "...": 0 },     // resolved thresholds, in scene units
  "summary": { "minClearance": 0.11, "maxVoid": 62, "maxTurnRate": 38, "seamRatio": 1.0 },
  "failures": [
    { "check": "void", "uFrom": 0.21, "uTo": 0.44, "seconds": 2.8, "worst": 62,
      "message": "62% of the top third of the frame is empty for 2.8 s",
      "suggestion": "pitch down about 9 degrees over s 0.20..0.45, or lower the camera" }
  ],
  "warnings": [],
  "samples": [{ "u": 0, "s": 0, "p": [0, 0, 0], "clear": 1.2, "void": { "all": 4, "top": 11, "mid": 0, "bottom": 0 }, "near": 0, "speed": 2.6, "turnRate": 12 }]
}
```

Checks: `collision`, `void`, `blocked` (`kind: "near"` or `"overhead"`: the underside of something low filling the top of the frame), `turn`, `accel`, `lookFlip`, `seam`. `bounds` (camera outside the occupancy grid, where nothing is known) is a warning only. With `emptyBackground` (on the flight, or in the `limits` argument for a bare pose function) the thirds are not judged for void and the whole-frame limit is `voidEmptyMax` (85 %); the report carries a top-level `emptyBackground`. Failures and warnings also carry `sFrom`, `sTo`, `worstAt`, `band` and a machine-readable `fix`: `pitchDelta` or `heightDelta` (void, blocked), `move` (collision), `duration` (turn, accel: an estimate), `lead` (turn, lookFlip), `heightSmooth` and `cause` (accel: `height`, `bend` or `speed`). `lead` and `heightSmooth` appear only when trying them cleared the stretch. The defaults for every limit are in the table at the top of `src/check/check.mjs`. An invalid flight file gives `{ ok: false, error, errors }` and exit 1.

The view checks use the occupancy grid, which holds only the splats that passed the opacity filter. Faint background splats are not in it, so `void` can over-report on scenes with a soft distant background; `flight shots` is the ground truth. `src/check/check.mjs` exports `checkFlight(compiled, scene, limits?) -> report`; it takes anything with `pose(u)`, `duration` and `fps`.

## Renderer

The renderer takes a scene and a list of poses and returns numbered frames. It knows nothing about tracks or checks.

- `flight session start <sceneDir|splat|url> [--source f] [--renderer webgl|webgpu] [--sog] [--headless]` loads the splat once in a headed Chrome window and listens on `127.0.0.1` (`FLIGHT_PORT`, default 4392). Other render commands talk to it. WebGL is the default because it is bit-exact; WebGPU is faster on very large scenes but slightly noisy. The `.ply` is loaded directly; `--sog` converts once to a smaller, lossy `.sog`.
- `shots` and `record` compile a flight against the session's scene pack, or `--scene <dir>` when the session was started on a bare splat.
- A pose is `{ "p": [x, y, z], "t": [x, y, z], "fov": 60 }`.
- `flight record` writes `frames/f-00000.png ...`, `<name>.master.mp4` and `record.json`; it resumes after a crash, and refuses to resume into a directory holding a different recording unless `--fresh`. `--ss 2` renders at twice the size and downscales.
- `flight encode` writes `<name>.mp4` (H.264), `<name>.webm` (VP9) and `<name>.jpg`, each video under `--max-kb` (default 3900), at the master's own size unless `--size` is given.

## Editor

`flight edit <sceneDir> [path.flight.json] [--port 4393] [--no-open]` serves the map editor on 127.0.0.1 (`editor/` is the page, `src/editor/` the server). The page runs the same `compileFlight` and `checkFlight` as the CLI, in a worker, so its verdict is the CLI's verdict. It saves only to the one flight file it was opened on, keeps unknown fields, and starts the render session on demand for true frames and recording.

## Studio

`flight studio <sceneDir> [path.flight.json] [--port 4394] [--no-open]` is the second editor: fly the path by hand in the live splat, then tune it on a timeline. It is the same server as `flight edit` (`src/editor/server.mjs`, started with `page: 'studio'`) with the page in `studio/`. The studio page may import the first editor's modules (`/editor/*.mjs`) and the pure engine modules (`/src/...`). The first editor (`editor/`, `flight edit`) stays as it is.

Extra routes the server gives the studio: `/studio/*` (the page's files), `/viewer/*` (the `@playcanvas/supersplat-viewer` bundle), `/content/<file>` (the scene's source splat, with Range), and `GET /api/state` carries `splat: { url, flip, bytes, problem }` (`url` is null and `problem` says why when the source splat is missing).

### Hand-flown recording to flight: `src/path/fit.mjs` (pure)

```js
fitFlight(samples, scene, options?) -> { flight, stats }
// samples: [{ t, p: [x, y, z], d: [dx, dy, dz] }, ...]   t in seconds (increasing), p the camera position,
//          d the look direction (any length), flight world. Any rate from about 10 Hz up; pauses are allowed.
// options: { name, fov = 60, fps, size, duration, smooth = 0.5 (0 keeps every wobble, 1 irons out the most),
//            maxPoints = 24, base }      base: a flight whose other fields (limits, emptyBackground, _notes) are kept
// samples may also be { samples: [...] }.
// flight:  a valid version-1 flight. track.points (closed, at most maxPoints, held to 4..64),
//          height { mode: "absolute", value | profile }, speed constant, and the simplest look that explains the recording:
//            the view follows the travel      -> { mode: "ahead", lead, pitch }           (no pan)
//            one point was watched throughout -> { mode: "subject", target }
//            otherwise                        -> { mode: "ahead", lead, pitch, pan }      (pitch and pan as profiles)
//            the view spins a whole turn relative to the travel -> { mode: "keys", keys }
//          duration: options.duration, else the moving time of the used samples, stretched over any stretch the fit
//          had to invent to close the loop, rounded to 0.5 s and held to 4..120 s. It is never lengthened to pass the check.
// stats:   { samples, used, flownSeconds, length, closeGap, points, look: "ahead" | "subject" | "pan" | "keys",
//            maxTrackError, rmsTrackError, maxLookError, notes: [string] }
//          closeGap: distance between the first and last used positions (the stretch the fit had to invent);
//          errors compare the fitted flight with the smoothed recording (scene units, degrees).
// throws an Error with one plain sentence when the recording cannot make a loop: too few samples, it never left
// one spot, or too little of a loop was flown to close it (a straight line).
```

```js
flightFromShots(shots, scene, options?) -> { flight, stats }      // a loop through a few placed views, in order
// shots:   [{ p: [x, y, z], d: [dx, dy, dz], fov? }, ...] or { shots: [...] }; three or more
// options: { name, fov = 60, fps, size, duration, base }
// flight:  track.points = the views' (x, z); height one value when the views are level, else a handle at each view;
//          the simplest look that reproduces each view at its own position (ahead, subject, ahead with pan, keys);
//          duration: options.duration, else the shortest at which turn and accel stay at 60 % of the check limits,
//          in 0.5 s steps, held to 10..60 s.
// stats:   { shots, length, look, shotS: [s of each view on the track], maxLookError, notes }
// At shotS[i] the camera is at view i's p and looks along its d within 1 degree (up to 3 for a plain "ahead" loop, with a note).
// A view on the same map spot as the previous one is left out, with a note. Throws one plain sentence for fewer than
// three usable views or views all in one place.
```

`flight fit <sceneDir> <samples.json> [--out f.flight.json] [--base f.flight.json] [--name n] [--fov 60] [--duration s] [--smooth 0.5] [--json]` is the same function for agents and tests. `samples.json` is the array above, or `{ "samples": [...] }`. With `--shots` the file is a list of views and `flightFromShots` is used.

### Live monitor: `studio/monitor.mjs`

The real splat, rendered live in the page by the same viewer the recorder uses, in a same-origin iframe (`studio/monitor.html`).

```js
const monitor = createMonitor({ el, splat: { url, flip }, aspect });      // el: the element it fills
monitor.ready                  // Promise<{ loadMs, splats, renderer }>; rejects with a plain message
monitor.status                 // 'loading' | 'ready' | 'error'
monitor.on('progress' | 'ready' | 'error' | 'frame', fn)                  // progress: 0..100
monitor.setPose({ p, t, fov }) // flight world, fov horizontal degrees; draws on the next frame; cheap to call every frame
monitor.pose                   // the last pose set (null before the first)
monitor.setAspect(w / h)       // the picture is letterboxed to the flight's shape inside el
monitor.stats()                // { fps (over the last second of drawing), pixelRatio, canvas: [w, h] }
monitor.capture({ width })     // Promise<Blob> (JPEG) of the current pose, for thumbnails and agents
monitor.dispose()
```

It draws only when the pose or size changes (an idle page uses no GPU). It keeps at least 30 frames a second while the camera moves on a 5M-splat scene on a retina display, by capping the pixel ratio; the splat order may lag the camera by a few frames, which is fine for a monitor. It never changes what `flight record` produces.

### Flying: `studio/fly.mjs` and `studio/flycore.mjs`

```js
// flycore.mjs (pure, unit tested)
flyStep(state, input, dt, scene, opts) -> state
// state: { p: [x,y,z], yaw, pitch, v: [x,y,z] }     yaw: heading in degrees, 0 = -Z (up on the top map), 90 = +X; pitch: + up
// input: { move: [right, up, forward] each -1..1, look: [yawRate, pitchRate] deg/s, boost: 0..1 }
// opts:  { speed (units/s), margin (keep this far from solid; 0 = no collision), accel }
poseOf(state, fov) -> { p, t, fov }          dirOf(state) -> [dx, dy, dz]

// fly.mjs (keyboard, mouse, gamepad)
const fly = createFly({ monitor, scene, input: el, fov: () => number });
fly.start(pose?)               // take the monitor's camera, from this pose (default: the monitor's current pose)
fly.stop()                     fly.active
fly.speed                      // units per second; fly.setSpeed(v). Default 0.08 x scene.scale
fly.collide                    // boolean, default true: do not pass through solid
fly.state                      // the flycore state
fly.record.start()             fly.record.stop() -> samples (the fitFlight input)      fly.record.active
fly.on('state' | 'pose' | 'closed', fn)     // closed: while recording, the camera came back to where the recording began
```

Keys: W A S D move, E and Q (or Space and C) up and down, arrow keys or mouse drag look, Shift faster, wheel changes speed. Gamepad (standard mapping): left stick moves, right stick looks, right and left triggers go up and down, A starts and stops recording.

### Studio page: one command layer

Every action in the studio is a command in `studio/commands.mjs`: `{ name, title, description, inputSchema, readOnly, run(args) -> result }`. Buttons, keyboard shortcuts, `window.flightStudio.run(name, args)` and WebMCP all call the same commands; nothing is reachable only by a pointer. `studio/webmcp.mjs` registers each command with `document.modelContext.registerTool` when the browser has it (Chrome only today). Commands return JSON an agent can act on: `get_scene`, `get_flight`, `set_flight`, `check_flight`, `seek`, `play`, `pause`, `get_view` (a small JPEG of the monitor as a data URL), `fit_path` (camera samples in, flight out), `apply_fix`, `undo`, `redo`, `export_video`, `export_status`.

## Commands

Each `src/<area>/cli.mjs` exports `commands = { name: async (argv) => exitCode }`. `bin/flight.mjs` dispatches. Use `parseArgs` and `emit` from `src/util/args.mjs`; every command accepts `--json`. Contact sheets come from `contactSheet` in `src/util/sheet.mjs`.
