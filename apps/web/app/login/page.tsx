"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { AuthForm } from "@/components/auth-form";
import { useAuth } from "@/lib/auth";

export default function LoginPage() {
  const auth = useAuth();
  const router = useRouter();
  useEffect(() => {
    if (auth.data?.bootstrapRequired) router.replace("/setup");
    else if (auth.data?.user) router.replace("/");
  }, [auth.data, router]);
  return <AuthForm mode="login" />;
}
