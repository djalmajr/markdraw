import { describe, expect, it } from "bun:test";
import type { AIConfig } from "@markdraw/ai/config-schema.ts";
import { modelRefOnConnect } from "./ai-default-model.ts";

const CONFIG: AIConfig = {
  provider: {
    "ai-eveo": {
      kind: "openai-compatible",
      name: "AI Eveo",
      options: { baseURL: "https://api.example.invalid/v1" },
      models: {
        "model-b": { name: "Model B" },
        "model-a": { name: "Model A" },
      },
    },
    anthropic: {
      kind: "anthropic",
      name: "Anthropic",
      models: {
        "claude-sonnet-4-6": { name: "Claude Sonnet 4.6" },
      },
    },
    empty: {
      kind: "openai-compatible",
      name: "Empty",
      models: {},
    },
  },
};

/** Picker order (sorted by the chat picker) deliberately differs from config
 *  insertion order: the first picker entry for the provider wins. */
const PICKER = [
  {
    models: [
      { value: "anthropic/claude-sonnet-4-6" },
      { value: "ai-eveo/model-a" },
      { value: "ai-eveo/model-b" },
    ],
  },
];

describe("settings-connect-provider: default model on connect", () => {
  it("settings-connect-provider: stores the first picker model of the connected provider when no model is stored", () => {
    expect(
      modelRefOnConnect({
        config: CONFIG,
        storedModel: null,
        providerId: "ai-eveo",
        chatPickerGroups: PICKER,
      }),
    ).toBe("ai-eveo/model-a");
  });

  it("settings-connect-provider: never replaces a stored model that still resolves", () => {
    expect(
      modelRefOnConnect({
        config: CONFIG,
        storedModel: "anthropic/claude-sonnet-4-6",
        providerId: "ai-eveo",
        chatPickerGroups: PICKER,
      }),
    ).toBeNull();
  });

  it("settings-connect-provider: stores the first picker model when the stored model no longer resolves", () => {
    expect(
      modelRefOnConnect({
        config: CONFIG,
        storedModel: "anthropic/ghost-model",
        providerId: "ai-eveo",
        chatPickerGroups: PICKER,
      }),
    ).toBe("ai-eveo/model-a");
  });

  it("settings-connect-provider: stores nothing when the connected provider has no models", () => {
    expect(
      modelRefOnConnect({
        config: CONFIG,
        storedModel: null,
        providerId: "empty",
        chatPickerGroups: PICKER,
      }),
    ).toBeNull();
  });

  it("settings-connect-provider: falls back to the first non-hidden config model when the provider is absent from the picker", () => {
    expect(
      modelRefOnConnect({
        config: CONFIG,
        storedModel: null,
        providerId: "ai-eveo",
        chatPickerGroups: [],
        hiddenModels: ["ai-eveo/model-b"],
      }),
    ).toBe("ai-eveo/model-a");
  });

  it("settings-connect-provider: stores the declared model over a picker whose first entries are non-chat (ai-eveo scenario)", () => {
    const eveoConfig: AIConfig = {
      provider: {
        "ai-eveo": {
          kind: "openai-compatible",
          name: "AI Eveo",
          options: { baseURL: "https://api.example.invalid/v1" },
          models: {
            "qwen3.8-flash-next": { name: "Qwen 3.8 Flash Next" },
            "google/embeddinggemma-2": { name: "EmbeddingGemma 2 (media)" },
            "embeddinggemma-300m": { name: "EmbeddingGemma 300M" },
            "parakeet-tdt-0.6b-v3": { name: "Parakeet" },
            "qwen3.8-27b": { name: "Qwen 3.8 27B" },
          },
        },
      },
    };
    const picker = [
      {
        models: [
          { value: "ai-eveo/google/embeddinggemma-2" },
          { value: "ai-eveo/embeddinggemma-300m" },
          { value: "ai-eveo/parakeet-tdt-0.6b-v3" },
          { value: "ai-eveo/qwen3.8-27b" },
          { value: "ai-eveo/qwen3.8-flash-next" },
        ],
      },
    ];
    expect(
      modelRefOnConnect({
        config: eveoConfig,
        storedModel: null,
        providerId: "ai-eveo",
        chatPickerGroups: picker,
        declaredModelIds: ["qwen3.8-flash-next"],
      }),
    ).toBe("ai-eveo/qwen3.8-flash-next");
    // Control: with nothing declared, the same picker skips the non-chat
    // entries and takes the first chat-capable one.
    expect(
      modelRefOnConnect({
        config: eveoConfig,
        storedModel: null,
        providerId: "ai-eveo",
        chatPickerGroups: picker,
      }),
    ).toBe("ai-eveo/qwen3.8-27b");
  });

  it("settings-connect-provider: stores nothing when every candidate is non-chat", () => {
    const eveoConfig: AIConfig = {
      provider: {
        "ai-eveo": {
          kind: "openai-compatible",
          name: "AI Eveo",
          options: { baseURL: "https://api.example.invalid/v1" },
          models: {
            "google/embeddinggemma-2": { name: "EmbeddingGemma 2 (media)" },
            "parakeet-tdt-0.6b-v3": { name: "Parakeet" },
          },
        },
      },
    };
    const picker = [
      {
        models: [
          { value: "ai-eveo/google/embeddinggemma-2" },
          { value: "ai-eveo/parakeet-tdt-0.6b-v3" },
        ],
      },
    ];
    expect(
      modelRefOnConnect({
        config: eveoConfig,
        storedModel: null,
        providerId: "ai-eveo",
        chatPickerGroups: picker,
      }),
    ).toBeNull();
  });

  it("settings-connect-provider: skips a model listed in the provider's embeddingModels", () => {
    const embedConfig: AIConfig = {
      provider: {
        "ai-eveo": {
          kind: "openai-compatible",
          name: "AI Eveo",
          options: { baseURL: "https://api.example.invalid/v1" },
          models: {
            "eveo-embed-small": { name: "Eveo Embed Small" },
            "qwen3.8-flash-next": { name: "Qwen 3.8 Flash Next" },
          },
          embeddingModels: {
            "eveo-embed-small": { name: "Eveo Embed Small", dim: 512 },
          },
        },
      },
    };
    const picker = [
      {
        models: [
          { value: "ai-eveo/eveo-embed-small" },
          { value: "ai-eveo/qwen3.8-flash-next" },
        ],
      },
    ];
    expect(
      modelRefOnConnect({
        config: embedConfig,
        storedModel: null,
        providerId: "ai-eveo",
        chatPickerGroups: picker,
      }),
    ).toBe("ai-eveo/qwen3.8-flash-next");
  });

  it("settings-connect-provider: stores nothing when every config model is hidden", () => {
    expect(
      modelRefOnConnect({
        config: CONFIG,
        storedModel: null,
        providerId: "ai-eveo",
        chatPickerGroups: [],
        hiddenModels: ["ai-eveo/model-b", "ai-eveo/model-a"],
      }),
    ).toBeNull();
  });
});
