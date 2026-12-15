import type { EmbeddingProvider } from '../hallucination/retrieval.js';
import type { EmbeddingRequest, EmbeddingResponse } from '../types/embeddings.js';

/**
 * Anything that answers an embedding request: an `EmbeddingManager`, or a `NexusAI` runtime.
 */
export interface EmbeddingSource {
  /** Embeds a request. */
  embed(request: EmbeddingRequest): Promise<EmbeddingResponse>;
}

/**
 * Adapts the embeddings operation family to the plain function that `MemoryVectorStore`, the
 * semantic cache, and RAG ingestion accept.
 *
 * This is how an existing vector store gains routing, caching, batching, budget, retry, audit, and
 * metrics without changing its own contract.
 */
export function toEmbeddingFunction(
  source: EmbeddingSource,
  options: Omit<EmbeddingRequest, 'input'> = {},
): EmbeddingProvider {
  return async (texts) => (await source.embed({ ...options, input: texts })).vectors;
}

/** Options for `createOpenAIEmbeddingProvider()`. */
export interface OpenAIEmbeddingOptions {
  /** OpenAI API key. */
  apiKey: string;
  /** Embedding model. Defaults to `text-embedding-3-small`. */
  model?: string;
  /** API base URL. Defaults to `https://api.openai.com/v1`. */
  baseUrl?: string;
}

/** Options for `createGeminiEmbeddingProvider()`. */
export interface GeminiEmbeddingOptions {
  /** Gemini API key. */
  apiKey: string;
  /** Embedding model. Defaults to `gemini-embedding-001`; Google shut down `text-embedding-004` on 2026-01-14. */
  model?: string;
  /** API base URL. Defaults to `https://generativelanguage.googleapis.com/v1beta`. */
  baseUrl?: string;
}

/** Options for `createCohereEmbeddingProvider()`. */
export interface CohereEmbeddingOptions {
  /** Cohere API key. */
  apiKey: string;
  /** Embedding model. Defaults to `embed-v4.0`. */
  model?: string;
  /** API base URL. Defaults to `https://api.cohere.com/v2`. */
  baseUrl?: string;
  /** What the vectors are for. Defaults to `search_document`. */
  inputType?: 'search_document' | 'search_query' | 'classification' | 'clustering';
}

/**
 * A minimal OpenAI embedding function, for a vector store that needs no routing or retries. The
 * embeddings family is the fuller option.
 */
export function createOpenAIEmbeddingProvider(options: OpenAIEmbeddingOptions): EmbeddingProvider {
  return async (texts) => {
    const response = await fetch(`${(options.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')}/embeddings`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: options.model || 'text-embedding-3-small',
        input: texts,
      }),
    });
    if (!response.ok) throw new Error(`OpenAI embeddings failed: ${response.status} ${await response.text()}`);
    const result = (await response.json()) as { data: Array<{ embedding: number[] }> };
    return result.data.map((item) => item.embedding);
  };
}

/**
 * A minimal Gemini embedding function, for a vector store that needs no routing or retries. The
 * embeddings family is the fuller option.
 */
export function createGeminiEmbeddingProvider(options: GeminiEmbeddingOptions): EmbeddingProvider {
  return async (texts) => {
    const model = options.model || 'gemini-embedding-001';
    const baseUrl = (options.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
    const response = await fetch(
      `${baseUrl}/models/${encodeURIComponent(model)}:batchEmbedContents?key=${encodeURIComponent(options.apiKey)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requests: texts.map((text) => ({
            model: `models/${model}`,
            content: { parts: [{ text }] },
          })),
        }),
      },
    );
    if (!response.ok) throw new Error(`Gemini embeddings failed: ${response.status} ${await response.text()}`);
    const result = (await response.json()) as { embeddings: Array<{ values: number[] }> };
    return result.embeddings.map((item) => item.values);
  };
}

/**
 * A minimal Cohere embedding function, for a vector store that needs no routing or retries. The
 * embeddings family is the fuller option.
 */
export function createCohereEmbeddingProvider(options: CohereEmbeddingOptions): EmbeddingProvider {
  return async (texts) => {
    const response = await fetch(`${(options.baseUrl || 'https://api.cohere.com/v2').replace(/\/$/, '')}/embed`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: options.model || 'embed-v4.0',
        texts,
        input_type: options.inputType || 'search_document',
        embedding_types: ['float'],
      }),
    });
    if (!response.ok) throw new Error(`Cohere embeddings failed: ${response.status} ${await response.text()}`);
    const result = (await response.json()) as { embeddings: { float: number[][] } | number[][] };
    return Array.isArray(result.embeddings) ? result.embeddings : result.embeddings.float;
  };
}
