"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { AuthForm } from "@/components/auth-form";
import { useAuth } from "@/lib/auth";

export default function SetupPage() {
  const auth = useAuth();
  const router = useRouter();
  useEffect(() => {
    if (auth.data && !auth.data.bootstrapRequired) router.replace(auth.data.user ? "/" : "/login");
  }, [auth.data, router]);
  return <AuthForm mode="setup" tokenRequired={auth.data?.bootstrapTokenRequired} />;
}
