import type { UsageGroup, WorkbenchEfficiencyAggregateV1 } from "../../../lib/tenvyr-api/types.ts";

const unknown = "Unknown";
const usd = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", maximumFractionDigits: 6,
});
const caption = { color: "var(--text-muted)", fontSize: "0.8rem" };

function amount(value: number | null) {
  if (value == null || !Number.isFinite(value) || value < 0) return unknown;
  return value > 0 && value < 0.000001 ? "<$0.000001" : usd.format(value);
}

function count(value: number | null) {
  return value?.toLocaleString("en-US") ?? unknown;
}

function share(group: UsageGroup) {
  const { cachedInputShare: ratio, inclusiveInputTokens: input } = group;
  if (group.inputSemantics === "unknown" || group.coverage.compatible !== group.attemptCount ||
      input == null || input <= 0 || ratio == null || !Number.isFinite(ratio) || ratio < 0 || ratio > 1)
    return unknown;
  return ratio.toLocaleString("en-US", { style: "percent", maximumFractionDigits: 2 });
}

function quota(percent: number | null) {
  return percent == null ? unknown : `${percent}% used`;
}

export function UsageBreakdown({ aggregate }: { aggregate: WorkbenchEfficiencyAggregateV1 }) {
  const groups = aggregate.usageGroups ?? [];
  const accounts = aggregate.subscriptionQuotas ?? [];
  if (!groups.length) return null;
  return (
    <section className="card" aria-label="Token usage">
      <h3 className="card-title">Token usage by role and model</h3>
      <p style={{ ...caption, margin: "0.5rem 0 0.75rem" }}>
        Coverage shows reporting attempts out of all attempts, including failures.
        Cache share divides reads by inclusive input only when the whole group is comparable.
        {aggregate.truncated && <strong> Only the latest {aggregate.attemptCount} attempts are shown.</strong>}
      </p>
      <div className="table-container">
        <table className="table">
          <thead>
            <tr>
              <th>Role / provider</th>
              <th>Model</th>
              <th>Inclusive input</th>
              <th>Cache reads</th>
              <th>Cache writes</th>
              <th>Uncached</th>
              <th>Cache share</th>
              <th>Output</th>
              <th>API billed</th>
              <th>Estimated cost</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => {
              const coverage = (n: number) => <div style={caption}>{n}/{g.attemptCount}</div>;
              return (
                <tr key={JSON.stringify([g.role, g.provider, g.model, g.modelSource])}>
                  <th scope="row">{g.role}<div style={caption}>{g.provider}</div></th>
                  <td>{g.model ?? unknown}{g.model && <div style={caption}>{g.modelSource}</div>}</td>
                  <td>{count(g.inclusiveInputTokens)}{coverage(g.coverage.inputTokens)}</td>
                  <td>{count(g.cachedInputTokens)}{coverage(g.coverage.cachedInputTokens)}</td>
                  <td>{count(g.cacheWriteTokens)}{coverage(g.coverage.cacheWriteTokens)}</td>
                  <td>{count(g.uncachedInputTokens)}{coverage(g.coverage.compatible)}</td>
                  <td>{share(g)}<div style={caption}>{g.inputSemantics} input</div></td>
                  <td>{count(g.outputTokens)}{coverage(g.coverage.outputTokens)}</td>
                  <td>{amount(g.billedApiUsd)}{coverage(g.coverage.billedApiUsd)}</td>
                  <td>
                    {amount(g.estimatedUsd)}{coverage(g.coverage.estimatedUsd)}
                    {g.estimateSource && <div style={caption}>{g.estimateSource === "mixed"
                      ? "usage.costUsd and TENVYR_HARNESS_TURN_MICROS" : g.estimateSource}</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p style={{ ...caption, marginTop: "0.75rem" }}>
        API charges come from runtime billing reports. Estimates are shown separately.
        Cache reads alone do not establish savings.
      </p>
      <h4 style={{ margin: "1rem 0 0.25rem" }}>Subscription quota</h4>
      {!accounts.length && <p style={caption}>No account snapshot reported.</p>}
      {accounts.map((account) => (
        <p key={account.alias} style={caption}>
          <strong>{account.alias}</strong> · Primary {quota(account.primaryUsed)} · Secondary {quota(account.secondaryUsed)}
          {account.checkedAt && <> · Checked <time dateTime={account.checkedAt}>{account.checkedAt}</time></>}
        </p>
      ))}
      {!!accounts.length && <p style={caption}>These account-wide snapshots include activity outside this run.</p>}
    </section>
  );
}
