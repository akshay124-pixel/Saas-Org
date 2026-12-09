"use client";

import { useQuery } from "@tanstack/react-query";
import { api, setCsrf } from "./api";
import type { AuthState, Role } from "./types";

export function useAuth() {
  return useQuery({
    queryKey: ["auth"],
    queryFn: async () => {
      const s = await api<AuthState>("/api/auth/state");
      setCsrf(s.csrfToken);
      return s;
    },
    staleTime: 30_000,
  });
}

const RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };
export function can(role: Role | null | undefined, min: Role) {
  return role ? RANK[role] >= RANK[min] : false;
}
