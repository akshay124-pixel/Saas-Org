export interface Chunk {
  idx: number;
  heading: string | null;
  content: string;
  tokenEstimate: number;
}

export const estimateTokens = (s: string) => Math.ceil(s.length / 4);

/**
 * Markdown-aware chunker: splits on headings, then packs paragraphs up to `maxTokens`
 * with a small overlap so retrieval keeps local context.
 */
export function chunkDocument(text: string, maxTokens = 400, overlapTokens = 40): Chunk[] {
  const sections: { heading: string | null; body: string }[] = [];
  let current: { heading: string | null; lines: string[] } = { heading: null, lines: [] };
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const h = /^(#{1,4})\s+(.+)$/.exec(line);
    if (h) {
      if (current.lines.join("").trim()) sections.push({ heading: current.heading, body: current.lines.join("\n") });
      current = { heading: h[2]!.trim(), lines: [] };
    } else current.lines.push(line);
  }
  if (current.lines.join("").trim() || current.heading) sections.push({ heading: current.heading, body: current.lines.join("\n") });

  const chunks: Chunk[] = [];
  const maxChars = maxTokens * 4;
  const overlapChars = overlapTokens * 4;
  for (const s of sections) {
    const paras = s.body.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    let buf = "";
    const flush = () => {
      if (!buf.trim()) return;
      chunks.push({ idx: chunks.length, heading: s.heading, content: buf.trim(), tokenEstimate: estimateTokens(buf) });
      buf = buf.length > overlapChars ? buf.slice(-overlapChars) : "";
    };
    for (const p of paras) {
      if (p.length > maxChars) {
        flush();
        for (let i = 0; i < p.length; i += maxChars - overlapChars) {
          chunks.push({ idx: chunks.length, heading: s.heading, content: p.slice(i, i + maxChars), tokenEstimate: estimateTokens(p.slice(i, i + maxChars)) });
        }
        buf = "";
        continue;
      }
      if ((buf + "\n\n" + p).length > maxChars) flush();
      buf = buf ? `${buf}\n\n${p}` : p;
    }
    flush();
    if (!paras.length && s.heading) chunks.push({ idx: chunks.length, heading: s.heading, content: s.heading, tokenEstimate: estimateTokens(s.heading) });
  }
  return chunks.map((c, i) => ({ ...c, idx: i }));
}
