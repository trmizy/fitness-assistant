import { useQuery } from "@tanstack/react-query";
import { api } from "../../../services/api";
import { OWNER_LOOKUP_LIMIT, parseOwnerNames, type OwnerName } from "../withdrawals/withdrawalOwnerNames";

/** Distinct, non-empty, sorted ids (stable query key), capped at the gateway limit. */
export function userIdsToLookUp(ids: ReadonlyArray<string | null | undefined>): string[] {
  return [...new Set(ids.filter((x): x is string => typeof x === "string" && x.length > 0))].sort().slice(0, OWNER_LOOKUP_LIMIT);
}

/**
 * Display names for the account ids shown on an admin screen: ONE `GET /admin/users?ids=…` for just the ids on screen (same lookup as the
 * withdrawal queue). Never blocks the screen: while loading, or when the lookup fails, callers keep their short-code fallback (no retry, no banner).
 */
export function useAdminUserNames(ids: ReadonlyArray<string | null | undefined>) {
  const list = userIdsToLookUp(ids);
  return useQuery<Map<string, OwnerName>>({
    queryKey: ["admin", "user-names", list],
    queryFn: async () => {
      const { data } = await api.get("/admin/users", { params: { ids: list.join(","), limit: OWNER_LOOKUP_LIMIT } });
      return parseOwnerNames(data);
    },
    enabled: list.length > 0,
    staleTime: 5 * 60_000,
    retry: false,
  });
}
