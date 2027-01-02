export async function readServerEvents(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let lines: string[] = [];
  let skipLeadingLf = false;

  function handleLine(line: string): boolean {
    if (!line) {
      const data = lines.join("\n");
      lines = [];
      if (data === "[DONE]") return true;
      if (data) onData(data);
    } else if (line === "data") {
      lines.push("");
    } else if (line.startsWith("data:")) {
      lines.push(line.slice(5).replace(/^ /, ""));
    }
    return false;
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      let chunk = decoder.decode(value, { stream: true });
      if (!chunk) continue;
      if (skipLeadingLf && chunk.startsWith("\n")) chunk = chunk.slice(1);
      skipLeadingLf = chunk.endsWith("\r");
      // Image events can span many chunks. Scan only new bytes for line
      // endings so a long base64 value isn't rescanned on every read.
      const parts = chunk.split(/\r\n|\r|\n/);
      if (parts.length === 1) {
        buffer += chunk;
        continue;
      }
      parts[0] = buffer + parts[0];
      buffer = parts.pop() ?? "";
      for (const line of parts) {
        if (handleLine(line)) {
          void reader.cancel().catch(() => {});
          return;
        }
      }
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
