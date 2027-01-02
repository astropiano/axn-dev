import type { AudioSegment, TtsOptions, TtsProvider } from "playwright-recast";
import { homedir } from "node:os";
import { ttsCacheDir, voiceKey, type VoiceoverSettings } from "./settings.js";

export interface VoiceLine {
  /** The narration line's resolved voiceover settings (its step's scope). */
  voiceover: VoiceoverSettings;
}

const PROVIDER_PKG: Record<string, string> = {
  openai: "openai",
  elevenlabs: "@elevenlabs/elevenlabs-js",
  polly: "@aws-sdk/client-polly",
};

/** Env var a provider needs; also the preflight rule. */
export const PROVIDER_ENV: Record<string, string> = {
  openai: "OPENAI_API_KEY",
  elevenlabs: "ELEVENLABS_API_KEY",
};

/** Creates the underlying provider for one voice; TTS SDKs are lazy imports —
 *  a video that speaks only through `openai` never needs elevenlabs installed. */
export async function createProvider(v: VoiceoverSettings): Promise<TtsProvider> {
  const cacheDir = v.cache ? ttsCacheDir(homedir()) : undefined;
  switch (v.provider) {
    case "openai": {
      const { OpenAIProvider } = await import("playwright-recast/providers/openai");
      return OpenAIProvider({
        voice: v.voice,
        model: v.model,
        speed: v.speed,
        instructions: v.instructions,
        languageCode: v.language,
        cacheDir,
      });
    }
    case "elevenlabs": {
      const { ElevenLabsProvider } = await import("playwright-recast/providers/elevenlabs");
      return ElevenLabsProvider({ voice: v.voice, model: v.model, languageCode: v.language, cacheDir });
    }
    case "polly": {
      const { PollyProvider } = await import("playwright-recast/providers/polly");
      return PollyProvider({ voice: v.voice, languageCode: v.language, cacheDir });
    }
    default:
      throw new Error(`Unknown voiceover provider '${v.provider}'`);
  }
}

function providerHint(name: string): string {
  const pkg = PROVIDER_PKG[name];
  return pkg ? ` (needs the '${pkg}' package installed)` : "";
}

/**
 * One provider per video from recast's point of view — it calls
 * `synthesize(texts)` once with every line in order. This routing provider
 * splits the batch by each line's resolved voice settings, delegates each
 * group to its own underlying provider and reassembles in order, so a video
 * may change narrator between lines (dialogue, a language switch).
 */
export function routingProvider(lines: VoiceLine[], defaultVoice: VoiceoverSettings, name = "axn-dev-recast"): TtsProvider {
  const providers = new Map<string, Promise<TtsProvider>>();
  const providerFor = (v: VoiceoverSettings): Promise<TtsProvider> => {
    const key = voiceKey(v);
    let p = providers.get(key);
    if (!p) {
      p = createProvider(v).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`voiceover provider '${v.provider}' is unavailable: ${msg}${providerHint(v.provider)}`);
      });
      providers.set(key, p);
    }
    return p;
  };

  return {
    name,
    async synthesize(texts: string[], options?: TtsOptions): Promise<AudioSegment[]> {
      // Partition indices by voice key, preserving order within each group.
      const groups = new Map<string, { v: VoiceoverSettings; idx: number[] }>();
      for (let i = 0; i < texts.length; i++) {
        const v = lines[i]?.voiceover ?? defaultVoice;
        const key = voiceKey(v);
        let g = groups.get(key);
        if (!g) groups.set(key, (g = { v, idx: [] }));
        g.idx.push(i);
      }
      const out: (AudioSegment | undefined)[] = new Array(texts.length);
      for (const g of groups.values()) {
        const p = await providerFor(g.v);
        const segs = await p.synthesize(
          g.idx.map((i) => texts[i]!),
          {
            ...options,
            voice: g.v.voice,
            model: g.v.model,
            languageCode: g.v.language,
            speed: g.v.speed,
          },
        );
        g.idx.forEach((i, j) => (out[i] = segs[j]!));
      }
      return out.map((s, i) => s ?? missing(texts[i]!));
    },
    async isAvailable(): Promise<boolean> {
      const keys = new Set(lines.map((l) => voiceKey(l.voiceover)));
      if (keys.size === 0) keys.add(voiceKey(defaultVoice));
      for (const key of keys) {
        const line = lines.find((l) => voiceKey(l.voiceover) === key) ?? { voiceover: defaultVoice };
        const p = await providerFor(line.voiceover);
        if (!(await p.isAvailable())) return false;
      }
      return true;
    },
    async dispose(): Promise<void> {
      for (const p of providers.values()) await (await p).dispose();
    },
  };
}

function missing(text: string): AudioSegment {
  throw new Error(`voiceover produced no audio for '${text.slice(0, 60)}'`);
}
