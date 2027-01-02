import { recastExtension } from "./extension.js";
import { RecastCommand } from "./command.js";

/** Step extensions, by manifest name. */
export const stepExtensions = { recast: recastExtension() };

/** Plugin commands, by manifest name. */
export const commands = [new RecastCommand()];

export { recastExtension, RecastCommand };
export { renderVideo, videosInDir, stageDirFor, expandOutputTemplate } from "./render.js";
export type { RenderJob, RenderResult, RecastSidecar } from "./render.js";
export { recastSettings, voiceoverOf, SETTINGS_SCHEMA, SECTION } from "./settings.js";
export type { RecastSettings, VoiceoverSettings } from "./settings.js";
export { routingProvider, createProvider } from "./voiceover.js";
