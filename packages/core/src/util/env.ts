/**
 * Layered env merging with unset support.
 *
 * Env declarations (flow `<env>`, scenario `env:` in axn-dev.yaml, command
 * overrides) are carried as two parallel shapes: a `Record<string, string>`
 * of set-values plus an `unset` name list. `mergeEnv` folds layers in order —
 * later layers see earlier deletions already applied, so an outer layer can
 * re-set a var an inner layer unset (and vice versa).
 */

/** One env layer: values to set plus names to remove. */
export interface EnvLayer {
  env?: Record<string, string | undefined> | null;
  /** Names deleted from the accumulated env after this layer's sets apply. */
  unset?: readonly string[] | null;
}

/**
 * Merge `base` (typically process.env) with ordered override layers into a
 * plain `Record<string, string>`: every layer assigns its `env` entries, then
 * deletes its `unset` names. `undefined` values are skipped, never assigned.
 */
export function mergeEnv(
  base: Record<string, string | undefined>,
  ...layers: (EnvLayer | undefined | null)[]
): Record<string, string> {
  const out: Record<string, string> = {};
  const apply = (layer: EnvLayer | undefined | null) => {
    if (!layer) return;
    for (const [k, v] of Object.entries(layer.env ?? {})) {
      if (v !== undefined) out[k] = v;
    }
    for (const k of layer.unset ?? []) delete out[k];
  };
  apply({ env: base });
  for (const layer of layers) apply(layer);
  return out;
}
