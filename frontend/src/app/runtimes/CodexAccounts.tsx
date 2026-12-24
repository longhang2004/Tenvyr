import { useEffect, useState } from "react";
import { tenvyrApi } from "../../lib/tenvyr-api/client.ts";
import { parseCodexLogin } from "../../lib/tenvyr-api/guards.ts";
import type { WorkbenchConnectionCardV1 as Card } from "../../lib/tenvyr-api/types.ts";

export function CodexAccounts({
  cards,
  onCards,
}: {
  cards: Card[];
  onCards: (cards: Card[]) => void;
}) {
  const [alias, setAlias] = useState("");
  const [flow, setFlow] = useState<ReturnType<typeof parseCodexLogin>>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (!flow) return;
    let stopped = false;
    let timer: number;
    const expiry = window.setTimeout(
      () => {
        setFlow(undefined);
        setMessage("Code expired. Start sign-in again.");
      },
      Date.parse(flow.expiresAt) - Date.now(),
    );
    async function poll() {
      try {
        const { cards } = await tenvyrApi.getWorkbenchConnections();
        if (stopped) return;
        onCards(cards);
        const account = cards.find(
          (c) => c.connectionId === flow?.connectionId,
        )?.codexAccount;
        if (account && account.state !== "LOGIN_PENDING") {
          setFlow(undefined);
          setMessage(
            account.alias + " · " + account.state.replaceAll("_", " "),
          );
          return;
        }
      } catch {
        if (!stopped) setMessage("Could not check sign-in. Retrying…");
      }
      if (!stopped) timer = window.setTimeout(poll, 3000);
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(expiry);
    };
  }, [flow, onCards]);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try {
      await action();
    } catch {
      setMessage("Could not update the account. Check Runtimes and try again.");
    } finally {
      setBusy(false);
    }
  }

  function signIn(name: string) {
    return perform(async () => {
      setFlow(parseCodexLogin(await tenvyrApi.startCodexLogin(name), name));
      setAlias("");
    });
  }

  return (
    <section
      id="codex-accounts"
      className="card"
      style={{ marginTop: "1.5rem", display: "grid", gap: "0.8rem" }}
    >
      <h2 className="card-title">Codex accounts</h2>
      <p>
        Use one alias per subscription. Start with a lowercase letter and use up
        to 32 lowercase letters, digits or hyphens. The alias app-server is
        reserved.
      </p>
      {flow ? (
        <div role="status">
          For {flow.connectionId}, open{" "}
          <a href={flow.verificationUrl} target="_blank" rel="noreferrer">
            {flow.verificationUrl}
          </a>{" "}
          and enter <strong>{flow.userCode}</strong> before{" "}
          {new Date(flow.expiresAt).toLocaleTimeString()}. Keep this tab open
          and never share the code.{" "}
          <button
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() =>
              perform(async () => {
                await tenvyrApi.cancelCodexLogin(
                  flow.connectionId,
                  flow.flowId,
                );
                setFlow(undefined);
                onCards((await tenvyrApi.getWorkbenchConnections()).cards);
              })
            }
          >
            Cancel sign-in
          </button>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void signIn(alias);
          }}
          style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}
        >
          <label>
            Account alias{" "}
            <input
              className="form-input"
              required
              maxLength={32}
              pattern="(?!app-server$)[a-z][a-z0-9\-]{0,31}"
              value={alias}
              placeholder="work"
              onChange={(e) => setAlias(e.target.value)}
            />
          </label>
          <button className="btn btn-primary btn-sm" disabled={busy}>
            Link Codex account
          </button>
        </form>
      )}
      {message && <p role="status">{message}</p>}
      {cards.map(
        ({ connectionId, codexAccount: account, revoked }) =>
          account && (
            <div
              key={connectionId}
              style={{
                borderTop: "1px solid var(--border-color)",
                paddingTop: "0.75rem",
              }}
            >
              <strong>{account.alias}</strong> ·{" "}
              {account.planType ?? "Plan unknown"} ·{" "}
              {revoked ? "REVOKED" : account.state.replaceAll("_", " ")}
              {account.checkedAt && (
                <> · Checked {new Date(account.checkedAt).toLocaleString()}</>
              )}
              {(["primary", "secondary"] as const).map((key) => {
                const quota = account[key];
                return (
                  <p key={key}>
                    {key === "primary" ? "Primary" : "Secondary"} ·{" "}
                    {quota ? (
                      <>
                        {quota.usedPercent}% used ·{" "}
                        {quota.resetsAt
                          ? "Resets " +
                            new Date(quota.resetsAt * 1000).toLocaleString()
                          : "Reset unknown"}
                      </>
                    ) : (
                      "Usage unavailable"
                    )}
                  </p>
                );
              })}
              {!revoked && (
                <>
                  <button
                    disabled={busy || !!flow}
                    className="btn btn-secondary btn-sm"
                    onClick={() =>
                      perform(async () => {
                        await tenvyrApi.refreshCodexAccount(connectionId);
                        onCards(
                          (await tenvyrApi.getWorkbenchConnections()).cards,
                        );
                      })
                    }
                  >
                    Refresh quota
                  </button>{" "}
                  {["LOGIN_REQUIRED", "REVOKED", "ACCOUNT_CHANGED"].includes(
                    account.state,
                  ) && (
                    <button
                      disabled={busy || !!flow}
                      className="btn btn-secondary btn-sm"
                      onClick={() => signIn(account.alias)}
                    >
                      Sign in again
                    </button>
                  )}
                </>
              )}
            </div>
          ),
      )}
    </section>
  );
}
