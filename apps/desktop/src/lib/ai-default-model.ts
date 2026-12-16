// Default-model decision on provider connect.
//
// After `saveCustomProvider` / `connectProvider` succeeds, the chat must
// not be left model-less: when no stored model resolves, a model of the
// provider just connected becomes the stored model. The choice, in order:
//
//   a. the models the user declared for this provider (the ids the custom-
//      provider form submitted, or the ids in the raw user ai.json entry) —
//      the user's own pick, so it wins over any cached/refreshed list;
//   b. the chat picker groups (`aiModelGroups` in app.tsx) in display order,
//      skipping every id a non-chat check rejects and every id the provider
//      lists in `embeddingModels` — a provider's model cache (filled by a
//      `/models` refresh) also carries embedding/ASR models the chat cannot
//      use, and the picker order alone would pick one of those first;
//   c. the provider's config models, behind the same non-chat/embedding
//      check (covers a provider absent from the picker groups, e.g. a
//      custom provider saved without an API key).
//
// Otherwise null: store nothing rather than a non-chat model.
import type { AIConfig } from "@markdraw/ai/config-schema.ts";
import { isNonChatModelId } from "@markdraw/ai/model-catalog.ts";
import { resolveModel } from "@markdraw/ai/resolve-model.ts";

export interface ModelRefOnConnectInput {
  config: AIConfig;
  /** Currently stored model ref (`getStoredAiModel()`), if any. */
  storedModel: string | null;
  providerId: string;
  /** Chat picker groups, in display order (see module comment). */
  chatPickerGroups: readonly { models: readonly { value: string }[] }[];
  /** Hidden model refs (`getStoredHiddenModels()`). */
  hiddenModels?: readonly string[];
  /** Bare model ids the user declared for this provider, in declaration
   *  order: `saveCustomProvider` passes the form's submitted ids,
   *  `connectProvider` the ids of this provider in the raw user config. */
  declaredModelIds?: readonly string[];
}

/** The model ref to store after connecting `providerId`, or null to store
 *  nothing: a stored model that still resolves is never replaced, and a
 *  provider with no chat-capable models stores nothing. */
export function modelRefOnConnect(input: ModelRefOnConnectInput): string | null {
  if (input.storedModel && resolveModel(input.config, input.storedModel)) return null;

  const prefix = `${input.providerId}/`;
  const hidden = new Set(input.hiddenModels ?? []);
  const provider = input.config.provider[input.providerId];
  const embeddingIds = new Set(Object.keys(provider?.embeddingModels ?? {}));
  const isChatCapable = (modelId: string) =>
    !isNonChatModelId(modelId) && !embeddingIds.has(modelId);

  // a. User-declared models first: the user's own choice, checked only for
  //    visibility and resolvability against the merged config.
  for (const modelId of input.declaredModelIds ?? []) {
    const ref = `${prefix}${modelId}`;
    if (hidden.has(ref)) continue;
    if (resolveModel(input.config, ref)) return ref;
  }

  // b. Picker order, skipping non-chat and embedding models.
  for (const group of input.chatPickerGroups) {
    for (const model of group.models) {
      if (!model.value.startsWith(prefix)) continue;
      if (hidden.has(model.value)) continue;
      if (!isChatCapable(model.value.slice(prefix.length))) continue;
      return model.value;
    }
  }

  // c. Config fallback, behind the same non-chat check.
  if (!provider) return null;
  for (const modelId of Object.keys(provider.models)) {
    const ref = `${prefix}${modelId}`;
    if (hidden.has(ref)) continue;
    if (!isChatCapable(modelId)) continue;
    return ref;
  }
  return null;
}
