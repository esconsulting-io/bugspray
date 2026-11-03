type ApiFailure = { error?: string; code?: string; fieldErrors?: Record<string, string[]>; conflict?: { currentVersion: number } };
export class ApiError extends Error {
  constructor(message: string, public status: number, public response: ApiFailure = {}) { super(message); }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...init?.headers
    }
  });
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event("bugspray:unauthorized"));
    const text = await response.text();
    let body: ApiFailure = {};
    try {
      body = JSON.parse(text);
    } catch {
      body = { error: text };
    }
    throw new ApiError(body?.error || response.statusText, response.status, body || {});
  }
  return response.json() as Promise<T>;
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
