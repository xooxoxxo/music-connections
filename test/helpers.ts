import { vi } from "vitest";

/** A JSON response with the given status, body and extra headers. */
export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** Pull deps whose fetch hands back `responses` in order and records each URL. */
export function deps(responses: Response[]) {
  const calls: string[] = [];
  return {
    calls,
    d: {
      fetch: vi.fn(async (u: string | URL) => { calls.push(String(u)); return responses.shift()!; }) as unknown as typeof fetch,
      getToken: async () => "tok",
      refreshToken: vi.fn(async () => "tok2"),
      sleep: vi.fn(async () => {}),
    },
  };
}
