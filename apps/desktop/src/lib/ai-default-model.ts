// Default-model decision on provider connect.
//
// After `saveCustomProvider` / `connectProvider` succeeds, the chat must
// not be left model-less: when no stored model resolves, the first enabled
// model of the provider just connected becomes the stored model. "First
// enabled" is read from the chat picker groups (`aiModelGroups` in
// app.tsx) — connected providers only, hidden models filtered out, in the
// picker's display order — so this never re-derives visibility.
//
// The config fallback covers a provider that is absent from the picker
// groups (e.g. a custom provider saved without an API key, so it is not
// "connected" for picker purposes): its first non-hidden config model is
// used, which is exactly the model the picker would surface once the
// stored selection makes it the active model.
import type { AIConfig } from "@markdraw/ai/config-schema.ts";
import { resolveModel } from "@markdraw/ai/resolve-model.ts";

export interface ModelRefOnConnectInput {
  config: AIConfig;
  /** Currently stored model ref (`getStoredAiModel()`), if any. */
  storedModel: string | null;
  providerId: string;
  /** Chat picker groups, in display order (see module comment). */
  chatPickerGroups: readonly { models: readonly { value: string }[] }[];
  /** Hidden model refs (`getStoredHiddenModels()`), for the fallback. */
  hiddenModels?: readonly string[];
}

/** The model ref to store after connecting `providerId`, or null to store
 *  nothing: a stored model that still resolves is never replaced, and a
 *  provider with no enabled models stores nothing. */
export function modelRefOnConnect(input: ModelRefOnConnectInput): string | null {
  if (input.storedModel && resolveModel(input.config, input.storedModel)) return null;

  const prefix = `${input.providerId}/`;
  for (const group of input.chatPickerGroups) {
    for (const model of group.models) {
      if (model.value.startsWith(prefix)) return model.value;
    }
  }

  const provider = input.config.provider[input.providerId];
  if (!provider) return null;
  const hidden = new Set(input.hiddenModels ?? []);
  for (const modelId of Object.keys(provider.models)) {
    const ref = `${prefix}${modelId}`;
    if (!hidden.has(ref)) return ref;
  }
  return null;
}
