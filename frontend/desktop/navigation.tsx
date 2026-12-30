import React, { useSyncExternalStore } from "react";

function subscribe(refresh: () => void) {
  window.addEventListener("hashchange", refresh);
  return () => window.removeEventListener("hashchange", refresh);
}

export function useRoute() {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash);
  const route = /^#\/[a-z]/.test(hash) ? hash.slice(1) : "/dashboard";
  return new URL(route, "https://localhost");
}

export function usePathname() { return useRoute().pathname; }
export function useSearchParams() { return useRoute().searchParams; }
export function useParams() {
  const path = usePathname();
  return { executionId: decodeURIComponent(path.slice("/runs/".length)) };
}
const router = { push(path: string) { window.location.hash = path; } };
export function useRouter() { return router; }

export default function Link({ href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) {
  return <a {...props} href={href && /^\/[a-z]/.test(href) ? "#" + href : undefined} />;
}
