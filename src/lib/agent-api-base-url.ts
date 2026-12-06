export function validAgentApiBaseUrl(value: unknown): string | null {
  if (typeof value !== "string" || value !== value.trim()) return null;
  if (!/^https:\/\/[^/?#\\@]+\/?$/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function agentApiBaseHint(value = process.env.AGENT_API_BASE_URL): { apiBaseUrl?: string } {
  const apiBaseUrl = validAgentApiBaseUrl(value);
  return apiBaseUrl ? { apiBaseUrl } : {};
}
