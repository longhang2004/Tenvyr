import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { AppShell } from "../src/components/app-shell/AppShell.tsx";
import Monitoring from "../src/app/monitoring/page.tsx";
import Dashboard from "../src/app/dashboard/page.tsx";
import Workspaces from "../src/app/workspaces/page.tsx";
import Runtimes from "../src/app/runtimes/page.tsx";
import Attention from "../src/app/attention/page.tsx";
import Approvals from "../src/app/approvals/page.tsx";
import Audit from "../src/app/advanced/audit/page.tsx";
import Pipelines from "../src/app/advanced/pipelines/page.tsx";
import Runs from "../src/app/runs/page.tsx";
import NewRun from "../src/app/runs/new/page.tsx";
import Run from "../src/app/runs/[executionId]/page.tsx";
import { useRoute } from "./navigation.tsx";

const pages = new Map([
  ["/monitoring", Monitoring], ["/dashboard", Dashboard], ["/workspaces", Workspaces], ["/runtimes", Runtimes],
  ["/attention", Attention], ["/approvals", Approvals], ["/advanced/audit", Audit],
  ["/advanced/pipelines", Pipelines], ["/runs", Runs], ["/runs/new", NewRun],
]);

function notify() {
  void invoke("notify_attention").catch(() => { /* The in-app badge remains authoritative. */ });
}

function Desktop() {
  const { pathname, hash } = useRoute();
  const Page = pages.get(pathname) ?? (/^\/runs\/[a-zA-Z0-9_-]+$/.test(pathname) ? Run : Dashboard);
  useEffect(() => {
    document.querySelector(".main-content")?.scrollTo(0, 0);
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView();
  }, [pathname, hash]);
  return <AppShell onNewApprovals={notify}><Page /></AppShell>;
}

createRoot(document.getElementById("root")!).render(<Desktop />);
