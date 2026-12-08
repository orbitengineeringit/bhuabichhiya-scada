export async function postSlack(
  webhook: string,
  text: string,
  fetcher: typeof fetch = fetch,
): Promise<{ status: number | null; retryAfter: string | null }> {
  const signal = AbortSignal.timeout(5_000);
  try {
    const response = await fetcher(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      redirect: "error",
      signal,
    });
    const result = {
      status: response.status,
      retryAfter: response.headers.get("Retry-After"),
    };
    // Slack's status alone determines delivery. Release the response stream.
    void response.body?.cancel().catch(() => {});
    return result;
  } catch {
    // A handled transport failure must never log the secret webhook URL.
    return { status: null, retryAfter: null };
  }
}
