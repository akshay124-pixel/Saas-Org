import Link from "next/link";

export default function NotFound() {
  return (
    <div className="grid min-h-dvh place-items-center px-4 text-center">
      <div>
        <h1 className="text-lg font-semibold">Page not found</h1>
        <Link href="/" className="mt-2 inline-block text-sm text-accent">
          Back to HQ
        </Link>
      </div>
    </div>
  );
}
