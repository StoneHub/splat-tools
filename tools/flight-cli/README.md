# Flight CLI

The command-line half of [`/flight`](https://tools.monroes.space/flight), formerly the `splat-flight` repo. The website draws and flies a path in the browser; this renders every frame and encodes a finished loop. Both use the same `.flight.json`.

Draw a camera path through a Gaussian splat on a map, check it from numbers, and record a seamless loop video.

Flying a camera in 3D by hand is hard, for people and for AI agents. This tool replaces it with a flat representation: a line on a top-down map, a height above the ground, a look direction and a speed. The same file is written by the map editor and by agents, and the same checks judge both.

## Requirements

Node 20.19 or newer, ffmpeg, and Google Chrome. Developed on macOS.

```sh
npm install              # from the splat-tools root
cd tools/flight-cli      # run every command below from here
node bin/flight.mjs help
```

## Quick start

```sh
flight pack "/path/to/scene.ply" --name my-scene        # maps, occupancy, ground height, scene.md
flight edit out/scenes/my-scene                          # draw the path on a map; check, preview and record from the page
flight check out/scenes/my-scene my-loop.flight.json     # collisions, empty frame, jerky motion, seam
flight preview out/scenes/my-scene my-loop.flight.json   # rough point-cloud frames, under a second

flight session start out/scenes/my-scene &               # loads the splat in a Chrome window
flight shots my-loop.flight.json                         # a few true frames plus the seam
flight record my-loop.flight.json                        # every frame, then a master video
flight encode out/renders/my-loop/my-loop.master.mp4     # MP4 + WebM + poster under 3.9 MB
flight session stop
```

(`flight` here is `node bin/flight.mjs`, or run `npm link` once.)

## Parts

| Directory | Job |
| --- | --- |
| `src/pack` | Stream a `.ply` into a scene pack: point cache, occupancy voxels, ground height map, labelled maps and a text summary |
| `src/scene` | Queries over a pack: solid or free, ground height, clearance, ray casts |
| `src/path` | The `.flight.json` format and its compiler to per-frame camera poses |
| `src/check` | Rejects bad paths from numbers: collision, void in frame, blocked view, jerky motion, seam |
| `src/preview` | Rough frames from the point cache, no GPU |
| `src/render` | The true renderer: a PlayCanvas SuperSplat viewer page in a long-lived Chrome session |
| `src/encode` | MP4 (H.264), WebM (VP9) and a JPEG poster under a size budget |
| `editor`, `src/editor` | The map editor: a top-down map with a ceiling cut, a height strip, live checks, rough preview, true frames and recording |
| `skill/SKILL.md` | How an AI agent uses the tool |

`docs/contracts.md` has the file formats and function signatures.

## Tests

```sh
npm test
```

The tests use a small synthetic scene. The studio page tests run in headless Chrome when it is installed; set `FLIGHT_NO_BROWSER=1` to skip them.

## Hosted Flight Studio

[Open Flight Studio](https://splat-flight.monroesawesome.workers.dev/) with Belle View Bridge. Path edits autosave in the browser; **Download path** saves a portable copy and **Open path** reopens it for the Bridge. **Export** records the browser's camera playback into WebM or MP4, depending on the browser. This is real-time capture, not the CLI's frame-by-frame export.

The hosted beta edits the bundled scene. To use your own scene today, use the local `flight pack` and `flight studio` commands.

To rebuild the static site from a matching Bridge pack in `out/scenes/belle-view-bridge`:

```sh
curl -fL https://assets.monroes.space/splat-assets/places/belle-view-bridge/scene.sog -o /tmp/flight-bridge.sog
site_dir=$(node web/build.mjs /tmp/flight-bridge.sog)
wrangler deploy --assets "$site_dir"
```

The build unpacks the already-public SOG into static textures and omits the local filesystem path from the scene manifest. It does not deploy the CLI, a Node server, or local flight drafts.
