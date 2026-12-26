import { useEffect, useState } from "preact/hooks";

export type RouteName =
  | "login"
  | "home"
  | "workspace"
  | "library-demo"
  | "show"
  | "foreign-work"
  | "settings"
  | "activity"
  | "notifications"
  | "library-manage"
  | "library-tools"
  | "system"
  | "assistant";

export interface RouteMatch {
  name: RouteName;
  pathname: string;
  search: string;
  params: Record<string, string>;
  query: URLSearchParams;
}

export function matchRoute(pathname: string, search: string): RouteMatch {
  const clean = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname || "/";
  const query = new URLSearchParams(search);

  if (clean === "/login") return { name: "login", pathname: clean, search, params: {}, query };
  if (clean === "/") return { name: "home", pathname: clean, search, params: {}, query };
  if (clean === "/library-demo") return { name: "library-demo", pathname: clean, search, params: {}, query };
  if (clean === "/settings") return { name: "settings", pathname: clean, search, params: {}, query };
  if (clean === "/activity") return { name: "activity", pathname: clean, search, params: {}, query };
  if (clean === "/notifications") return { name: "notifications", pathname: clean, search, params: {}, query };
  if (clean === "/library/manage") return { name: "library-manage", pathname: clean, search, params: {}, query };
  if (clean === "/library/tools") return { name: "library-tools", pathname: clean, search, params: {}, query };
  if (clean === "/system") return { name: "system", pathname: clean, search, params: {}, query };
  if (clean === "/assistant") return { name: "assistant", pathname: clean, search, params: {}, query };

  const wsMatch = /^\/w\/([^/]+)$/.exec(clean);
  if (wsMatch) {
    return { name: "workspace", pathname: clean, search, params: { storageId: decodeSafe(wsMatch[1]) }, query };
  }
  const showMatch = /^\/show\/([^/]+)$/.exec(clean);
  if (showMatch) {
    return { name: "show", pathname: clean, search, params: { tmdbId: decodeSafe(showMatch[1]) }, query };
  }
  const fwMatch = /^\/foreign-work\/([^/]+)$/.exec(clean);
  if (fwMatch) {
    return { name: "foreign-work", pathname: clean, search, params: { workflowRunId: decodeSafe(fwMatch[1]) }, query };
  }
  return { name: "home", pathname: "/", search, params: {}, query };
}

function decodeSafe(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

export function navigate(to: string, replace = false): void {
  if (typeof window === "undefined") return;
  const current = window.location.pathname + window.location.search;
  if (current === to) return;
  if (replace) {
    window.history.replaceState(null, "", to);
  } else {
    window.history.pushState(null, "", to);
  }
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function useRoute(): RouteMatch {
  const [route, setRoute] = useState<RouteMatch>(() =>
    matchRoute(window.location.pathname, window.location.search),
  );

  useEffect(() => {
    const sync = () => setRoute(matchRoute(window.location.pathname, window.location.search));
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  return route;
}
