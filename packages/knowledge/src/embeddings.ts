import { EMBEDDING_DIMENSIONS } from "@hq/database";

export interface EmbeddingProvider {
  model: string;
  embed(texts: string[]): Promise<number[][]>;
}

/** OpenAI embeddings (API-billed). Requested at the schema's fixed dimensionality. */
export function openAiEmbeddings(apiKey: string, model = process.env.HQ_EMBEDDING_MODEL ?? "text-embedding-3-small"): EmbeddingProvider {
  return {
    model,
    async embed(texts) {
      const res = await fetch("https://api.openai.com/v1/embeddings", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model, input: texts, dimensions: EMBEDDING_DIMENSIONS }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Embedding request failed: HTTP ${res.status}`);
      const json = (await res.json()) as { data: { embedding: number[] }[] };
      return json.data.map((d) => d.embedding);
    },
  };
}

/** Ollama embeddings (local). Only usable when the model outputs EMBEDDING_DIMENSIONS dims. */
export function ollamaEmbeddings(baseUrl: string, model: string): EmbeddingProvider {
  return {
    model,
    async embed(texts) {
      const res = await fetch(`${baseUrl}/api/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: texts }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`Ollama embed failed: HTTP ${res.status}`);
      const json = (await res.json()) as { embeddings: number[][] };
      for (const e of json.embeddings) if (e.length !== EMBEDDING_DIMENSIONS) throw new Error(`Embedding model returns ${e.length} dims; schema requires ${EMBEDDING_DIMENSIONS}`);
      return json.embeddings;
    },
  };
}
