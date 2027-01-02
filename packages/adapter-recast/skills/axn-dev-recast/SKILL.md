---
name: axn-dev-recast
description: Narrated demo videos from axn-dev flow <video> evidence via playwright-recast — <recast-narrate> markers in flows, <recast-settings> voice/render options, and the `axn-dev recast` render command.
---

# axn-dev recast — narrated demo videos

Turns `<video>` evidence into polished narrated videos using
[playwright-recast](https://github.com/ThePatriczek/playwright-recast): speed-up
of idle stretches, subtitles, TTS voiceover (OpenAI / ElevenLabs / Polly),
click ripples, URL bar, burned-in or embedded subtitles. Optional plugin —
flows work unchanged without it.

## In a flow

The extension claims the `recast` prefix. Elements inside a `<video>` that
records a **trace** (`trace="true"` — the markers live in the zip):

```xml
<flow name="demo">
  <recast-settings voiceover.provider="openai" voiceover.voice="nova" speed.idle="3"/>
  <steps>
    <video name="walkthrough" trace="true">
      <recast-settings output="dist/videos/{flow}/{video}.mp4"/>
      <step src="steps/login.ts">
        <recast-narrate>We sign in as the demo user.</recast-narrate>
      </step>
      <step src="steps/save.ts">
        <recast-narrate hidden="true">Internal note, not a subtitle.</recast-narrate>
        <recast-wait-for-narration/>
      </step>
    </video>
  </steps>
</flow>
```

| Element | Effect |
|---|---|
| `<recast-narrate>text</recast-narrate>` | Spoken + subtitled narration starting at the step (`hidden="true"` keeps it out of subtitles). Needs an adapter that writes trace markers (`mark`). |
| `<recast-wait-for-narration/>` | The video holds the last frame until the narration's audio finishes. |
| `<recast-highlight box="x,y,w,h" [color] [opacity] [duration=narration] [swipe]/>` | Text-highlight overlay at a viewport-pixel box. |
| `<recast-show-url [url] [duration]/>` | URL-bar marker for this step. |
| `<recast-settings …/>` | Settings at flow, video or step scope (dotted attrs, `${VAR:-default}` allowed). |

A `<video>` opts in by containing at least one `recast-*` element — put an
empty `<recast-settings/>` on it when only defaults apply.

## Settings (section `recast`)

Resolve per `--set recast.<key>=v` > `AXN_RECAST__<KEY>` > step > containers >
flow > `recast:` in `~/.axn-dev` or `<gitroot>/.axn-dev/config.yaml` > defaults.

| Key | Values | Scope |
|---|---|---|
| `render` | `manual` (default) renders only via `axn-dev recast`; `after-flow` renders when the recording stops | flow, video |
| `output` | Stable copy target; `{flow}` `{video}` `{scenario}` `{date}` placeholders, relative to the git root | flow, video |
| `voiceover.provider` | `openai` \| `elevenlabs` \| `polly` \| `none` (default) | all |
| `voiceover.voice` / `.model` / `.speed` / `.instructions` / `.language` | per provider; a line's step scope wins, so a video may change narrator | all |
| `voiceover.normalize` | loudness normalization (default true) | all |
| `voiceover.cache` | TTS disk cache at `~/.axn-dev/cache/recast-tts` (default true) | flow, video |
| `speed.idle` | idle-stretch speed multiplier (default 1) | flow, video |
| `render-options.format` / `.resolution` / `.embedSubtitles` / `.burnSubtitles` | `mp4`/`webm`, `720p`–`4k`, soft vs burned subtitle track | flow, video |
| `cursorOverlay` / `clickEffect` / `urlBar` | drawn overlays, default off | flow, video |

Secrets stay in the environment: `OPENAI_API_KEY`, `ELEVENLABS_API_KEY`.
TTS SDKs are lazy — install `openai`, `@elevenlabs/elevenlabs-js` or
`@aws-sdk/client-polly` only for the provider you use. Rendering needs
`ffmpeg` on `PATH` (`burnSubtitles` additionally needs its `ass` filter).

## Render command

```
axn-dev recast <evidence-dir | video.zip | report.json> [--video <name>] [--out <path>] [--set recast.<key>=<value>]
```

Pairs `name.zip` + `name.webm` (+ `name.srt`, + `name.recast.json` sidecar the
extension wrote) under the target and renders `name.recast.<format>` beside
them — re-renderable any number of times without re-running the flow.
`--out` copies to a stable path with the same placeholders as `output`.

## Notes

- Subtitles/speech: narrate markers win when present; else the `.srt`
  step-description captions; else narration markers found in the trace.
- A render failure is a warning (observe extension) — it never fails the flow.
- Very short or nearly-blank recordings can hit playwright-recast's
  blank lead-in trim; record real content or set `speed.idle`.
- Step extensions run in adapter flows today — browser flows (`runner="pw"`)
  record evidence only; render it afterwards with `axn-dev recast`.
