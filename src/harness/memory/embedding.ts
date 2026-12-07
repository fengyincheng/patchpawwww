import { SecretStore } from '../../control-plane/secrets.ts';
import { configuredRuntimeHome } from '../../config/env.ts';

export interface EmbeddingProviderConfig {
  enabled: boolean;
  model: string | null;
  dimension: number | null;
  baseUrl: string | null;
  credentialRef: string | null;
  runtimeHome?: string;
  env?: NodeJS.ProcessEnv;
}

export interface EmbeddingClient {
  isConfigured(): boolean;
  embed(text: string): Promise<number[] | null>;
}

function normalizeEmbeddingsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return trimmed.endsWith('/embeddings') ? trimmed : `${trimmed}/embeddings`;
}

export function createEmbeddingClient(config?: EmbeddingProviderConfig | null): EmbeddingClient {
  const isConfigured = Boolean(
    config
    && config.enabled
    && config.model
    && config.model.trim().length > 0
    && config.baseUrl
    && config.baseUrl.trim().length > 0,
  );

  return {
    isConfigured() {
      return isConfigured;
    },

    async embed(text: string): Promise<number[] | null> {
      if (!isConfigured || !config || !config.model || !config.baseUrl) {
        return null;
      }
      const trimmed = text.trim();
      if (!trimmed) return null;

      let apiKey: string | undefined;
      if (config.credentialRef) {
        try {
          const secrets = new SecretStore(config.runtimeHome ?? configuredRuntimeHome());
          apiKey = await secrets.read(config.credentialRef, config.env ?? process.env);
        } catch {
          return null;
        }
      }

      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (apiKey) {
          headers.Authorization = `Bearer ${apiKey}`;
        }
        const body: Record<string, unknown> = {
          model: config.model.trim(),
          input: trimmed.slice(0, 16_000),
        };
        if (config.dimension && config.dimension > 0) {
          body.dimensions = config.dimension;
        }

        const response = await fetch(normalizeEmbeddingsEndpoint(config.baseUrl), {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) return null;
        const json = (await response.json()) as {
          data?: Array<{ embedding?: unknown }>;
        };
        const vector = json?.data?.[0]?.embedding;
        if (!Array.isArray(vector) || vector.length === 0) return null;
        if (!vector.every(item => typeof item === 'number' && Number.isFinite(item))) return null;
        return vector as number[];
      } catch {
        // Automatic fallback to pure keyword + recent recall when embedding call fails.
        return null;
      }
    },
  };
}
