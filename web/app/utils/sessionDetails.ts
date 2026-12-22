import type { RequestRecord, SessionDetail } from "../types";

/** Content omitted because it equals the previous request in the session. */
interface BodyBase {
  requestId: string;
  fields?: string[];
  prefixes?: Record<string, number>;
}

export type WireRequest = Omit<RequestRecord, "id"> & {
  id?: string;
  bodyBase?: BodyBase;
};

interface WireSessionDetail extends Omit<
  SessionDetail,
  "requests" | "children"
> {
  requests?: WireRequest[] | null;
  children?: WireSessionDetail[];
}

type Body = NonNullable<RequestRecord["body"]>;

function expandBody(
  body: Body | undefined,
  base: BodyBase | undefined,
  previous: Body | undefined
): Body | undefined {
  if (!base) return body;
  const merged: Body = { ...body };
  for (const field of base.fields ?? []) merged[field] = previous?.[field];
  for (const [field, count] of Object.entries(base.prefixes ?? {})) {
    merged[field] = [
      ...(previous?.[field] ?? []).slice(0, count),
      ...(body?.[field] ?? []),
    ];
  }
  // The server emits sorted keys; keep that order in raw request displays.
  return Object.fromEntries(
    Object.keys(merged)
      .sort()
      .map((key) => [key, merged[key]])
  );
}

/**
 * Restores full request bodies from `history=delta` requests. Unchanged content
 * is shared between requests rather than copied.
 */
export function expandRequestBodies(
  requests: WireRequest[]
): Array<Omit<WireRequest, "bodyBase">> {
  const byId = new Map(requests.map((request) => [request.requestId, request]));
  const expanded = new Map<string, Body | undefined>();
  for (const request of requests) {
    // Walk back to a body that is complete, then expand forward from it.
    const chain: WireRequest[] = [];
    let current: WireRequest | undefined = request;
    while (current && !expanded.has(current.requestId)) {
      chain.push(current);
      current = current.bodyBase && byId.get(current.bodyBase.requestId);
    }
    for (const { requestId, body, bodyBase } of chain.reverse()) {
      expanded.set(
        requestId,
        expandBody(body, bodyBase, expanded.get(bodyBase?.requestId ?? ""))
      );
    }
  }
  return requests.map((request) => {
    const restored = { ...request, body: expanded.get(request.requestId) };
    delete restored.bodyBase;
    return restored;
  });
}

/** Restores full request bodies from a `history=delta` session response. */
export function expandSessionDetail(detail: WireSessionDetail): SessionDetail {
  return {
    ...detail,
    requests: expandRequestBodies(detail.requests ?? []).map((request) => ({
      ...request,
      id: request.id || request.requestId,
    })),
    children: detail.children?.map(expandSessionDetail),
  };
}

interface CachedSession {
  text: string;
  detail: SessionDetail | null;
}

/**
 * Loads session details, remembering the most recently used ones. `load` always
 * revalidates, but returns the identical object when nothing changed so React
 * can skip rendering.
 */
export function createSessionDetailStore(
  fetchText: (sessionId: string) => Promise<string>,
  maxEntries = 10
) {
  let entries = new Map<string, CachedSession>();
  const inFlight = new Map<string, Promise<SessionDetail | null>>();

  const touch = (sessionId: string, entry: CachedSession) => {
    entries.delete(sessionId);
    entries.set(sessionId, entry);
    if (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value as string);
    }
  };

  const request = async (sessionId: string) => {
    const target = entries;
    try {
      const text = await fetchText(sessionId);
      const cached = target.get(sessionId);
      if (cached?.text === text) return cached.detail;
      const session = JSON.parse(text).session as WireSessionDetail | null;
      const detail = session ? expandSessionDetail(session) : null;
      // A clear() while loading must not be undone by this response.
      if (target === entries) touch(sessionId, { text, detail });
      return detail;
    } catch (error) {
      target.delete(sessionId);
      throw error;
    }
  };

  return {
    peek(sessionId: string) {
      const entry = entries.get(sessionId);
      if (entry) touch(sessionId, entry);
      return entry?.detail ?? null;
    },
    load(sessionId: string) {
      let pending = inFlight.get(sessionId);
      if (!pending) {
        pending = request(sessionId).finally(() => {
          if (inFlight.get(sessionId) === pending) inFlight.delete(sessionId);
        });
        inFlight.set(sessionId, pending);
      }
      return pending;
    },
    clear() {
      entries = new Map();
      inFlight.clear();
    },
  };
}

export async function fetchSessionDetailText(sessionId: string) {
  const url = new URL("/api/sessions", window.location.origin);
  url.searchParams.set("session", sessionId);
  url.searchParams.set("history", "delta");
  const response = await fetch(url.toString());
  if (!response.ok)
    throw new Error(`The proxy returned HTTP ${response.status}.`);
  return response.text();
}
